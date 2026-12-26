// src/admin/routes/subBrokerRoutes.js
const express = require("express");
const router = express.Router();
const pool = require("../../config/db");
const { hashPassword } = require("../utils/passwordHelper");

/**
 * Format sub-broker row for safe output (omitting password_hash)
 */
function formatSubBroker(row) {
  if (!row) return null;
  const coinsBalance = parseInt(row.coins_balance || 0, 10);
  const totalAllocated = parseInt(row.total_coins_allocated || 0, 10);
  const totalSold = parseInt(row.total_coins_sold || 0, 10);

  return {
    id: row.id,
    brokerCode: row.broker_code,
    name: row.name,
    email: row.email,
    whatsappNumber: row.whatsapp_number,
    phone: row.whatsapp_number,
    coinsBalance,
    totalCoinsAllocated: totalAllocated,
    totalCoinsSold: totalSold,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Generate next unique broker code: e.g. BRK-101, BRK-102...
 */
async function generateBrokerCode(client) {
  const res = await client.query(`
    SELECT broker_code FROM sub_brokers 
    WHERE broker_code LIKE 'BRK-%' 
    ORDER BY created_at DESC 
    LIMIT 1;
  `);

  if (res.rowCount === 0) {
    return "BRK-101";
  }

  const lastCode = res.rows[0].broker_code;
  const match = lastCode.match(/^BRK-(\d+)$/);
  if (match) {
    const nextNum = parseInt(match[1], 10) + 1;
    return `BRK-${nextNum}`;
  }

  return `BRK-${Date.now().toString().slice(-4)}`;
}

/**
 * GET /api/admin/sub-brokers
 * List sub-brokers with search, filter, and overall stats
 */
router.get("/", async (req, res) => {
  try {
    const search = (req.query.search || "").trim();
    const status = (req.query.status || "all").toLowerCase().trim();

    let query = `SELECT * FROM sub_brokers`;
    const conditions = [];
    const params = [];

    if (status === "active") {
      conditions.push(`is_active = TRUE`);
    } else if (status === "inactive" || status === "suspended") {
      conditions.push(`is_active = FALSE`);
    }

    if (search) {
      params.push(`%${search}%`);
      const pIdx = params.length;
      conditions.push(`(
        name ILIKE $${pIdx} OR
        email ILIKE $${pIdx} OR
        whatsapp_number ILIKE $${pIdx} OR
        broker_code ILIKE $${pIdx}
      )`);
    }

    if (conditions.length > 0) {
      query += ` WHERE ${conditions.join(" AND ")}`;
    }

    query += ` ORDER BY created_at DESC;`;

    const [listRes, statsRes] = await Promise.all([
      pool.query(query, params),
      pool.query(`
        SELECT 
          COUNT(*)::INT AS total_count,
          COUNT(*) FILTER (WHERE is_active IS TRUE)::INT AS active_count,
          COUNT(*) FILTER (WHERE is_active IS FALSE)::INT AS inactive_count,
          COALESCE(SUM(coins_balance), 0)::BIGINT AS total_inventory_coins,
          COALESCE(SUM(total_coins_allocated), 0)::BIGINT AS total_allocated_coins,
          COALESCE(SUM(total_coins_sold), 0)::BIGINT AS total_sold_coins
        FROM sub_brokers;
      `),
    ]);

    const stats = statsRes.rows[0] || {
      total_count: 0,
      active_count: 0,
      inactive_count: 0,
      total_inventory_coins: 0,
      total_allocated_coins: 0,
      total_sold_coins: 0,
    };

    return res.status(200).json({
      success: true,
      count: listRes.rowCount,
      stats: {
        totalBrokers: stats.total_count,
        activeBrokers: stats.active_count,
        inactiveBrokers: stats.inactive_count,
        totalInventoryCoins: parseInt(stats.total_inventory_coins || 0, 10),
        totalAllocatedCoins: parseInt(stats.total_allocated_coins || 0, 10),
        totalSoldCoins: parseInt(stats.total_sold_coins || 0, 10),
      },
      subBrokers: listRes.rows.map(formatSubBroker),
    });
  } catch (error) {
    console.error("[SubBrokerRoutes] GET / error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch sub-brokers: " + (error.message || "Database error"),
    });
  }
});

/**
 * GET /api/admin/sub-brokers/:id
 * Get single sub-broker profile and coin transaction ledger
 */
router.get("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const brokerRes = await pool.query(
      `SELECT * FROM sub_brokers WHERE id::text = $1 OR broker_code = $1;`,
      [id]
    );

    if (brokerRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Sub-broker not found" });
    }

    const broker = brokerRes.rows[0];

    const txRes = await pool.query(
      `
      SELECT * FROM sub_broker_coin_transactions
      WHERE sub_broker_id = $1
      ORDER BY created_at DESC
      LIMIT 100;
      `,
      [broker.id]
    );

    return res.status(200).json({
      success: true,
      subBroker: formatSubBroker(broker),
      transactions: txRes.rows.map((tx) => ({
        id: tx.id,
        type: tx.type,
        coins: parseInt(tx.coins || 0, 10),
        balanceAfter: parseInt(tx.balance_after || 0, 10),
        notes: tx.notes,
        createdAt: tx.created_at,
      })),
    });
  } catch (error) {
    console.error("[SubBrokerRoutes] GET /:id error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch sub-broker details: " + (error.message || "Database error"),
    });
  }
});

