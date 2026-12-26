// src/admin/routes/withdrawalRoutes.js
const express = require("express");
const router = express.Router();
const pool = require("../../config/db");

/**
 * Format database row to both camelCase and snake_case
 */
function formatPolicy(row) {
  if (!row) return null;
  const creatorRevenueShare = Number(row.creator_revenue_share_percentage ?? 70);
  const coinToInrRate = Number(row.coin_to_inr_rate ?? 0.70);
  const tdsDeductionPercentage = Number(row.tds_deduction_percentage ?? 10);
  const tdsThresholdAmount = Number(row.tds_threshold_amount ?? 10000);
  const minimumWithdrawalCoins = parseInt(row.minimum_withdrawal_coins ?? 5000, 10);
  const minimumWithdrawalAmount = Number(row.minimum_withdrawal_amount ?? 3500);

  return {
    id: row.id,
    creatorRevenueSharePercentage: creatorRevenueShare,
    creator_revenue_share_percentage: creatorRevenueShare,
    coinToInrRate,
    coin_to_inr_rate: coinToInrRate,
    tdsDeductionPercentage,
    tds_deduction_percentage: tdsDeductionPercentage,
    tdsThresholdAmount,
    tds_threshold_amount: tdsThresholdAmount,
    minimumWithdrawalCoins,
    minimum_withdrawal_coins: minimumWithdrawalCoins,
    minimumWithdrawalAmount,
    minimum_withdrawal_amount: minimumWithdrawalAmount,
    payoutTermsNote: row.payout_terms_note || "70% Creator / 30% Benow",
    payout_terms_note: row.payout_terms_note || "70% Creator / 30% Benow",
    isActive: Boolean(row.is_active),
    is_active: Boolean(row.is_active),
    updatedAt: row.updated_at,
    updated_at: row.updated_at,
    createdAt: row.created_at,
    created_at: row.created_at,
  };
}

/**
 * Format a withdrawal row for frontend compatibility
 */
function formatWithdrawalRow(w) {
  if (!w) return null;
  const rawId = w.id;
  const displayId = w.display_id || String(w.id).slice(0, 8);
  const requestedCoins = parseInt(w.requested_coins || 0, 10);
  const rate = Number(w.coin_to_inr_rate || 0.70);
  const grossAmountInr = Number(w.gross_amount_inr || 0);
  const tdsAmount = Number(w.tds_amount_inr || 0);
  const netPayableInr = Number(w.net_payable_inr || (grossAmountInr - tdsAmount));

  return {
    id: displayId,
    rawId: rawId,
    uuid: rawId,
    displayId: displayId,
    userId: w.user_id,
    userName: w.user_name || w.account_holder_name || "Creator",
    username: w.username || "creator",
    userAvatar:
      w.user_avatar ||
      "https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150&auto=format&fit=crop&q=80",
    userPhone: w.user_phone || "",
    requestedCoins,
    conversionRate: `100 coins = ₹${(rate * 100).toFixed(2)} INR`,
    coinToInrRate: rate,
    amountInr: grossAmountInr,
    grossAmountInr,
    tdsPercentage: Number(w.tds_percentage || 10),
    tdsAmount,
    netPayableInr,
    status: (w.status || "pending").toLowerCase(),
    requestDate: w.created_at
      ? new Date(w.created_at).toLocaleDateString("en-IN", {
          day: "2-digit",
          month: "short",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })
      : "Recent",
    processedDate: w.processed_at
      ? new Date(w.processed_at).toLocaleDateString("en-IN", {
          day: "2-digit",
          month: "short",
          year: "numeric",
        })
      : null,
    payoutReferenceUtr: w.payout_reference_utr || null,
    paymentMode: w.payment_mode || "IMPS Direct Bank Disbursal",
    rejectionReason: w.rejection_reason || null,
    kyc: {
      status: w.account_number && w.ifsc_code ? "verified" : "pending",
      accountHolder: w.account_holder_name || w.user_name || "Creator",
      bankName: w.bank_name || (w.ifsc_code ? `Bank (${w.ifsc_code})` : "HDFC Bank"),
      accountNumber: w.account_number || "",
      ifsc: w.ifsc_code || "",
      panNumber: w.pan_card || "",
      isKycValid: Boolean(w.account_number && w.ifsc_code),
    },
  };
}

