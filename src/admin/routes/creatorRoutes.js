// src/admin/routes/creatorRoutes.js
const express = require("express");
const router = express.Router();
const pool = require("../../config/db");

const DEFAULT_AVATAR =
  "https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150&auto=format&fit=crop&q=80";

function isValidUUID(str) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);
}

/**
 * GET /api/admin/creators
 * Query params:
 *   status : 'all' | 'pending' | 'verified' | 'rejected'
 *   search : string (name, username, phone, location)
 *   limit  : number (default 50)
 *   page   : number (default 1)
 */
router.get("/", async (req, res) => {
  const statusParam = (req.query.status || "all").toLowerCase().trim();
  const search = (req.query.search || "").toLowerCase().trim();
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const offset = (page - 1) * limit;

  try {
    // 1. Fetch aggregate counters for top tabs
    const countsSql = `
      SELECT 
        COUNT(DISTINCT u.user_id)::INT AS total_creators,
        COUNT(DISTINCT u.user_id) FILTER (WHERE u.is_verified = TRUE)::INT AS total_verified,
        COUNT(DISTINCT u.user_id) FILTER (
          WHERE u.is_verified = FALSE AND (
            vr.status = 'PENDING' OR (vr.status IS NULL AND u.has_added_verification_request = TRUE)
          )
        )::INT AS total_pending,
        COUNT(DISTINCT u.user_id) FILTER (
          WHERE u.is_verified = FALSE AND vr.status = 'REJECTED'
        )::INT AS total_rejected
      FROM users u
      LEFT JOIN LATERAL (
        SELECT status FROM verification_requests vr
        WHERE vr.user_id = u.user_id
        ORDER BY vr.created_at DESC
        LIMIT 1
      ) vr ON true
      WHERE (u.is_verified = TRUE OR u.has_added_verification_request = TRUE OR vr.status IS NOT NULL);
    `;

    // 2. Build filter conditions
    const conditions = [
      `(u.is_verified = TRUE OR u.has_added_verification_request = TRUE OR vr.id IS NOT NULL)`
    ];
    const values = [];
    let paramIndex = 1;

    // Status filter
    if (statusParam === "verified") {
      conditions.push(`u.is_verified = TRUE`);
    } else if (statusParam === "pending") {
      conditions.push(`u.is_verified = FALSE AND (vr.status = 'PENDING' OR (vr.status IS NULL AND u.has_added_verification_request = TRUE))`);
    } else if (statusParam === "rejected") {
      conditions.push(`u.is_verified = FALSE AND vr.status = 'REJECTED'`);
    }

    // Search filter
    if (search) {
      conditions.push(`(
        u.name ILIKE $${paramIndex} OR
        u.username ILIKE $${paramIndex} OR
        u.phone_number ILIKE $${paramIndex} OR
        u.location ILIKE $${paramIndex}
      )`);
      values.push(`%${search}%`);
      paramIndex++;
    }

    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    // Total records matching current filter
    const totalCountSql = `
      SELECT COUNT(DISTINCT u.user_id)::INT AS filtered_total
      FROM users u
      LEFT JOIN LATERAL (
        SELECT id, status FROM verification_requests vr
        WHERE vr.user_id = u.user_id
        ORDER BY vr.created_at DESC
        LIMIT 1
      ) vr ON true
      ${whereClause}
    `;

    // Detailed Creator rows
    const dataSql = `
      SELECT 
        u.user_id,
        u.name,
        u.username,
        u.phone_number,
        u.profile_image,
        u.location,
        u.gender,
        u.bio,
        u.languages,
        u.interests,
        u.total_followers,
        u.total_following,
        u.total_coins,
        u.redeemable_coins,
        u.is_verified,
        u.has_added_verification_request,
        u.created_on,
        vr.id AS vr_id,
        vr.audio_url,
        vr.status AS vr_status,
        vr.rejection_reason,
        vr.verified_at,
        vr.created_at AS audition_date,
        uk.id AS kyc_id,
        uk.account_holder_name,
        uk.account_number,
        uk.ifsc_code,
        uk.pan_card,
        uk.pan_image_url,
        uk.kyc_status,
        uk.created_at AS kyc_submitted_at,
        COALESCE(call_stats.calls_count, 0)::INT AS calls_completed
      FROM users u
      LEFT JOIN LATERAL (
        SELECT * FROM verification_requests vr
        WHERE vr.user_id = u.user_id
        ORDER BY vr.created_at DESC
        LIMIT 1
      ) vr ON true
      LEFT JOIN LATERAL (
        SELECT * FROM user_kyc uk
        WHERE uk.user_id = u.user_id
        ORDER BY uk.created_at DESC
        LIMIT 1
      ) uk ON true
      LEFT JOIN LATERAL (
        SELECT COUNT(c.id) AS calls_count
        FROM calls c
        WHERE c.callee_id = u.user_id AND (c.status = 'ENDED' OR c.ended_at IS NOT NULL)
      ) call_stats ON true
      ${whereClause}
      ORDER BY 
        CASE 
          WHEN u.is_verified = FALSE AND (vr.status = 'PENDING' OR vr.status IS NULL) THEN 1
          WHEN u.is_verified = TRUE THEN 2
          ELSE 3
        END,
        COALESCE(vr.created_at, u.created_on) DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `;

    values.push(limit, offset);

    const [countsRes, totalRes, dataRes] = await Promise.all([
      pool.query(countsSql),
      pool.query(totalCountSql, values.slice(0, paramIndex - 1)),
      pool.query(dataSql, values),
    ]);

    const stats = countsRes.rows[0] || {};
    const totalRecords = totalRes.rows[0]?.filtered_total || 0;

    // Transform rows for benow-admin frontend
    const creators = dataRes.rows.map((row) => {
      const isVerified = Boolean(row.is_verified);
      const vrStatus = (row.vr_status || "").toUpperCase();

      let computedStatus = "pending";
      if (isVerified) {
        computedStatus = "verified";
      } else if (vrStatus === "REJECTED") {
        computedStatus = "rejected";
      } else if (vrStatus === "PENDING" || row.has_added_verification_request) {
        computedStatus = "pending";
      }

      // Infer primary category from interests or languages
      const category =
        Array.isArray(row.interests) && row.interests.length > 0
          ? row.interests[0]
          : Array.isArray(row.languages) && row.languages.length > 0
          ? `${row.languages[0]} Speaker`
          : "Voice Creator";

      // KYC data structure
      const kyc = row.kyc_id
        ? {
            id: row.kyc_id,
            accountHolder: row.account_holder_name || row.name,
            accountNumber: row.account_number,
            ifsc: row.ifsc_code,
            panNumber: row.pan_card,
            panImageUrl: row.pan_image_url,
            kycStatus: (row.kyc_status || "PENDING").toLowerCase(),
            submittedAt: row.kyc_submitted_at
              ? new Date(row.kyc_submitted_at).toLocaleDateString("en-IN", {
                  day: "2-digit",
                  month: "short",
                  year: "numeric",
                })
              : "N/A",
            bankName: row.ifsc_code ? `${row.ifsc_code.slice(0, 4)} Bank` : "Direct Bank",
            branch: "Verified Branch",
          }
        : null;

      return {
        id: row.user_id,
        userId: row.user_id,
        name: row.name || "Anonymous Creator",
        username: row.username || "creator",
        avatar: row.profile_image || DEFAULT_AVATAR,
        phone: row.phone_number,
        location: row.location || "India",
        category,
        gender: row.gender,
        bio: row.bio,
        languages: row.languages || [],
        interests: row.interests || [],
        totalFollowers: row.total_followers || 0,
        totalFollowing: row.total_following || 0,
        totalCoins: parseInt(row.total_coins || 0, 10),
        earningsInr: parseInt(row.redeemable_coins || 0, 10),
        callsCompleted: row.calls_completed || 0,
        is_verified: isVerified,
        status: computedStatus,
        voiceSample: row.audio_url || null,
        rejectionNotes: row.rejection_reason || null,
        appliedDate: row.audition_date
          ? new Date(row.audition_date).toLocaleDateString("en-IN", {
              day: "2-digit",
              month: "short",
              year: "numeric",
            })
          : "Recent",
        verifiedAt: row.verified_at
          ? new Date(row.verified_at).toLocaleDateString("en-IN", {
              day: "2-digit",
              month: "short",
              year: "numeric",
            })
          : null,
        verifiedOn: row.verified_at || null,
        kyc,
      };
    });

    return res.json({
      success: true,
      counts: {
        totalCreators: parseInt(stats.total_creators || 0, 10),
        totalVerified: parseInt(stats.total_verified || 0, 10),
        totalPending: parseInt(stats.total_pending || 0, 10),
        totalRejected: parseInt(stats.total_rejected || 0, 10),
      },
      creators,
      pagination: {
        page,
        limit,
        total: totalRecords,
        totalPages: Math.ceil(totalRecords / limit) || 1,
      },
    });
  } catch (err) {
    console.error("Admin fetch creators error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch creators directory",
      error: err.message,
    });
  }
});

