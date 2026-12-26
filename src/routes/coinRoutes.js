const express = require("express");
const router = express.Router();
const pool = require("../config/db");
const authorization = require("../middlewares/auth");
const {
  verifyPurchaseProduct,
  consumePurchaseProduct,
} = require("../services/googlePlayService");

/**
 * Hardcoded IAP Product Catalog
 * Maps Google Play Store Product ID (SKU) to coins & pricing details.
 */
const IAP_PRODUCT_CATALOG = {
  "product_coin_100": { coins: 100, defaultPrice: 99.00, currency: "INR" },
  "coins_pack_500": { coins: 550, defaultPrice: 449.00, currency: "INR" }, // 500 + 50 bonus
  "coins_pack_1000": { coins: 1200, defaultPrice: 899.00, currency: "INR" },
};

/**
 * Auto-ensure coin_transactions table exists in PostgreSQL
 */


/**
 * POST /coins/finish-transaction
 * Authorised route called by mobile app after Google Play IAP purchase completes.
 * Verifies purchase parameters with Google Play API, checks idempotency via purchase_token,
 * updates user's total_coins balance, creates coin_transactions record, and consumes purchase.
 */
router.post("/finish-transaction", authorization, async (req, res) => {
  const userId = req.user?.userId;
  console.log(`\n======================================================`);
  console.log(`[finish-transaction] 🚀 New Request from userId: ${userId}`);
  console.log(`[finish-transaction] 📦 Body Payload:`, JSON.stringify(req.body, null, 2));

  const respondWithError = (statusCode, messageStr, extra = null) => {
    console.error(`[finish-transaction ERROR ${statusCode}] ❌ ${messageStr}`, extra || "");
    console.log(`======================================================\n`);
    return res.status(statusCode).json({ success: false, message: messageStr });
  };

  if (!userId) {
    return respondWithError(401, "Unauthorized");
  }

  const {
    product_id,
    purchase_token,
    order_id = null,
    currency,
    price_paid,
  } = req.body || {};

  // 1. Basic Parameter Validation
  if (!product_id || typeof product_id !== "string") {
    return respondWithError(400, "product_id is required");
  }

  if (!purchase_token || typeof purchase_token !== "string") {
    return respondWithError(400, "purchase_token is required");
  }

  const productConfig = IAP_PRODUCT_CATALOG[product_id];
  if (!productConfig) {
    return respondWithError(400, `Invalid product_id '${product_id}'. Not found in product catalog.`);
  }

  console.log(`[finish-transaction] ✅ Product Config found:`, JSON.stringify(productConfig));

  // 2. Pre-check for Idempotency (Prevent duplicate processing of same purchase_token)
  try {
    const existingTx = await pool.query(
      `SELECT id, balance_after, created_at FROM coin_transactions WHERE purchase_token = $1 LIMIT 1`,
      [purchase_token.trim()]
    );

    if (existingTx.rowCount > 0) {
      console.log(`[finish-transaction] ⚠️ Duplicate purchase_token found in DB! returning previous balance: ${existingTx.rows[0].balance_after}`);
      console.log(`======================================================\n`);
      return res.status(200).json({
        success: true,
        duplicate: true,
        message: "Purchase transaction already processed and credited",
        total_coins: existingTx.rows[0].balance_after,
        processed_at: existingTx.rows[0].created_at,
      });
    }
    console.log(`[finish-transaction] ✅ Idempotency check passed (purchase_token is new).`);
  } catch (preCheckErr) {
    console.error("[finish-transaction] Pre-check coin transaction error:", preCheckErr);
  }

  // 3. Verify Purchase with Google Play Developer API
  let verifiedOrderId = order_id ? order_id.trim() : null;
  const skipVerification = process.env.SKIP_GOOGLE_IAP_VERIFY === "true";

  if (skipVerification) {
    console.log(`[finish-transaction] ⚠️ SKIP_GOOGLE_IAP_VERIFY is set to true. Bypassing Google API verification.`);
  } else {
    try {
      console.log(`[finish-transaction] 🔍 Verifying purchaseToken with Google Play API for productId: '${product_id}'...`);
      const googlePurchase = await verifyPurchaseProduct({
        productId: product_id,
        purchaseToken: purchase_token,
      });

      console.log(`[finish-transaction] 📡 Google Play API Response:`, JSON.stringify(googlePurchase, null, 2));

      // purchaseState: 0 = Purchased, 1 = Canceled, 2 = Pending
      if (googlePurchase.purchaseState !== 0) {
        return respondWithError(400, `Google Play purchase verification failed. Unconfirmed purchaseState: ${googlePurchase.purchaseState}`);
      }

      if (googlePurchase.orderId) {
        verifiedOrderId = googlePurchase.orderId;
      }
      console.log(`[finish-transaction] ✅ Google Play verification successful! OrderId: ${verifiedOrderId}`);
    } catch (verifyErr) {
      console.error("[finish-transaction] ❌ Google Play purchase verification API error:", verifyErr);
      return respondWithError(400, "Google Play purchase verification failed: " + (verifyErr.message || "Invalid purchase token"), verifyErr);
    }
  }

  // 4. PostgreSQL Database Transaction
  const client = await pool.connect();
  let inTransaction = false;

  try {
    console.log(`[finish-transaction] ⚙️ Starting PostgreSQL BEGIN transaction...`);
    await client.query("BEGIN");
    inTransaction = true;

    // A. Lock User Row & Get Current Balance
    const userRes = await client.query(
      `SELECT user_id, COALESCE(total_coins, 0) AS total_coins FROM users WHERE user_id = $1 LIMIT 1 FOR UPDATE`,
      [userId]
    );

    if (userRes.rowCount === 0) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return respondWithError(404, `User not found with user_id: ${userId}`);
    }

    const currentTotalCoins = parseInt(userRes.rows[0].total_coins || "0", 10);
    const coinsToAdd = productConfig.coins;
    const newBalance = currentTotalCoins + coinsToAdd;

    console.log(`[finish-transaction] 📊 User Current Coins: ${currentTotalCoins}, Coins to Add: +${coinsToAdd}, New Expected Balance: ${newBalance}`);

    // B. Update User total_coins
    const updateRes = await client.query(
      `UPDATE users SET total_coins = $1, updated_at = NOW() WHERE user_id = $2 RETURNING total_coins`,
      [newBalance, userId]
    );

    const updatedTotalCoins = updateRes.rows[0]?.total_coins ?? newBalance;
    console.log(`[finish-transaction] ✅ User total_coins updated in DB. Updated Balance: ${updatedTotalCoins}`);

    // C. Create coin_transactions record
    const description = `Purchased ${coinsToAdd} coins pack (${product_id})`;
    const effectiveCurrency = currency || productConfig.currency;
    const effectivePrice = price_paid !== undefined && price_paid !== null ? price_paid : productConfig.defaultPrice;

    console.log(`[finish-transaction] 📝 Inserting record into coin_transactions table...`);
    const txRes = await client.query(
      `
      INSERT INTO coin_transactions (
        user_id,
        type,
        coins,
        balance_after,
        description,
        payment_provider,
        product_id,
        purchase_token,
        order_id,
        currency,
        price_paid,
        status
      ) VALUES (
        $1, 'PURCHASED', $2, $3, $4, 'GOOGLE_PLAY', $5, $6, $7, $8, $9, 'COMPLETED'
      )
      RETURNING id, user_id, type, coins, balance_after, description, payment_provider, product_id, purchase_token, order_id, currency, price_paid, status, created_at
      `,
      [
        userId,
        coinsToAdd,
        updatedTotalCoins,
        description,
        product_id,
        purchase_token.trim(),
        verifiedOrderId,
        effectiveCurrency,
        effectivePrice,
      ]
    );

    console.log(`[finish-transaction] ✅ Record inserted into coin_transactions table. ID: ${txRes.rows[0]?.id}`);

    await client.query("COMMIT");
    inTransaction = false;
    console.log(`[finish-transaction] 🎉 PostgreSQL transaction COMMITTED successfully!`);

    // Background call to consume the purchase in Google Play Store
    if (!skipVerification) {
      console.log(`[finish-transaction] 🔄 Triggering consumePurchaseProduct in background...`);
      consumePurchaseProduct({
        productId: product_id,
        purchaseToken: purchase_token,
      })
        .then(() => console.log(`[finish-transaction] ✅ Google Play purchase consumed successfully.`))
        .catch((consumeErr) => {
          console.error("[finish-transaction] ⚠️ Failed to consume Google Play purchase after DB commit:", consumeErr);
        });
    }

    console.log(`======================================================\n`);
    return res.status(200).json({
      success: true,
      duplicate: false,
      message: "Transaction completed successfully",
      coins_added: coinsToAdd,
      total_coins: updatedTotalCoins,
      transaction: txRes.rows[0],
    });

  } catch (error) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
        console.log(`[finish-transaction] 🔄 Transaction ROLLBACK executed.`);
      } catch (rollbackErr) {
        console.error("[finish-transaction] ROLLBACK ERROR:", rollbackErr);
      }
    }

    // Handle Unique Constraint Violation on purchase_token (23505)
    if (error.code === "23505") {
      console.warn(`[finish-transaction] ⚠️ Caught unique constraint 23505 on purchase_token.`);
      try {
        const existingTx = await pool.query(
          `SELECT balance_after, created_at FROM coin_transactions WHERE purchase_token = $1 LIMIT 1`,
          [purchase_token.trim()]
        );
        if (existingTx.rowCount > 0) {
          console.log(`======================================================\n`);
          return res.status(200).json({
            success: true,
            duplicate: true,
            message: "Purchase transaction already processed and credited",
            total_coins: existingTx.rows[0].balance_after,
            processed_at: existingTx.rows[0].created_at,
          });
        }
      } catch (e) {
        // Fallthrough
      }
    }

    return respondWithError(500, "Failed to process finish transaction: " + (error.message || "Database error"), error);
  } finally {
    client.release();
  }
});