/**
 * Helper to get or auto-initialize default policy
 */
async function getOrInitPolicy() {
  const result = await pool.query(
    `SELECT * FROM withdrawlmanagement ORDER BY id ASC LIMIT 1;`
  );

  if (result.rowCount > 0) {
    return result.rows[0];
  }

  // Auto-seed if table is empty
  const insertRes = await pool.query(
    `
    INSERT INTO withdrawlmanagement (
      id,
      creator_revenue_share_percentage,
      coin_to_inr_rate,
      tds_deduction_percentage,
      tds_threshold_amount,
      minimum_withdrawal_coins,
      minimum_withdrawal_amount,
      payout_terms_note
    ) VALUES (
      1, 70.00, 0.7000, 10.00, 10000.00, 5000, 3500.00, '70% Creator / 30% Benow'
    )
    ON CONFLICT (id) DO UPDATE SET updated_at = NOW()
    RETURNING *;
    `
  );
  return insertRes.rows[0];
}

/**
 * Auto-seed sample withdrawal requests if table is empty
 */
async function ensureSeedWithdrawals() {
  try {
    const countRes = await pool.query(`SELECT COUNT(*)::INT AS count FROM withdrawals;`);
    if (countRes.rows[0].count > 0) return;

    // Find a user to link
    const userRes = await pool.query(`SELECT user_id, name, username, phone_number FROM users LIMIT 2;`);
    if (userRes.rowCount === 0) return;

    const u1 = userRes.rows[0];
    const u2 = userRes.rows[1] || userRes.rows[0];

    await pool.query(`
      INSERT INTO withdrawals (
        display_id, user_id, requested_coins, coin_to_inr_rate, gross_amount_inr,
        tds_percentage, tds_amount_inr, net_payable_inr, status,
        account_holder_name, account_number, ifsc_code, bank_name, pan_card,
        payout_reference_utr, payment_mode, created_at, processed_at
      ) VALUES 
      (
        'WTH-9021', $1, 25000, 0.7000, 17500.00,
        10.00, 1750.00, 15750.00, 'pending',
        $2, '50100492817264', 'HDFC0000128', 'HDFC Bank', 'ASHPK9812M',
        NULL, 'IMPS Direct Bank Disbursal', NOW() - INTERVAL '2 hours', NULL
      ),
      (
        'WTH-9022', $3, 40000, 0.7000, 28000.00,
        10.00, 2800.00, 25200.00, 'approved',
        $4, '32910481920194', 'ICIC0001824', 'ICICI Bank', 'POOHG8192K',
        NULL, 'IMPS Direct Bank Disbursal', NOW() - INTERVAL '6 hours', NULL
      ),
      (
        'WTH-9020', $1, 10000, 0.7000, 7000.00,
        10.00, 0.00, 7000.00, 'completed',
        $2, '50100492817264', 'HDFC0000128', 'HDFC Bank', 'ASHPK9812M',
        'IMPS98271049281', 'IMPS Direct Bank Disbursal', NOW() - INTERVAL '1 day', NOW() - INTERVAL '18 hours'
      )
      ON CONFLICT (display_id) DO NOTHING;
    `, [u1.user_id, u1.name || "Aarav Sharma", u2.user_id, u2.name || "Pooja Hegde"]);

    console.log("✅ Initial sample withdrawal records seeded in database");
  } catch (err) {
    console.error("[AdminWithdrawal] Seed withdrawals error:", err.message);
  }
}

// Auto-seed withdrawals if needed ensureSeedWithdrawals();


/**
 * GET /api/admin/withdrawals/policy
 */
async function handleGetPolicy(req, res) {
  try {
    const policyRow = await getOrInitPolicy();
    return res.status(200).json({
      success: true,
      policy: formatPolicy(policyRow),
    });
  } catch (error) {
    console.error("[AdminWithdrawal] GET policy error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch payout policy: " + (error.message || "Database error"),
    });
  }
}

/**
 * Update or Upsert Policy
 */