/**
 * POST /api/admin/sub-brokers
 * Create a new sub-broker
 * Body: { name, email, whatsappNumber, password, coins }
 */
router.post("/", async (req, res) => {
  const client = await pool.connect();
  try {
    const { name, email, whatsappNumber, password, coins } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: "Sub-broker name is required" });
    }

    if (!email || !email.includes("@")) {
      return res.status(400).json({ success: false, message: "Valid email address is required" });
    }

    if (!whatsappNumber || !whatsappNumber.trim()) {
      return res.status(400).json({ success: false, message: "WhatsApp number is required" });
    }

    if (!password || password.trim().length < 6) {
      return res.status(400).json({ success: false, message: "Password must be at least 6 characters" });
    }

    const initialCoins = parseInt(coins || 0, 10);
    if (isNaN(initialCoins) || initialCoins < 0) {
      return res.status(400).json({ success: false, message: "Initial coins must be 0 or greater" });
    }

    // Check duplicate email
    const existing = await client.query(
      `SELECT id FROM sub_brokers WHERE LOWER(email) = LOWER($1);`,
      [email.trim()]
    );
    if (existing.rowCount > 0) {
      return res.status(400).json({ success: false, message: "A sub-broker with this email already exists" });
    }

    const passwordHash = await hashPassword(password.trim());

    await client.query("BEGIN");

    const brokerCode = await generateBrokerCode(client);

    const insertBrokerSql = `
      INSERT INTO sub_brokers (
        broker_code, name, email, whatsapp_number, password_hash,
        coins_balance, total_coins_allocated, total_coins_sold, is_active
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, TRUE)
      RETURNING *;
    `;

    const brokerRes = await client.query(insertBrokerSql, [
      brokerCode,
      name.trim(),
      email.trim().toLowerCase(),
      whatsappNumber.trim(),
      passwordHash,
      initialCoins,
      initialCoins,
    ]);

    const newBroker = brokerRes.rows[0];

    // If starting coins > 0, record initial allocation ledger
    if (initialCoins > 0) {
      await client.query(
        `
        INSERT INTO sub_broker_coin_transactions (
          sub_broker_id, type, coins, balance_after, admin_id, notes
        ) VALUES ($1, 'ADMIN_ALLOCATION', $2, $3, $4, 'Initial broker inventory allocation upon account creation');
        `,
        [newBroker.id, initialCoins, initialCoins, req.admin?.id || null]
      );
    }

    await client.query("COMMIT");

    return res.status(201).json({
      success: true,
      message: `Sub-broker ${newBroker.name} (${newBroker.broker_code}) created successfully`,
      subBroker: formatSubBroker(newBroker),
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("[SubBrokerRoutes] POST / error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create sub-broker: " + (error.message || "Database error"),
    });
  } finally {
    client.release();
  }
});