/**
 * GET /coins/balance
 * Returns the current coin balance of the authenticated user.
 */
router.get("/balance", authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const result = await pool.query(
      `SELECT COALESCE(total_coins, 0)::INT AS total_coins FROM users WHERE user_id = $1 LIMIT 1`,
      [userId]
    );

    const totalCoins = result.rows[0]?.total_coins ?? 0;

    return res.status(200).json({
      success: true,
      total_coins: totalCoins,
    });
  } catch (error) {
    console.error("GET COIN BALANCE ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch coin balance",
    });
  }
});

/**
 * GET /coins/history
 * Returns paginated coin transactions history for the authenticated user.
 */
router.get("/history", authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const offset = (page - 1) * limit;

    const result = await pool.query(
      `
      SELECT id, type, coins, balance_after, description, payment_provider, product_id, order_id, currency, price_paid, status, created_at
      FROM coin_transactions
      WHERE user_id = $1
      ORDER BY created_at DESC
      LIMIT $2 OFFSET $3
      `,
      [userId, limit, offset]
    );

    const countResult = await pool.query(
      `SELECT COUNT(*)::INT AS total FROM coin_transactions WHERE user_id = $1`,
      [userId]
    );

    const total = countResult.rows[0]?.total || 0;

    return res.status(200).json({
      success: true,
      transactions: result.rows,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error("GET COIN HISTORY ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch coin transactions history",
    });
  }
});

module.exports = router;
