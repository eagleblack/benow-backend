const express = require("express");
const router = express.Router();
const pool = require("../config/db");
const authorization = require("../middlewares/auth");
const {
  upsertPlayStoreProduct,
  activatePlayStoreProduct,
} = require("../services/googlePlayService");

// Auto-ensure products table exists in PostgreSQL
(async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS products (
        id SERIAL PRIMARY KEY,
        product_id VARCHAR(100) UNIQUE NOT NULL,
        title VARCHAR(100) NOT NULL,
        description TEXT,
        coins INT NOT NULL,
        original_price NUMERIC(10, 2) NOT NULL,
        discount_percent NUMERIC(5, 2) DEFAULT 0,
        selling_price NUMERIC(10, 2) NOT NULL,
        currency VARCHAR(10) DEFAULT 'INR',
        tag VARCHAR(50),
        icon_url TEXT,
        is_active BOOLEAN DEFAULT TRUE,
        play_store_status VARCHAR(20) DEFAULT 'pending',
        play_store_error TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
      ALTER TABLE products ADD COLUMN IF NOT EXISTS tag VARCHAR(50);
      ALTER TABLE products ADD COLUMN IF NOT EXISTS icon_url TEXT;
    `);
  } catch (err) {
    console.error("Error ensuring products table exists:", err);
  }
})();

/**
 * POST /products/upsert
 * Create or Update a Coin Product in PostgreSQL & Sync to Google Play Store Monetization
 * Body: { product_id, title, description, coins, original_price, discount_percent, currency }
 * Example: 100 coins, original_price: 11, discount_percent: 10 => selling_price: 10
 */
router.post("/upsert", authorization, async (req, res) => {
  const client = await pool.connect();
  try {
    const {
      product_id,
      title,
      description,
      coins,
      original_price,
      discount_percent = 0,
      currency = "INR",
    } = req.body;

    if (!product_id || !title || coins == null || original_price == null) {
      return res.status(400).json({
        success: false,
        message: "product_id, title, coins, and original_price are required",
      });
    }

    const origPriceNum = Number(original_price);
    const discNum = Number(discount_percent) || 0;
    const coinsNum = Number(coins);

    if (isNaN(origPriceNum) || origPriceNum <= 0) {
      return res.status(400).json({ success: false, message: "Invalid original_price" });
    }

    if (isNaN(coinsNum) || coinsNum <= 0) {
      return res.status(400).json({ success: false, message: "Invalid coins count" });
    }

    // Effective price user pays on Google Play checkout
    const selling_price = Number((origPriceNum * (1 - discNum / 100)).toFixed(2));

    if (selling_price <= 0) {
      return res.status(400).json({
        success: false,
        message: "Selling price after discount must be greater than zero",
      });
    }

    await client.query("BEGIN");

    // Upsert into Postgres products table
    const dbRes = await client.query(
      `
      INSERT INTO products (
        product_id, title, description, coins, original_price, discount_percent, selling_price, currency, play_store_status, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', NOW())
      ON CONFLICT (product_id)
      DO UPDATE SET
        title = EXCLUDED.title,
        description = EXCLUDED.description,
        coins = EXCLUDED.coins,
        original_price = EXCLUDED.original_price,
        discount_percent = EXCLUDED.discount_percent,
        selling_price = EXCLUDED.selling_price,
        currency = EXCLUDED.currency,
        play_store_status = 'pending',
        play_store_error = NULL,
        updated_at = NOW()
      RETURNING *;
      `,
      [product_id, title, description || "", coinsNum, origPriceNum, discNum, selling_price, currency]
    );

    const savedProduct = dbRes.rows[0];
    await client.query("COMMIT");

    // Push to Google Play Store Monetization API
    let playStoreSynced = false;
    let playStoreErrorMsg = null;

    try {
      await upsertPlayStoreProduct({
        productId: product_id,
        title,
        description,
        sellingPrice: selling_price,
        currency,
      });

      await activatePlayStoreProduct(product_id);
      playStoreSynced = true;

      await pool.query(
        `UPDATE products SET play_store_status = 'synced', play_store_error = NULL, updated_at = NOW() WHERE product_id = $1`,
        [product_id]
      );
    } catch (playErr) {
      console.error("[PlayStoreSyncError]", playErr?.response?.data || playErr.message || playErr);
      playStoreErrorMsg = playErr?.response?.data?.error?.message || playErr.message || "Failed to sync to Google Play Store";

      await pool.query(
        `UPDATE products SET play_store_status = 'failed', play_store_error = $1, updated_at = NOW() WHERE product_id = $2`,
        [playStoreErrorMsg, product_id]
      );
    }

    return res.status(200).json({
      success: true,
      message: playStoreSynced
        ? "Product created/updated in DB and synced with Google Play Store successfully"
        : "Product saved in DB, but Google Play Store sync failed",
      product: {
        ...savedProduct,
        play_store_status: playStoreSynced ? "synced" : "failed",
        play_store_error: playStoreErrorMsg,
      },
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Product upsert error:", error);
    return res.status(500).json({ success: false, message: "Failed to create or update product" });
  } finally {
    client.release();
  }
});

/**
 * GET /products
 * List all active coin products for mobile app or admin dashboard
 */
router.get("/", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, product_id, title, description, coins, original_price, discount_percent, selling_price, currency, is_active, play_store_status, created_at
      FROM products
      WHERE is_active = TRUE
      ORDER BY coins ASC
    `);

    return res.status(200).json({
      success: true,
      products: result.rows,
    });
  } catch (error) {
    console.error("Get products error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch products" });
  }
});

/**
 * POST /products/sync-playstore
 * Manually trigger Google Play sync for a given product_id
 */
router.post("/sync-playstore", authorization, async (req, res) => {
  try {
    const { product_id } = req.body;
    if (!product_id) {
      return res.status(400).json({ success: false, message: "product_id is required" });
    }

    const dbRes = await pool.query(`SELECT * FROM products WHERE product_id = $1 LIMIT 1`, [product_id]);
    if (dbRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Product not found in DB" });
    }

    const product = dbRes.rows[0];

    await upsertPlayStoreProduct({
      productId: product.product_id,
      title: product.title,
      description: product.description,
      sellingPrice: product.selling_price,
      currency: product.currency,
    });

    await activatePlayStoreProduct(product.product_id);

    await pool.query(
      `UPDATE products SET play_store_status = 'synced', play_store_error = NULL, updated_at = NOW() WHERE product_id = $1`,
      [product_id]
    );

    return res.status(200).json({
      success: true,
      message: "Synced and activated product on Google Play Store successfully",
    });
  } catch (error) {
    console.error("Manual Play Store sync error:", error);
    const errorMsg = error?.response?.data?.error?.message || error.message || "Play Store sync failed";

    await pool.query(
      `UPDATE products SET play_store_status = 'failed', play_store_error = $1, updated_at = NOW() WHERE product_id = $2`,
      [errorMsg, req.body?.product_id]
    );

    return res.status(500).json({
      success: false,
      message: errorMsg,
    });
  }
});

module.exports = router;
