// src/admin/routes/userRoutes.js
const express = require("express");
const router = express.Router();
const pool = require("../../config/db");

const DEFAULT_AVATAR =
  "https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150&auto=format&fit=crop&q=80";

/**
 * Helper to validate UUID format
 */
function isValidUUID(str) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);
}

/**
 * GET /api/admin/users
 * Query params:
 *   page   : number (default 1)
 *   limit  : number (default 25, max 200)
 *   search : string (matches name, username, phone_number, user_id)
 *   filter : 'all' | 'creators' | 'active' | 'deactivated'
 *
 * Returns:
 *   - counts: { totalUsers, activeCount, deactivatedCount, creatorCount }
 *   - users: array of formatted user records
 *   - pagination: { page, limit, total, totalPages }
 */
router.get("/", async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(parseInt(req.query.limit, 10) || 25, 200);
  const offset = (page - 1) * limit;

  const search = (req.query.search || "").trim();
  const filter = (req.query.filter || "all").toLowerCase().trim();

  try {
    // 1. Fetch live top-level counts across all users
    const countsSql = `
      SELECT 
        COUNT(*)::INT AS total_users,
        COUNT(*) FILTER (WHERE is_banned IS NOT TRUE)::INT AS active_count,
        COUNT(*) FILTER (WHERE is_banned IS TRUE)::INT AS deactivated_count,
        COUNT(*) FILTER (WHERE is_verified IS TRUE)::INT AS creator_count
      FROM users;
    `;

    // 2. Build filtered user query
    const conditions = [];
    const values = [];
    let paramIndex = 1;

    // Search filter
    if (search) {
      conditions.push(`(
        name ILIKE $${paramIndex} OR
        username ILIKE $${paramIndex} OR
        phone_number ILIKE $${paramIndex} OR
        user_id::text ILIKE $${paramIndex}
      )`);
      values.push(`%${search}%`);
      paramIndex++;
    }

    // Status / Role filter
    if (filter === "creators") {
      conditions.push(`is_verified = TRUE`);
    } else if (filter === "active") {
      conditions.push(`is_banned IS NOT TRUE`);
    } else if (filter === "deactivated" || filter === "banned") {
      conditions.push(`is_banned = TRUE`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    // Count query for pagination
    const totalCountSql = `
      SELECT COUNT(*)::INT AS total
      FROM users
      ${whereClause};
    `;

    // Data query
    const dataSql = `
      SELECT 
        id,
        user_id,
        phone_number,
        name,
        username,
        profile_image,
        bio,
        location,
        gender,
        is_verified,
        is_banned,
        COALESCE(total_coins, 0)::BIGINT AS total_coins,
        COALESCE(purchased_coins, 0)::BIGINT AS purchased_coins,
        COALESCE(redeemable_coins, 0)::BIGINT AS redeemable_coins,
        total_followers,
        total_following,
        total_posts,
        created_on,
        updated_at,
        updated_on
      FROM users
      ${whereClause}
      ORDER BY created_on DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1};
    `;

    values.push(limit, offset);

    // Run queries concurrently
    const [countsRes, totalCountRes, dataRes] = await Promise.all([
      pool.query(countsSql),
      pool.query(totalCountSql, values.slice(0, paramIndex - 1)),
      pool.query(dataSql, values),
    ]);

    const counts = countsRes.rows[0] || {
      total_users: 0,
      active_count: 0,
      deactivated_count: 0,
      creator_count: 0,
    };

    const totalRecords = totalCountRes.rows[0]?.total || 0;

    // Format for frontend UserTable / UsersPage
    const users = dataRes.rows.map((u) => {
      const isBanned = Boolean(u.is_banned);
      const isVerified = Boolean(u.is_verified);

      return {
        id: u.user_id,
        userId: u.user_id,
        rawId: u.id,
        name: u.name || "Anonymous User",
        username: u.username || "user",
        phone: u.phone_number || "N/A",
        avatar: u.profile_image || DEFAULT_AVATAR,
        is_verified: isVerified,
        is_banned: isBanned,
        status: isBanned ? "deactivated" : "active",
        coinsBalance: parseInt(u.total_coins, 10),
        purchasedCoins: parseInt(u.purchased_coins, 10),
        redeemableCoins: parseInt(u.redeemable_coins, 10),
        joinedDate: u.created_on
          ? new Date(u.created_on).toLocaleDateString("en-IN", {
              day: "2-digit",
              month: "short",
              year: "numeric",
            })
          : "N/A",
        lastActive: u.updated_at || u.updated_on
          ? new Date(u.updated_at || u.updated_on).toLocaleDateString("en-IN", {
              day: "2-digit",
              month: "short",
              hour: "2-digit",
              minute: "2-digit",
            })
          : "N/A",
        bio: u.bio,
        location: u.location,
        gender: u.gender,
        totalFollowers: u.total_followers || 0,
        totalFollowing: u.total_following || 0,
        totalPosts: u.total_posts || 0,
      };
    });

    return res.json({
      success: true,
      counts: {
        totalUsers: counts.total_users,
        activeCount: counts.active_count,
        deactivatedCount: counts.deactivated_count,
        creatorCount: counts.creator_count,
      },
      users,
      pagination: {
        page,
        limit,
        total: totalRecords,
        totalPages: Math.ceil(totalRecords / limit) || 1,
      },
    });
  } catch (err) {
    console.error("Admin get users error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch user directory",
      error: err.message,
    });
  }
});