/**
 * PUT /api/admin/sub-brokers/:id
 * Update sub-broker profile details (name, email, whatsappNumber)
 */
router.put("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { name, email, whatsappNumber } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: "Sub-broker name is required" });
    }
    if (!email || !email.includes("@")) {
      return res.status(400).json({ success: false, message: "Valid email is required" });
    }
    if (!whatsappNumber || !whatsappNumber.trim()) {
      return res.status(400).json({ success: false, message: "WhatsApp number is required" });
    }

    // Check duplicate email for another broker
    const dupCheck = await pool.query(
      `SELECT id FROM sub_brokers WHERE LOWER(email) = LOWER($1) AND id::text != $2 AND broker_code != $2;`,
      [email.trim(), id]
    );
    if (dupCheck.rowCount > 0) {
      return res.status(400).json({ success: false, message: "Another sub-broker is already using this email" });
    }

    const updateRes = await pool.query(
      `
      UPDATE sub_brokers
      SET 
        name = $1,
        email = $2,
        whatsapp_number = $3,
        updated_at = NOW()
      WHERE id::text = $4 OR broker_code = $4
      RETURNING *;
      `,
      [name.trim(), email.trim().toLowerCase(), whatsappNumber.trim(), id]
    );

    if (updateRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Sub-broker not found" });
    }

    return res.status(200).json({
      success: true,
      message: "Sub-broker profile updated successfully",
      subBroker: formatSubBroker(updateRes.rows[0]),
    });
  } catch (error) {
    console.error("[SubBrokerRoutes] PUT /:id error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update sub-broker: " + (error.message || "Database error"),
    });
  }
});

/**
 * POST /api/admin/sub-brokers/:id/coins
 * Allocate or deduct coins to/from sub-broker inventory
 * Body: { action: 'add' | 'deduct', coins, notes }
 */
router.post("/:id/coins", async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const { action = "add", coins, notes } = req.body;

    const parsedCoins = parseInt(coins, 10);
    if (isNaN(parsedCoins) || parsedCoins <= 0) {
      return res.status(400).json({ success: false, message: "Please enter a valid positive coin amount" });
    }

    await client.query("BEGIN");

    const brokerRes = await client.query(
      `SELECT * FROM sub_brokers WHERE id::text = $1 OR broker_code = $1 FOR UPDATE;`,
      [id]
    );

    if (brokerRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Sub-broker not found" });
    }

    const currentBroker = brokerRes.rows[0];
    const currentBalance = parseInt(currentBroker.coins_balance || 0, 10);
    const isDeduct = action === "deduct";

    if (isDeduct && parsedCoins > currentBalance) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        success: false,
        message: `Cannot deduct ${parsedCoins.toLocaleString()} coins. Broker only has ${currentBalance.toLocaleString()} coins in inventory.`,
      });
    }

    const newBalance = isDeduct
      ? currentBalance - parsedCoins
      : currentBalance + parsedCoins;

    const txType = isDeduct ? "ADMIN_DEDUCTION" : "ADMIN_ALLOCATION";

    const updateRes = await client.query(
      `
      UPDATE sub_brokers
      SET 
        coins_balance = $1,
        total_coins_allocated = total_coins_allocated + $2,
        updated_at = NOW()
      WHERE id = $3
      RETURNING *;
      `,
      [newBalance, isDeduct ? 0 : parsedCoins, currentBroker.id]
    );

    // Insert into transaction ledger
    await client.query(
      `
      INSERT INTO sub_broker_coin_transactions (
        sub_broker_id, type, coins, balance_after, admin_id, notes
      ) VALUES ($1, $2, $3, $4, $5, $6);
      `,
      [
        currentBroker.id,
        txType,
        isDeduct ? -parsedCoins : parsedCoins,
        newBalance,
        req.admin?.id || null,
        notes?.trim() || (isDeduct ? "Deducted by admin" : "Admin coin inventory top-up"),
      ]
    );

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      message: `${isDeduct ? "Deducted" : "Allocated"} ${parsedCoins.toLocaleString()} coins to ${currentBroker.name}. New Balance: ${newBalance.toLocaleString()}`,
      subBroker: formatSubBroker(updateRes.rows[0]),
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("[SubBrokerRoutes] POST /:id/coins error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to allocate coins: " + (error.message || "Database error"),
    });
  } finally {
    client.release();
  }
});