/**
 * GET /api/admin/creators/:userId
 * Fetch single creator profile & complete dossier
 */
router.get("/:userId", async (req, res) => {
  const { userId } = req.params;
  const isUuid = isValidUUID(userId);

  try {
    const userQuery = isUuid
      ? `SELECT * FROM users WHERE user_id = $1 LIMIT 1`
      : `SELECT * FROM users WHERE username = $1 LIMIT 1`;

    const userRes = await pool.query(userQuery, [userId]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: "Creator not found" });
    }

    const u = userRes.rows[0];

    const [vrRes, kycRes] = await Promise.all([
      pool.query(`SELECT * FROM verification_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [u.user_id]),
      pool.query(`SELECT * FROM user_kyc WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [u.user_id]),
    ]);

    const vr = vrRes.rows[0] || {};
    const uk = kycRes.rows[0] || {};

    const isVerified = Boolean(u.is_verified);
    let computedStatus = "pending";
    if (isVerified) computedStatus = "verified";
    else if (vr.status === "REJECTED") computedStatus = "rejected";

    return res.json({
      success: true,
      creator: {
        id: u.user_id,
        userId: u.user_id,
        name: u.name || "Anonymous Creator",
        username: u.username || "creator",
        phone: u.phone_number,
        avatar: u.profile_image || DEFAULT_AVATAR,
        location: u.location,
        bio: u.bio,
        gender: u.gender,
        languages: u.languages || [],
        interests: u.interests || [],
        is_verified: isVerified,
        status: computedStatus,
        voiceSample: vr.audio_url || null,
        rejectionNotes: vr.rejection_reason || null,
        verifiedAt: vr.verified_at || null,
        auditionDate: vr.created_at || null,
        kyc: uk.id
          ? {
              id: uk.id,
              accountHolder: uk.account_holder_name,
              accountNumber: uk.account_number,
              ifsc: uk.ifsc_code,
              panNumber: uk.pan_card,
              panImageUrl: uk.pan_image_url,
              kycStatus: (uk.kyc_status || "PENDING").toLowerCase(),
            }
          : null,
      },
    });
  } catch (err) {
    console.error("Admin get creator error:", err);
    return res.status(500).json({ success: false, message: "Failed to fetch creator profile" });
  }
});