async function handleSavePolicy(req, res) {
  try {
    const current = await getOrInitPolicy();

    const creatorRevenueShare = req.body.creatorRevenueSharePercentage !== undefined || req.body.creator_revenue_share_percentage !== undefined
      ? Number(req.body.creatorRevenueSharePercentage ?? req.body.creator_revenue_share_percentage)
      : Number(current.creator_revenue_share_percentage);

    const coinToInrRate = req.body.coinToInrRate !== undefined || req.body.coin_to_inr_rate !== undefined
      ? Number(req.body.coinToInrRate ?? req.body.coin_to_inr_rate)
      : Number(current.coin_to_inr_rate);

    const tdsDeductionPercentage = req.body.tdsDeductionPercentage !== undefined || req.body.tds_deduction_percentage !== undefined
      ? Number(req.body.tdsDeductionPercentage ?? req.body.tds_deduction_percentage)
      : Number(current.tds_deduction_percentage);

    const tdsThresholdAmount = req.body.tdsThresholdAmount !== undefined || req.body.tds_threshold_amount !== undefined
      ? Number(req.body.tdsThresholdAmount ?? req.body.tds_threshold_amount)
      : Number(current.tds_threshold_amount);

    const minimumWithdrawalCoins = req.body.minimumWithdrawalCoins !== undefined || req.body.minimum_withdrawal_coins !== undefined
      ? parseInt(req.body.minimumWithdrawalCoins ?? req.body.minimum_withdrawal_coins, 10)
      : parseInt(current.minimum_withdrawal_coins, 10);

    const minimumWithdrawalAmount = req.body.minimumWithdrawalAmount !== undefined || req.body.minimum_withdrawal_amount !== undefined
      ? Number(req.body.minimumWithdrawalAmount ?? req.body.minimum_withdrawal_amount)
      : Number(current.minimum_withdrawal_amount);

    const payoutTermsNote = req.body.payoutTermsNote !== undefined || req.body.payout_terms_note !== undefined
      ? String(req.body.payoutTermsNote ?? req.body.payout_terms_note).trim()
      : current.payout_terms_note;

    // Validations
    if (isNaN(creatorRevenueShare) || creatorRevenueShare < 0 || creatorRevenueShare > 100) {
      return res.status(400).json({ success: false, message: "Creator revenue share must be between 0% and 100%" });
    }
    if (isNaN(coinToInrRate) || coinToInrRate <= 0) {
      return res.status(400).json({ success: false, message: "Coin to INR conversion rate must be greater than 0" });
    }
    if (isNaN(tdsDeductionPercentage) || tdsDeductionPercentage < 0 || tdsDeductionPercentage > 100) {
      return res.status(400).json({ success: false, message: "TDS deduction percentage must be between 0% and 100%" });
    }
    if (isNaN(tdsThresholdAmount) || tdsThresholdAmount < 0) {
      return res.status(400).json({ success: false, message: "TDS threshold amount must be a positive number" });
    }
    if (isNaN(minimumWithdrawalCoins) || minimumWithdrawalCoins <= 0) {
      return res.status(400).json({ success: false, message: "Minimum withdrawal coins must be greater than 0" });
    }
    if (isNaN(minimumWithdrawalAmount) || minimumWithdrawalAmount <= 0) {
      return res.status(400).json({ success: false, message: "Minimum withdrawal amount must be greater than 0" });
    }

    const updateRes = await pool.query(
      `
      UPDATE withdrawlmanagement
      SET
        creator_revenue_share_percentage = $1,
        coin_to_inr_rate = $2,
        tds_deduction_percentage = $3,
        tds_threshold_amount = $4,
        minimum_withdrawal_coins = $5,
        minimum_withdrawal_amount = $6,
        payout_terms_note = $7,
        updated_at = NOW()
      WHERE id = $8
      RETURNING *;
      `,
      [
        creatorRevenueShare,
        coinToInrRate,
        tdsDeductionPercentage,
        tdsThresholdAmount,
        minimumWithdrawalCoins,
        minimumWithdrawalAmount,
        payoutTermsNote,
        current.id,
      ]
    );

    return res.status(200).json({
      success: true,
      message: "Platform payout & conversion policy updated successfully in database",
      policy: formatPolicy(updateRes.rows[0]),
    });
  } catch (error) {
    console.error("[AdminWithdrawal] PUT policy error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update payout policy: " + (error.message || "Database error"),
    });
  }
}