/**
 * PATCH /api/admin/sub-brokers/:id/password
 * Change / reset sub-broker password
 * Body: { newPassword }
 */
router.patch("/:id/password", async (req, res) => {
  try {
    const { id } = req.params;
    const { newPassword } = req.body;

    if (!newPassword || newPassword.trim().length < 6) {
      return res.status(400).json({ success: false, message: "New password must be at least 6 characters" });
    }

    const passwordHash = await hashPassword(newPassword.trim());

    const updateRes = await pool.query(
      `
      UPDATE sub_brokers
      SET password_hash = $1, updated_at = NOW()
      WHERE id::text = $2 OR broker_code = $2
      RETURNING id, broker_code, name, email;
      `,
      [passwordHash, id]
    );

    if (updateRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Sub-broker not found" });
    }

    return res.status(200).json({
      success: true,
      message: `Password for sub-broker ${updateRes.rows[0].name} (${updateRes.rows[0].broker_code}) changed successfully`,
    });
  } catch (error) {
    console.error("[SubBrokerRoutes] PATCH /:id/password error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to change password: " + (error.message || "Database error"),
    });
  }
});

/**
 * PATCH /api/admin/sub-brokers/:id/status
 * Toggle active / deactivated status
 * Body: { isActive }
 */
router.patch("/:id/status", async (req, res) => {
  try {
    const { id } = req.params;
    let isActive = req.body.isActive;

    if (typeof isActive !== "boolean") {
      const current = await pool.query(
        `SELECT is_active FROM sub_brokers WHERE id::text = $1 OR broker_code = $1;`,
        [id]
      );
      if (current.rowCount === 0) {
        return res.status(404).json({ success: false, message: "Sub-broker not found" });
      }
      isActive = !current.rows[0].is_active;
    }

    const updateRes = await pool.query(
      `
      UPDATE sub_brokers
      SET is_active = $1, updated_at = NOW()
      WHERE id::text = $2 OR broker_code = $2
      RETURNING *;
      `,
      [isActive, id]
    );

    if (updateRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Sub-broker not found" });
    }

    return res.status(200).json({
      success: true,
      message: `Sub-broker ${updateRes.rows[0].name} is now ${isActive ? "Active" : "Deactivated"}`,
      subBroker: formatSubBroker(updateRes.rows[0]),
    });
  } catch (error) {
    console.error("[SubBrokerRoutes] PATCH /:id/status error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update status: " + (error.message || "Database error"),
    });
  }
});

/**
 * DELETE /api/admin/sub-brokers/:id
 * Delete a sub-broker
 */
router.delete("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    const delRes = await pool.query(
      `DELETE FROM sub_brokers WHERE id::text = $1 OR broker_code = $1 RETURNING broker_code, name;`,
      [id]
    );

    if (delRes.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Sub-broker not found" });
    }

    return res.status(200).json({
      success: true,
      message: `Sub-broker ${delRes.rows[0].name} (${delRes.rows[0].broker_code}) deleted successfully`,
    });
  } catch (error) {
    console.error("[SubBrokerRoutes] DELETE /:id error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to delete sub-broker: " + (error.message || "Database error"),
    });
  }
});

module.exports = router;