/**
 * GET /api/admin/users/:userId
 * Fetch single user complete details
 */
router.get("/:userId", async (req, res) => {
  const { userId } = req.params;

  try {
    const isUuid = isValidUUID(userId);
    const query = isUuid
      ? `SELECT * FROM users WHERE user_id = $1 LIMIT 1`
      : `SELECT * FROM users WHERE username = $1 LIMIT 1`;

    const result = await pool.query(query, [userId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const u = result.rows[0];
    const isBanned = Boolean(u.is_banned);

    return res.json({
      success: true,
      user: {
        id: u.user_id,
        userId: u.user_id,
        rawId: u.id,
        name: u.name || "Anonymous User",
        username: u.username || "user",
        phone: u.phone_number,
        avatar: u.profile_image || DEFAULT_AVATAR,
        bio: u.bio,
        gender: u.gender,
        location: u.location,
        zodiac: u.zodiac,
        is_verified: Boolean(u.is_verified),
        is_banned: isBanned,
        status: isBanned ? "deactivated" : "active",
        totalCoins: parseInt(u.total_coins || 0, 10),
        purchasedCoins: parseInt(u.purchased_coins || 0, 10),
        redeemableCoins: parseInt(u.redeemable_coins || 0, 10),
        totalFollowers: u.total_followers || 0,
        totalFollowing: u.total_following || 0,
        totalPosts: u.total_posts || 0,
        createdOn: u.created_on,
        updatedAt: u.updated_at,
      },
    });
  } catch (err) {
    console.error("Admin get user details error:", err);
    return res.status(500).json({ success: false, message: "Failed to fetch user profile" });
  }
});

/**
 * PATCH /api/admin/users/:userId/status
 * or POST /api/admin/users/:userId/toggle-status
 * 
 * Deactivates (bans) or reactivates an account:
 * - When deactivating:
 *   1. Sets is_banned = TRUE
 *   2. Deletes all refresh_tokens for this user (terminating all active sessions)
 *   3. Deletes device tokens (stopping push notification session pings)
 * - When activating:
 *   1. Sets is_banned = FALSE
 */
const handleStatusChange = async (req, res) => {
  const { userId } = req.params;
  const isUuid = isValidUUID(userId);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1. Fetch current user
    const findQuery = isUuid
      ? `SELECT user_id, name, username, is_banned FROM users WHERE user_id = $1 FOR UPDATE`
      : `SELECT user_id, name, username, is_banned FROM users WHERE username = $1 FOR UPDATE`;

    const userRes = await client.query(findQuery, [userId]);
    if (userRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const user = userRes.rows[0];
    const currentIsBanned = Boolean(user.is_banned);

    // 2. Determine target ban state
    let targetIsBanned;
    if (typeof req.body.is_banned === "boolean") {
      targetIsBanned = req.body.is_banned;
    } else if (req.body.status) {
      targetIsBanned = req.body.status.toLowerCase() === "deactivated" || req.body.status.toLowerCase() === "banned";
    } else {
      // Toggle
      targetIsBanned = !currentIsBanned;
    }

    // 3. Update user status in DB
    await client.query(
      `UPDATE users 
       SET is_banned = $1, updated_at = NOW() 
       WHERE user_id = $2`,
      [targetIsBanned, user.user_id]
    );

    let sessionsTerminated = 0;

    if (targetIsBanned) {
      // 4. Ban Action: Delete all refresh tokens to terminate all active sessions immediately
      const tokenDelRes = await client.query(
        `DELETE FROM refresh_tokens WHERE user_id = $1`,
        [user.user_id]
      );
      sessionsTerminated = tokenDelRes.rowCount || 0;

      // 5. Delete device notification tokens
      await client.query(
        `DELETE FROM devices WHERE user_id = $1`,
        [user.user_id]
      );
    }

    await client.query("COMMIT");

    const newStatus = targetIsBanned ? "deactivated" : "active";
    const message = targetIsBanned
      ? `User ${user.name} (@${user.username}) deactivated. All ${sessionsTerminated} active session(s) were revoked.`
      : `User ${user.name} (@${user.username}) reactivated successfully.`;

    return res.json({
      success: true,
      message,
      userId: user.user_id,
      is_banned: targetIsBanned,
      status: newStatus,
      sessionsTerminated: targetIsBanned ? sessionsTerminated : 0,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Admin toggle user status error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to update user status",
      error: err.message,
    });
  } finally {
    client.release();
  }
};

router.patch("/:userId/status", handleStatusChange);
router.post("/:userId/toggle-status", handleStatusChange);

/**
 * GET /api/admin/users/:userId/transactions
 * Fetch all coin transactions and ledger history for a specific user
 */
router.get("/:userId/transactions", async (req, res) => {
  const { userId } = req.params;
  const isUuid = isValidUUID(userId);

  try {
    // 1. Get user summary
    const userSql = isUuid
      ? `SELECT user_id, name, username, phone_number, profile_image, is_verified, is_banned,
                COALESCE(total_coins, 0)::BIGINT AS total_coins,
                COALESCE(purchased_coins, 0)::BIGINT AS purchased_coins,
                COALESCE(redeemable_coins, 0)::BIGINT AS redeemable_coins
         FROM users WHERE user_id = $1 LIMIT 1`
      : `SELECT user_id, name, username, phone_number, profile_image, is_verified, is_banned,
                COALESCE(total_coins, 0)::BIGINT AS total_coins,
                COALESCE(purchased_coins, 0)::BIGINT AS purchased_coins,
                COALESCE(redeemable_coins, 0)::BIGINT AS redeemable_coins
         FROM users WHERE username = $1 LIMIT 1`;

    const userRes = await pool.query(userSql, [userId]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const user = userRes.rows[0];

    // 2. Aggregate transaction statistics for this user
    const statsSql = `
      SELECT 
        COALESCE(SUM(price_paid) FILTER (WHERE type = 'PURCHASED' AND status = 'COMPLETED'), 0)::NUMERIC(10, 2) AS total_spent_inr,
        COALESCE(SUM(coins) FILTER (WHERE type = 'PURCHASED' AND status = 'COMPLETED'), 0)::BIGINT AS total_purchased_coins,
        COALESCE(SUM(coins) FILTER (WHERE type = 'APP_BONUS' AND status = 'COMPLETED'), 0)::BIGINT AS total_bonus_coins,
        COALESCE(SUM(coins) FILTER (WHERE type = 'REDEEMED' AND status = 'COMPLETED'), 0)::BIGINT AS total_redeemed_coins,
        COUNT(*)::INT AS total_transactions_count
      FROM coin_transactions
      WHERE user_id = $1;
    `;

    // 3. Detailed transaction rows
    const txSql = `
      SELECT 
        id,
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
        status,
        created_at
      FROM coin_transactions
      WHERE user_id = $1
      ORDER BY created_at DESC;
    `;

    const [statsRes, txRes] = await Promise.all([
      pool.query(statsSql, [user.user_id]),
      pool.query(txSql, [user.user_id]),
    ]);

    const stats = statsRes.rows[0] || {};

    const transactions = txRes.rows.map((row) => ({
      id: `TXN-${row.id}`,
      rawId: row.id,
      userId: row.user_id,
      userName: user.name || "Anonymous User",
      userUsername: user.username || "user",
      userAvatar: user.profile_image || DEFAULT_AVATAR,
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
      productId: row.product_id || (row.type === "PURCHASED" ? "pack" : "admin_adjustment"),
      sku: row.product_id || (row.type === "PURCHASED" ? "pack" : "admin_adjustment"),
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
      user: {
        userId: user.user_id,
        name: user.name,
        username: user.username,
        avatar: user.profile_image || DEFAULT_AVATAR,
        totalCoins: parseInt(user.total_coins, 10),
        purchasedCoins: parseInt(user.purchased_coins, 10),
        redeemableCoins: parseInt(user.redeemable_coins, 10),
        isVerified: user.is_verified,
        isBanned: user.is_banned,
      },
      summary: {
        totalSpentInr: parseFloat(stats.total_spent_inr || 0),
        totalPurchasedCoins: parseInt(stats.total_purchased_coins || 0, 10),
        totalBonusCoins: parseInt(stats.total_bonus_coins || 0, 10),
        totalRedeemedCoins: parseInt(stats.total_redeemed_coins || 0, 10),
        totalTransactionsCount: stats.total_transactions_count || 0,
      },
      transactions,
    });
  } catch (err) {
    console.error("Admin get user coin transactions error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch user coin transactions",
      error: err.message,
    });
  }
});

/**
 * POST /api/admin/users/:userId/coins/adjust
 * Adjust user coin balance (Grant bonus or deduct penalty)
 * Body:
 *   action : 'add' | 'deduct'
 *   amount : number (integer > 0)
 *   reason : string (mandatory explanation)
 */
router.post("/:userId/coins/adjust", async (req, res) => {
  const { userId } = req.params;
  const isUuid = isValidUUID(userId);

  const { action, amount: rawAmount, reason: rawReason } = req.body;

  const validAction = (action || "").toLowerCase().trim();
  if (validAction !== "add" && validAction !== "deduct") {
    return res.status(400).json({
      success: false,
      message: "Action must be either 'add' (bonus) or 'deduct' (removal)",
    });
  }

  const amount = parseInt(rawAmount, 10);
  if (isNaN(amount) || amount <= 0) {
    return res.status(400).json({
      success: false,
      message: "Amount must be a positive whole number greater than 0",
    });
  }

  const reason = (rawReason || "").trim();
  if (!reason || reason.length < 3) {
    return res.status(400).json({
      success: false,
      message: "A clear reason (at least 3 characters) is required for coin adjustments",
    });
  }

  const adminName = req.admin?.name || req.admin?.adminId || "Admin";

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1. Fetch & lock user row
    const userQuery = isUuid
      ? `SELECT user_id, name, username, COALESCE(total_coins, 0)::BIGINT AS total_coins FROM users WHERE user_id = $1 FOR UPDATE`
      : `SELECT user_id, name, username, COALESCE(total_coins, 0)::BIGINT AS total_coins FROM users WHERE username = $1 FOR UPDATE`;

    const userRes = await client.query(userQuery, [userId]);
    if (userRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const user = userRes.rows[0];
    const currentBalance = parseInt(user.total_coins, 10);

    let newBalance;
    let txType;
    let description;

    if (validAction === "add") {
      newBalance = currentBalance + amount;
      txType = "APP_BONUS";
      description = `Admin Bonus (${adminName}): ${reason}`;
    } else {
      // Deduct
      if (currentBalance < amount) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          success: false,
          message: `Cannot deduct ${amount} coins. User only has ${currentBalance} coins available.`,
          currentBalance,
        });
      }
      newBalance = currentBalance - amount;
      txType = "REDEEMED";
      description = `Admin Deduction (${adminName}): ${reason}`;
    }

    // 2. Update user's balance
    await client.query(
      `UPDATE users 
       SET total_coins = $1, updated_at = NOW() 
       WHERE user_id = $2`,
      [newBalance, user.user_id]
    );

    // 3. Insert transaction into coin_transactions ledger
    const adminOrderId = validAction === "add" ? `ADM-BONUS-${Date.now()}` : `ADM-DEDUCT-${Date.now()}`;
    const txInsertRes = await client.query(
      `INSERT INTO coin_transactions (
         user_id,
         type,
         coins,
         balance_after,
         description,
         payment_provider,
         order_id,
         product_id,
         price_paid,
         currency,
         status
       ) VALUES ($1, $2, $3, $4, $5, 'Admin Portal', $6, 'admin_adjustment', 0.00, 'INR', 'COMPLETED')
       RETURNING id, created_at`,
      [user.user_id, txType, amount, newBalance, description, adminOrderId]
    );

    await client.query("COMMIT");

    const message =
      validAction === "add"
        ? `Successfully added ${amount.toLocaleString("en-IN")} bonus coins to @${user.username}. New balance: ${newBalance.toLocaleString("en-IN")} coins.`
        : `Successfully deducted ${amount.toLocaleString("en-IN")} coins from @${user.username}. New balance: ${newBalance.toLocaleString("en-IN")} coins.`;

    return res.json({
      success: true,
      message,
      action: validAction,
      amount,
      previousBalance: currentBalance,
      balanceAfter: newBalance,
      transactionId: `TXN-${txInsertRes.rows[0].id}`,
      user: {
        userId: user.user_id,
        username: user.username,
        name: user.name,
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Admin adjust user coins error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to adjust user coins",
      error: err.message,
    });
  } finally {
    client.release();
  }
});

module.exports = router;