/**
 * GET /api/admin/withdrawals/creators
 * Fetch top 30 verified users ordered by total_earned_coins DESC
 */
async function handleGetTopCreators(req, res) {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 30, 100);
    const policyRow = await getOrInitPolicy();
    const coinRate = Number(policyRow.coin_to_inr_rate ?? 0.70);
    const creatorRevenueShare = Number(policyRow.creator_revenue_share_percentage ?? 70);

    const query = `
      SELECT 
        u.id,
        u.user_id,
        u.name,
        u.username,
        u.phone_number,
        u.profile_image,
        u.is_verified,
        COALESCE(u.total_coins, 0)::BIGINT AS total_coins,
        COALESCE(u.redeemable_coins, 0)::BIGINT AS redeemable_coins,
        COALESCE(u.locked_withdrawal_coins, 0)::BIGINT AS locked_withdrawal_coins,
        COALESCE(u.total_earned_coins, 0)::BIGINT AS total_earned_coins,
        COALESCE(u.total_redeemed_coins, 0)::BIGINT AS total_redeemed_coins,
        u.created_on,
        uk.id AS kyc_id,
        uk.account_holder_name,
        uk.account_number,
        uk.ifsc_code,
        uk.pan_card,
        uk.kyc_status
      FROM users u
      LEFT JOIN LATERAL (
        SELECT * FROM user_kyc uk
        WHERE uk.user_id = u.user_id
        ORDER BY uk.created_at DESC
        LIMIT 1
      ) uk ON true
      WHERE u.is_verified IS TRUE
      ORDER BY u.total_earned_coins DESC, u.created_on DESC
      LIMIT $1;
    `;

    const result = await pool.query(query, [limit]);

    const creators = result.rows.map((row, index) => {
      const totalEarnedCoins = parseInt(row.total_earned_coins || 0, 10);
      const redeemableCoins = parseInt(row.redeemable_coins || 0, 10);
      const lockedWithdrawalCoins = parseInt(row.locked_withdrawal_coins || 0, 10);
      const totalRedeemedCoins = parseInt(row.total_redeemed_coins || 0, 10);
      const totalCoins = parseInt(row.total_coins || 0, 10);

      const availableCoins = Math.max(0, redeemableCoins - lockedWithdrawalCoins);
      const withdrawableInr = Math.round(availableCoins * coinRate * 100) / 100;
      const totalEarnedInr = Math.round(totalEarnedCoins * coinRate * 100) / 100;
      const totalWithdrawnInr = Math.round(totalRedeemedCoins * coinRate * 100) / 100;

      return {
        rank: index + 1,
        id: row.user_id,
        userId: row.user_id,
        rawId: row.id,
        name: row.name || "Verified Creator",
        username: row.username || "creator",
        phone: row.phone_number || "",
        avatar:
          row.profile_image ||
          "https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150&auto=format&fit=crop&q=80",
        isVerified: Boolean(row.is_verified),
        totalCoins,
        redeemableCoins,
        lockedWithdrawalCoins,
        totalEarnedCoins,
        totalRedeemedCoins,
        availableCoins,
        withdrawableInr,
        totalEarnedInr,
        totalWithdrawnInr,
        kycStatus: (row.kyc_status || "PENDING").toLowerCase(),
        bankName: row.ifsc_code ? `Bank (IFSC: ${row.ifsc_code})` : "Not Linked",
        accountNumber: row.account_number || "",
        ifscCode: row.ifsc_code || "",
        accountHolderName: row.account_holder_name || row.name || "",
        panCard: row.pan_card || "",
        createdAt: row.created_on,
      };
    });

    return res.status(200).json({
      success: true,
      count: creators.length,
      limit,
      coinRate,
      creatorRevenueShare,
      creators,
    });
  } catch (error) {
    console.error("[AdminWithdrawal] GET /creators error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch verified creators: " + (error.message || "Database error"),
    });
  }
}

/**
 * GET /api/admin/withdrawals/requests
 * Fetch real requests from withdrawals table with search & filter
 */