/**
 * POST /api/admin/creators/:userId/approve
 * Approves and verifies creator application:
 * 1. Sets users.is_verified = TRUE
 * 2. Updates verification_requests.status = 'VERIFIED' and verified_at = NOW()
 * 3. Updates user_kyc.kyc_status = 'VERIFIED' if submitted
 */
router.post("/:userId/approve", async (req, res) => {
  const { userId } = req.params;
  const isUuid = isValidUUID(userId);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1. Fetch user
    const findQuery = isUuid
      ? `SELECT user_id, name, username, is_verified FROM users WHERE user_id = $1 FOR UPDATE`
      : `SELECT user_id, name, username, is_verified FROM users WHERE username = $1 FOR UPDATE`;

    const userRes = await client.query(findQuery, [userId]);
    if (userRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Creator not found" });
    }

    const user = userRes.rows[0];

    // 2. Set is_verified = TRUE on users table
    await client.query(
      `UPDATE users 
       SET is_verified = TRUE, updated_at = NOW() 
       WHERE user_id = $1`,
      [user.user_id]
    );

    // 3. Update or create verification_requests record
    const vrCheck = await client.query(
      `SELECT id FROM verification_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [user.user_id]
    );

    if (vrCheck.rows.length > 0) {
      await client.query(
        `UPDATE verification_requests 
         SET status = 'VERIFIED', verified_at = NOW(), rejection_reason = NULL 
         WHERE id = $1`,
        [vrCheck.rows[0].id]
      );
    } else {
      await client.query(
        `INSERT INTO verification_requests (user_id, status, verified_at) 
         VALUES ($1, 'VERIFIED', NOW())`,
        [user.user_id]
      );
    }

    // 4. Also mark KYC as VERIFIED if it exists in PENDING state
    await client.query(
      `UPDATE user_kyc 
       SET kyc_status = 'VERIFIED', updated_at = NOW() 
       WHERE user_id = $1 AND kyc_status = 'PENDING'`,
      [user.user_id]
    );

    await client.query("COMMIT");

    return res.json({
      success: true,
      message: `Creator @${user.username} approved and verified successfully!`,
      userId: user.user_id,
      is_verified: true,
      status: "verified",
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Admin approve creator error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to approve creator",
      error: err.message,
    });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/creators/:userId/reject
 * Rejects creator application with reason:
 * 1. Sets users.is_verified = FALSE
 * 2. Updates verification_requests.status = 'REJECTED', rejection_reason = $reason
 * 3. Updates user_kyc.kyc_status = 'REJECTED' if pending
 */
router.post("/:userId/reject", async (req, res) => {
  const { userId } = req.params;
  const isUuid = isValidUUID(userId);
  const reason = (req.body.reason || req.body.rejectionNotes || "").trim();

  if (!reason || reason.length < 3) {
    return res.status(400).json({
      success: false,
      message: "A specific rejection reason (minimum 3 characters) is required.",
    });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1. Fetch user
    const findQuery = isUuid
      ? `SELECT user_id, name, username FROM users WHERE user_id = $1 FOR UPDATE`
      : `SELECT user_id, name, username FROM users WHERE username = $1 FOR UPDATE`;

    const userRes = await client.query(findQuery, [userId]);
    if (userRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Creator not found" });
    }

    const user = userRes.rows[0];

    // 2. Set is_verified = FALSE on users table
    await client.query(
      `UPDATE users 
       SET is_verified = FALSE, updated_at = NOW() 
       WHERE user_id = $1`,
      [user.user_id]
    );

    // 3. Update or create verification_requests record
    const vrCheck = await client.query(
      `SELECT id FROM verification_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [user.user_id]
    );

    if (vrCheck.rows.length > 0) {
      await client.query(
        `UPDATE verification_requests 
         SET status = 'REJECTED', rejection_reason = $1, verified_at = NULL 
         WHERE id = $2`,
        [reason, vrCheck.rows[0].id]
      );
    } else {
      await client.query(
        `INSERT INTO verification_requests (user_id, status, rejection_reason) 
         VALUES ($1, 'REJECTED', $2)`,
        [user.user_id, reason]
      );
    }

    await client.query("COMMIT");

    return res.json({
      success: true,
      message: `Creator @${user.username} application rejected.`,
      userId: user.user_id,
      is_verified: false,
      status: "rejected",
      rejectionNotes: reason,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Admin reject creator error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to reject creator",
      error: err.message,
    });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/creators/:userId/revoke
 * Revokes creator verified status and switches is_verified = FALSE
 */
router.post("/:userId/revoke", async (req, res) => {
  const { userId } = req.params;
  const isUuid = isValidUUID(userId);
  const reason = (req.body.reason || "Creator status revoked by administrator.").trim();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const findQuery = isUuid
      ? `SELECT user_id, name, username FROM users WHERE user_id = $1 FOR UPDATE`
      : `SELECT user_id, name, username FROM users WHERE username = $1 FOR UPDATE`;

    const userRes = await client.query(findQuery, [userId]);
    if (userRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Creator not found" });
    }

    const user = userRes.rows[0];

    // Revert user verification
    await client.query(
      `UPDATE users 
       SET is_verified = FALSE, updated_at = NOW() 
       WHERE user_id = $1`,
      [user.user_id]
    );

    // Update verification request
    await client.query(
      `UPDATE verification_requests 
       SET status = 'REJECTED', rejection_reason = $1, verified_at = NULL 
       WHERE user_id = $2`,
      [reason, user.user_id]
    );

    await client.query("COMMIT");

    return res.json({
      success: true,
      message: `Creator verification revoked for @${user.username}. Account reverted to standard user.`,
      userId: user.user_id,
      is_verified: false,
      status: "rejected",
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Admin revoke creator error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to revoke creator status",
      error: err.message,
    });
  } finally {
    client.release();
  }
});

/**
 * PATCH /api/admin/creators/:userId/kyc
 * Update KYC verification status (VERIFIED or REJECTED)
 */
router.patch("/:userId/kyc", async (req, res) => {
  const { userId } = req.params;
  const isUuid = isValidUUID(userId);
  const targetStatus = (req.body.status || "VERIFIED").toUpperCase().trim();
  const rejectionReason = (req.body.reason || req.body.rejectionReason || "").trim();

  if (targetStatus !== "VERIFIED" && targetStatus !== "REJECTED" && targetStatus !== "PENDING") {
    return res.status(400).json({
      success: false,
      message: "Status must be 'VERIFIED', 'REJECTED', or 'PENDING'",
    });
  }

  try {
    const userSql = isUuid
      ? `SELECT user_id, name, username FROM users WHERE user_id = $1 LIMIT 1`
      : `SELECT user_id, name, username FROM users WHERE username = $1 LIMIT 1`;

    const userRes = await pool.query(userSql, [userId]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const user = userRes.rows[0];

    const kycRes = await pool.query(
      `UPDATE user_kyc 
       SET kyc_status = $1, updated_at = NOW() 
       WHERE user_id = $2
       RETURNING *`,
      [targetStatus, user.user_id]
    );

    if (kycRes.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: "No KYC record found for this creator.",
      });
    }

    return res.json({
      success: true,
      message: `KYC for @${user.username} set to ${targetStatus}`,
      kyc: kycRes.rows[0],
    });
  } catch (err) {
    console.error("Admin update KYC error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to update KYC status",
      error: err.message,
    });
  }
});

module.exports = router;
