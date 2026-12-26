const express = require("express");
const jwt = require("jsonwebtoken");

const router = express.Router();

const pool = require("../config/db");
const admin = require("../firebase");
const { grantBonusCoins } = require("../services/coinService");
const crypto = require("crypto");
const GRACE_WINDOW_MS = 60 * 1000;
router.post("/login-signup", async (req, res) => {
  const { firebaseToken, deviceId } = req.body;

  if (!firebaseToken || !deviceId) {
    return res.status(400).json({
      success: false,
      message: "Firebase token and device ID are required",
    });
  }

  // Firebase verification does not need a DB transaction
  let decoded;

  try {
    decoded = await admin.auth().verifyIdToken(firebaseToken);
  } catch (error) {
    console.error("Firebase verification failed:", error);

    return res.status(401).json({
      success: false,
      message: "Invalid Firebase token",
    });
  }

  const phoneNumber = decoded.phone_number;
 

  if (!phoneNumber) {
    return res.status(400).json({
      success: false,
      message: "Phone number not found in Firebase token",
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // ============================================
    // 1. FIND USER
    // ============================================

    let result = await client.query(
      `
      SELECT *
      FROM users
      WHERE phone_number = $1
      FOR UPDATE
      `,
      [phoneNumber]
    );

    let user;

    // ============================================
    // 2. CREATE USER IF NOT EXISTS
    // ============================================

    if (result.rows.length === 0) {
      result = await client.query(
        `
        INSERT INTO users (phone_number)
        VALUES ($1)
        RETURNING *
        `,
        [phoneNumber]
      );

      user = result.rows[0];

      // Award 1000 welcome bonus coins for new account
      const bonusRes = await grantBonusCoins({
        userId: user.user_id,
        coins: 1000,
        description: "Welcome bonus for creating account",
        client,
      });

      user.total_coins = bonusRes.balanceAfter;

      console.log("New user created with 1000 bonus coins:", user.user_id);
    } else {
      user = result.rows[0];

      console.log("Existing user:", user.user_id);
    }

    // ============================================
    // 3. CREATE ACCESS TOKEN
    // ============================================

    const accessToken = jwt.sign(
      {
        userId: user.user_id,
        username: user.username,
        profilePicture: user.profile_image,
        gender: user?.gender,
        languages: user?.languages || [],
      },
      process.env.ACCESS_TOKEN_SECRET,
      {
        expiresIn: "15m",
      }
    );

    // ============================================
    // 4. CREATE REFRESH TOKEN
    // ============================================

    const refreshToken = jwt.sign(
      {
        userId: user.user_id,
      },
      process.env.REFRESH_TOKEN_SECRET,
      {
        expiresIn: "30d",
      }
    );

    const expiresAt = new Date(
      Date.now() + 30 * 24 * 60 * 60 * 1000
    );

    // ============================================
    // 5. SAVE REFRESH TOKEN
    // ============================================

    await client.query(
      `
      INSERT INTO refresh_tokens (
        user_id,
        token,
        device_id,
        expires_at,
        last_used_at
      )
      VALUES ($1, $2, $3, $4, NOW())

      ON CONFLICT (user_id, device_id)
      DO UPDATE SET
        token = EXCLUDED.token,
        expires_at = EXCLUDED.expires_at,
        last_used_at = NOW()
      `,
      [
        user.user_id,
        refreshToken,
        deviceId,
        expiresAt,
      ]
    );

    // ============================================
    // 6. COMMIT
    // ============================================

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      user,
      accessToken,
      refreshToken,
    });

  } catch (error) {

    // ============================================
    // ROLLBACK
    // ============================================

    await client.query("ROLLBACK");

    console.error("Login transaction failed:", error);

    return res.status(500).json({
      success: false,
      message: "Login failed",
    });

  } finally {
    client.release();
  }
});