async function handleGetWithdrawalRequests(req, res) {
  try {
    // Ensure sample data exists if empty
    //await ensureSeedWithdrawals();

    const search = (req.query.search || "").trim();
    const status = (req.query.status || "all").toLowerCase().trim();

    let query = `
      SELECT 
        w.*,
        u.name AS user_name,
        u.username,
        u.phone_number AS user_phone,
        u.profile_image AS user_avatar,
        u.is_verified
      FROM withdrawals w
      LEFT JOIN users u ON u.user_id = w.user_id
    `;

    const conditions = [];
    const params = [];

    if (status && status !== "all") {
      params.push(status);
      conditions.push(`LOWER(w.status) = $${params.length}`);
    }

    if (search) {
      params.push(`%${search}%`);
      const pIdx = params.length;
      conditions.push(`(
        w.display_id ILIKE $${pIdx} OR
        w.payout_reference_utr ILIKE $${pIdx} OR
        w.bank_name ILIKE $${pIdx} OR
        u.name ILIKE $${pIdx} OR
        u.username ILIKE $${pIdx} OR
        u.phone_number ILIKE $${pIdx}
      )`);
    }

    if (conditions.length > 0) {
      query += ` WHERE ${conditions.join(" AND ")}`;
    }

    query += ` ORDER BY w.created_at DESC LIMIT 200;`;

    // Fetch counts across all statuses
    const [listRes, countsRes] = await Promise.all([
      pool.query(query, params),
      pool.query(`
        SELECT 
          COUNT(*)::INT AS total,
          COUNT(*) FILTER (WHERE LOWER(status) = 'pending')::INT AS pending,
          COUNT(*) FILTER (WHERE LOWER(status) = 'approved')::INT AS approved,
          COUNT(*) FILTER (WHERE LOWER(status) = 'completed')::INT AS completed,
          COUNT(*) FILTER (WHERE LOWER(status) = 'rejected')::INT AS rejected,
          COALESCE(SUM(net_payable_inr) FILTER (WHERE LOWER(status) = 'completed'), 0)::NUMERIC AS total_disbursed,
          COALESCE(SUM(net_payable_inr) FILTER (WHERE LOWER(status) IN ('pending', 'approved')), 0)::NUMERIC AS pending_amount
        FROM withdrawals;
      `),
    ]);

    const counts = countsRes.rows[0] || {
      total: 0,
      pending: 0,
      approved: 0,
      completed: 0,
      rejected: 0,
      total_disbursed: 0,
      pending_amount: 0,
    };

    const formattedList = listRes.rows.map(formatWithdrawalRow);

    return res.status(200).json({
      success: true,
      count: formattedList.length,
      counts: {
        total: counts.total,
        pending: counts.pending,
        approved: counts.approved,
        completed: counts.completed,
        rejected: counts.rejected,
      },
      totalDisbursed: Number(counts.total_disbursed || 0),
      pendingAmount: Number(counts.pending_amount || 0),
      withdrawals: formattedList,
    });
  } catch (error) {
    console.error("[AdminWithdrawal] GET /requests error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch withdrawal requests: " + (error.message || "Database error"),
    });
  }
}

/**
 * PATCH /api/admin/withdrawals/requests/:id/approve
 */
async function handleApproveWithdrawal(req, res) {
  try {
    const id = req.params.id;
    const updateRes = await pool.query(
      `
      UPDATE withdrawals
      SET status = 'approved', processed_at = NOW()
      WHERE id::text = $1 OR display_id = $1
      RETURNING *;
      `,
      [id]
    );

    if (updateRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Withdrawal request not found" });
    }

    return res.status(200).json({
      success: true,
      message: "Withdrawal request approved successfully",
      withdrawal: formatWithdrawalRow(updateRes.rows[0]),
    });
  } catch (error) {
    console.error("[AdminWithdrawal] Approve error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to approve withdrawal: " + (error.message || "Database error"),
    });
  }
}

/**
 * PATCH /api/admin/withdrawals/requests/:id/disburse
 */
