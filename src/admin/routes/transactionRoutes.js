// src/admin/routes/transactionRoutes.js
const express = require("express");
const router = express.Router();
const pool = require("../../config/db");

/**
 * GET /api/admin/transactions
 * Query params:
 *   limit  : number (default 100, max 200)
 *   page   : number (default 1)
 *   search : string (searches order_id, user name, username, phone)
 *   status : string (default all)
 *   type   : string ('PURCHASED' | 'APP_BONUS' | 'REDEEMED' | 'all')
 */
router.get("/", async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 200);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const offset = (page - 1) * limit;

  const search = (req.query.search || "").trim();
  const status = (req.query.status || "all").trim();
  const type = (req.query.type || "all").trim();

  try {
    const conditions = [];
    const values = [];
    let paramIndex = 1;

    // Search condition
    if (search) {
      conditions.push(`(
        ct.order_id ILIKE $${paramIndex} OR
        ct.purchase_token ILIKE $${paramIndex} OR
        ct.product_id ILIKE $${paramIndex} OR
        ct.description ILIKE $${paramIndex} OR
        ct.type ILIKE $${paramIndex} OR
        ct.payment_provider ILIKE $${paramIndex} OR
        u.name ILIKE $${paramIndex} OR
        u.username ILIKE $${paramIndex} OR
        u.phone_number ILIKE $${paramIndex}
      )`);
      values.push(`%${search}%`);
      paramIndex++;
    }

    // Status filter
    if (status !== "all") {
      conditions.push(`LOWER(ct.status) = LOWER($${paramIndex})`);
      values.push(status);
      paramIndex++;
    }

    // Type filter
    if (type !== "all") {
      conditions.push(`ct.type = $${paramIndex}`);
      values.push(type);
      paramIndex++;
    }

    // Specific User filter (by user_id, username, or name)
    const userFilter = (req.query.user || req.query.userId || req.query.user_id || "").trim();
    if (userFilter) {
      conditions.push(`(ct.user_id::text = $${paramIndex} OR u.username ILIKE $${paramIndex} OR u.name ILIKE $${paramIndex})`);
      values.push(userFilter);
      paramIndex++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    // Count query
    const countSql = `
      SELECT COUNT(*)::INT AS total
      FROM coin_transactions ct
      LEFT JOIN users u ON ct.user_id = u.user_id
      ${whereClause}
    `;

    // Data query joining coin_transactions and users
    const dataSql = `
      SELECT 
        ct.id,
        ct.user_id,
        ct.type,
        ct.coins,
        ct.balance_after,
        ct.description,
        ct.payment_provider,
        ct.product_id,
        ct.purchase_token,
        ct.order_id,
        ct.currency,
        ct.price_paid,
        ct.status,
        ct.created_at,
        u.name AS user_name,
        u.username AS user_username,
        u.phone_number,
        u.profile_image AS user_avatar,
        u.is_verified
      FROM coin_transactions ct
      LEFT JOIN users u ON ct.user_id = u.user_id
      ${whereClause}
      ORDER BY ct.created_at DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;

    values.push(limit, offset);

    const [countRes, dataRes] = await Promise.all([
      pool.query(countSql, values.slice(0, paramIndex - 1)),
      pool.query(dataSql, values),
    ]);

    const totalRecords = countRes.rows[0]?.total || 0;

    // Normalize output to support both camelCase (benow-admin) and snake_case
    const transactions = dataRes.rows.map((row) => ({
      id: `TXN-${row.id}`,
      rawId: row.id,
      userId: row.user_id,
      userName: row.user_name || "Anonymous User",
      userUsername: row.user_username || "user",
      userAvatar:
        row.user_avatar ||
        `https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150&auto=format&fit=crop&q=80`,
      phone: row.phone_number,
      orderId:
        row.order_id ||
        (row.type === "APP_BONUS"
          ? `ADM-BONUS-${row.id}`
          : row.type === "REDEEMED"
          ? `ADM-DEDUCT-${row.id}`
          : `GPA.MANUAL-${row.id}`),
      coins: row.coins,
      balanceAfter: row.balance_after,
      amountInr: parseFloat(row.price_paid || 0),
      amountPaid: parseFloat(row.price_paid || 0),
      currency: row.currency || "INR",
      paymentProvider:
        row.payment_provider ||
        (row.type === "APP_BONUS"
          ? "Admin Bonus Credit"
          : row.type === "REDEEMED"
          ? "Admin Wallet Deduction"
          : "Google Play Store"),
      paymentMethod:
        row.payment_provider ||
        (row.type === "APP_BONUS"
          ? "Admin Bonus Credit"
          : row.type === "REDEEMED"
          ? "Admin Wallet Deduction"
          : "Google Play Store (In-App Billing)"),
      productId: row.product_id || (row.type === "PURCHASED" ? "custom_pack" : "admin_adjustment"),
      sku: row.product_id || (row.type === "PURCHASED" ? "custom_pack" : "admin_adjustment"),
      purchaseToken: row.purchase_token,
      description: row.description,
      status: (row.status || "COMPLETED").toLowerCase(),
      type: row.type,
      date: new Date(row.created_at).toLocaleDateString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }),
      createdAt: row.created_at,
    }));

    return res.json({
      success: true,
      transactions,
      pagination: {
        page,
        limit,
        total: totalRecords,
        totalPages: Math.ceil(totalRecords / limit) || 1,
      },
    });
  } catch (err) {
    console.error("Admin transactions query error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch transactions",
      error: err.message,
    });
  }
});

module.exports = router;