// -------------------- REFRESH TOKEN --------------------
router.post("/refresh", async (req, res) => {
  console.log("Refresh token request received");
  const client = await pool.connect();

  try {
    const { refreshToken, deviceId } = req.body;

    if (!refreshToken) {
      return res.status(401).json({
        success: false,
        statusCode: 401,
        message: "No refresh token",
      });
    }

    if (!deviceId) {
      return res.status(400).json({
        success: false,
        statusCode: 400,
        message: "Device ID is required",
      });
    }

    // 1. Verify the JWT first (cheap check, no database)
    let decoded;
    try {
      decoded = jwt.verify(refreshToken, process.env.REFRESH_TOKEN_SECRET);
    } catch (err) {
      console.log("[REFRESH] 403: JWT invalid/expired. token end:", refreshToken.slice(-8));
      return res.status(403).json({
        success: false,
        statusCode: 403,
        message: "Invalid or expired refresh token",
      });
    }

    if (!decoded.userId) {
      return res.status(403).json({
        success: false,
        statusCode: 403,
        message: "Invalid refresh token",
      });
    }

    // 2. Start transaction
    await client.query("BEGIN");

    // 3. Find the device's row by current token OR previous token, and lock it
    const tokenResult = await client.query(
      `
      SELECT id, user_id, token, prev_token, expires_at, rotated_at
      FROM refresh_tokens
      WHERE user_id = $1
        AND device_id = $2
        AND (token = $3 OR prev_token = $3)
      FOR UPDATE
      `,
      [decoded.userId, deviceId, refreshToken]
    );

    if (tokenResult.rows.length === 0) {
      await client.query("ROLLBACK");
      console.log("[REFRESH] 403: token not found. user:", decoded.userId, "device:", deviceId, "token end:", refreshToken.slice(-8));
      return res.status(403).json({
        success: false,
        statusCode: 403,
        message: "Invalid refresh token",
      });
    }

    const tokenRecord = tokenResult.rows[0];

    // 4. Check database expiry
    if (
      tokenRecord.expires_at &&
      new Date(tokenRecord.expires_at) <= new Date()
    ) {
      await client.query("ROLLBACK");
      console.log("[REFRESH] 403: expired in database. token end:", refreshToken.slice(-8));
      return res.status(403).json({
        success: false,
        statusCode: 403,
        message: "Refresh token expired",
      });
    }

    // 5. Get user (only the fields the app needs)
    const userResult = await client.query(
      `SELECT * FROM users WHERE user_id = $1 LIMIT 1`,
      [tokenRecord.user_id]
    );

    if (userResult.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        success: false,
        statusCode: 404,
        message: "User not found",
      });
    }

    const user = userResult.rows[0];

    const makeAccessToken = () =>
      jwt.sign(
        {
          userId: user.user_id,
          username: user.username,
          profilePicture: user.profile_image,
          gender: user.gender,
          languages: user.languages || [],
        },
        process.env.ACCESS_TOKEN_SECRET,
        { expiresIn: "15m" }
      );

    // 6. Grace window: the app sent the PREVIOUS token (its first reply was lost)
    if (tokenRecord.token !== refreshToken) {
      const rotatedAtMs = tokenRecord.rotated_at
        ? new Date(tokenRecord.rotated_at).getTime()
        : 0;

      if (!rotatedAtMs || Date.now() - rotatedAtMs > GRACE_WINDOW_MS) {
        await client.query("ROLLBACK");
        console.log("[REFRESH] 403: old token used after grace window. token end:", refreshToken.slice(-8));
        return res.status(403).json({
          success: false,
          statusCode: 403,
          message: "Refresh token already used",
        });
      }

      console.log("[REFRESH] Grace window hit. token end:", refreshToken.slice(-8));

      await client.query("COMMIT");

      return res.status(200).json({
        success: true,
        accessToken: makeAccessToken(),
        refreshToken: tokenRecord.token, // the current token, same one the app missed
        user,
      });
    }

    // 7. Normal case: create a new refresh token
    const newRefreshToken = jwt.sign(
      { userId: user.user_id, jti: crypto.randomUUID() },
      process.env.REFRESH_TOKEN_SECRET,
      { expiresIn: "30d" }
    );

    const refreshExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    // 8. Update the SAME row: current token becomes the previous one
    const updateResult = await client.query(
      `
      UPDATE refresh_tokens
      SET prev_token = token,
          token = $2,
          expires_at = $3,
          rotated_at = NOW(),
          last_used_at = NOW()
      WHERE id = $1
      `,
      [tokenRecord.id, newRefreshToken, refreshExpiresAt]
    );

    if (updateResult.rowCount !== 1) {
      throw new Error("Refresh token rotation failed: row was not updated");
    }

    // 9. Commit and respond
    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      accessToken: makeAccessToken(),
      refreshToken: newRefreshToken,
      user,
    });

  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("Rollback failed:", rollbackError);
    }

    console.error("Refresh token error:", err);

    return res.status(500).json({
      success: false,
      statusCode: 500,
      message: "Failed to refresh token",
    });
  } finally {
    client.release();
  }
});

// -------------------- LOGOUT --------------------
router.post("/logout", async (req, res) => {
  const client = await pool.connect();

  try {
    const { refreshToken, deviceId } = req.body;

    console.log("Logout request received:", {
      tokenEnd: refreshToken?.slice(-8),
      deviceId,
    });

    if (!refreshToken || !deviceId) {
      return res.status(400).json({
        success: false,
        message: "Refresh token and device ID are required",
      });
    }

    // Find which user this token belongs to (works even if it expired)
    let userId;
    try {
      const decoded = jwt.verify(
        refreshToken,
        process.env.REFRESH_TOKEN_SECRET,
        { ignoreExpiration: true }
      );
      userId = decoded.userId;
    } catch (err) {
      // Token is fake or tampered with: nothing to clean up
      return res.status(200).json({
        success: true,
        message: "Logged out successfully",
      });
    }

    if (!userId) {
      return res.status(200).json({
        success: true,
        message: "Logged out successfully",
      });
    }

    await client.query("BEGIN");

    // 1. Delete ALL refresh tokens for this user on this device
    //    (includes old "used" tokens still inside the grace window)
    await client.query(
      `
      DELETE FROM refresh_tokens
      WHERE user_id = $1
        AND device_id = $2
      `,
      [userId, deviceId]
    );

    // 2. Delete FCM device token for this device
    await client.query(
      `
      DELETE FROM devices
      WHERE user_id = $1
        AND device_id = $2
      `,
      [userId, deviceId]
    );

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      message: "Logged out successfully",
    });

  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("Rollback failed:", rollbackError);
    }

    console.error("Logout error:", err);

    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  } finally {
    client.release();
  }
});

module.exports = router;