async function handleDisburseWithdrawal(req, res) {
  try {
    const id = req.params.id;
    const { payoutReferenceUtr, paymentMode } = req.body;

    if (!payoutReferenceUtr || !payoutReferenceUtr.trim()) {
      return res.status(400).json({ success: false, message: "Bank Payout UTR reference is required" });
    }

    const wthRes = await pool.query(
      `SELECT * FROM withdrawals WHERE id::text = $1 OR display_id = $1;`,
      [id]
    );

    if (wthRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Withdrawal request not found" });
    }

    const currentWth = wthRes.rows[0];

    // Update status to completed
    const updateRes = await pool.query(
      `
      UPDATE withdrawals
      SET 
        status = 'completed',
        payout_reference_utr = $1,
        payment_mode = $2,
        processed_at = NOW()
      WHERE id = $3
      RETURNING *;
      `,
      [payoutReferenceUtr.trim(), paymentMode || "IMPS Direct Bank Disbursal", currentWth.id]
    );

    // Atomically decrement user's locked coins and increment total_redeemed_coins
    const coinsToRedeem = parseInt(currentWth.requested_coins || 0, 10);
    if (coinsToRedeem > 0) {
      await pool.query(
        `
        UPDATE users
        SET 
          redeemable_coins = GREATEST(0, redeemable_coins - $1),
          locked_withdrawal_coins = GREATEST(0, locked_withdrawal_coins - $1),
          total_redeemed_coins = total_redeemed_coins + $1
        WHERE user_id = $2;
        `,
        [coinsToRedeem, currentWth.user_id]
      );
    }

    return res.status(200).json({
      success: true,
      message: "Payout disbursed and UTR reference recorded successfully",
      withdrawal: formatWithdrawalRow(updateRes.rows[0]),
    });
  } catch (error) {
    console.error("[AdminWithdrawal] Disburse error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to disburse payout: " + (error.message || "Database error"),
    });
  }
}

/**
 * PATCH /api/admin/withdrawals/requests/:id/reject
 */
async function handleRejectWithdrawal(req, res) {
  try {
    const id = req.params.id;
    const { rejectionReason } = req.body;

    const wthRes = await pool.query(
      `SELECT * FROM withdrawals WHERE id::text = $1 OR display_id = $1;`,
      [id]
    );

    if (wthRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Withdrawal request not found" });
    }

    const currentWth = wthRes.rows[0];

    // Update status to rejected
    const updateRes = await pool.query(
      `
      UPDATE withdrawals
      SET 
        status = 'rejected',
        rejection_reason = $1,
        processed_at = NOW()
      WHERE id = $2
      RETURNING *;
      `,
      [rejectionReason?.trim() || "Request rejected by admin", currentWth.id]
    );

    // Release locked coins back to creator's available balance
    const coinsToRelease = parseInt(currentWth.requested_coins || 0, 10);
    if (coinsToRelease > 0) {
      await pool.query(
        `
        UPDATE users
        SET 
          locked_withdrawal_coins = GREATEST(0, locked_withdrawal_coins - $1)
        WHERE user_id = $2;
        `,
        [coinsToRelease, currentWth.user_id]
      );
    }

    return res.status(200).json({
      success: true,
      message: "Withdrawal request rejected and coins returned to user",
      withdrawal: formatWithdrawalRow(updateRes.rows[0]),
    });
  } catch (error) {
    console.error("[AdminWithdrawal] Reject error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to reject withdrawal: " + (error.message || "Database error"),
    });
  }
}

// Mount routes
router.get("/creators", handleGetTopCreators);
router.get("/top-creators", handleGetTopCreators);
router.get("/users", handleGetTopCreators);

router.get("/requests", handleGetWithdrawalRequests);
router.patch("/requests/:id/approve", handleApproveWithdrawal);
router.patch("/requests/:id/disburse", handleDisburseWithdrawal);
router.patch("/requests/:id/reject", handleRejectWithdrawal);

router.get("/policy", handleGetPolicy);
router.get("/settings", handleGetPolicy);
router.get("/", handleGetWithdrawalRequests); // Default GET /api/admin/withdrawals returns requests

router.put("/policy", handleSavePolicy);
router.put("/settings", handleSavePolicy);
router.post("/policy", handleSavePolicy);
router.post("/settings", handleSavePolicy);

module.exports = router;
