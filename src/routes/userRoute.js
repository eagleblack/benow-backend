const express = require("express");
const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");
const notificationService = require("../services/notificationService");
const { sendPushToUser } = require("../services/pushNotificationService");
const redis = require("../config/redis");

/**
 * ============================================================
 * GET USER PROFILE (ALL USER DATA)
 * GET /profile or GET /profile/:userId
 * Full path: /users/profile or /users/profile/:userId
 * ============================================================
 */
router.get(["/profile", "/profile/:userId"], authorization, async (req, res) => {
  try {
    const userId = req.params.userId || req.query.userId || req.user?.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
      });
    }

    const result = await pool.query(
      `
      SELECT *
      FROM users
      WHERE user_id = $1
      LIMIT 1
      `,
      [userId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        success: false,
        error: "User not found",
      });
    }

    return res.status(200).json({
      success: true,
      user: result.rows[0],
    });
  } catch (error) {
    console.error("Get user profile error:", error);

    if (error.code === "22P02") {
      return res.status(400).json({
        success: false,
        error: "Invalid user ID",
      });
    }

    return res.status(500).json({
      success: false,
      error: "Failed to fetch user profile",
    });
  }
});

/**
 * ============================================================
 * CREATE / SET USERNAME
 * POST /username
 * ============================================================
 */
router.post("/username", authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;
    const username = req.body?.username?.trim();

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
      });
    }

    if (!username) {
      return res.status(400).json({
        success: false,
        error: "Username is required",
      });
    }

    if (username.length < 5) {
      return res.status(400).json({
        success: false,
        error: "Username must be at least 5 characters",
      });
    }

    if (!/^[a-zA-Z0-9._]+$/.test(username)) {
      return res.status(400).json({
        success: false,
        error:
          "Username can only contain letters, numbers, dots and underscores",
      });
    }

    const existingUser = await pool.query(
      `
      SELECT user_id, username
      FROM users
      WHERE LOWER(username) = LOWER($1)
      LIMIT 1
      `,
      [username]
    );

    if (existingUser.rowCount > 0) {
      const existingUserId = existingUser.rows[0].user_id;

      if (String(existingUserId) === String(userId)) {
        return res.status(200).json({
          success: true,
          created: false,
          message: "Username is already set",
          user: existingUser.rows[0],
        });
      }

      return res.status(409).json({
        success: false,
        error: "Username is already taken",
        available: false,
      });
    }

    const result = await pool.query(
      `
      UPDATE users
      SET username = $1
      WHERE user_id = $2
      RETURNING user_id, username
      `,
      [username, userId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        success: false,
        error: "User not found",
      });
    }

    return res.status(201).json({
      success: true,
      created: true,
      message: "Username created successfully",
      available: true,
      user: result.rows[0],
    });
  } catch (error) {
    console.error("Create username error:", error);

    if (error.code === "23505") {
      return res.status(409).json({
        success: false,
        error: "Username is already taken",
        available: false,
      });
    }

    return res.status(500).json({
      success: false,
      error: "Failed to create username",
    });
  }
});


/**
 * ============================================================
 * SAVE LANGUAGES
 * POST /languages
 * ============================================================
 *
 * Body:
 * {
 *   "languages": ["English", "Hindi", "Punjabi"]
 * }
 *
 * Selecting languages means:
 * hasSkippedLanguages = false
 */
router.post("/languages", authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;
    const languages = req.body?.languages;

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
      });
    }

    // Must be an array
    if (!Array.isArray(languages)) {
      return res.status(400).json({
        success: false,
        error: "Languages must be an array",
      });
    }

    // Remove empty values and trim strings
    const cleanedLanguages = languages
      .filter((language) => typeof language === "string")
      .map((language) => language.trim())
      .filter(Boolean);

    // Optional: prevent duplicate languages
    const uniqueLanguages = [...new Set(cleanedLanguages)];

    const result = await pool.query(
      `
      UPDATE users
      SET
        languages = $1::text[],
        "has_skiped_languages" = true
      WHERE user_id = $2
      RETURNING
        user_id,
        languages,
        "has_skiped_languages"
      `,
      [uniqueLanguages, userId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        success: false,
        error: "User not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Languages saved successfully",
      user: result.rows[0],
    });
  } catch (error) {
    console.error("Save languages error:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to save languages",
    });
  }
});


/**
 * ============================================================
 * SKIP LANGUAGES
 * POST /languages/skip
 * ============================================================
 *
 * No body required.
 *
 * Sets:
 * languages = []
 * hasSkippedLanguages = true
 */
router.post("/languages/skip", authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
      });
    }

    const result = await pool.query(
      `
      UPDATE users
      SET
        languages = ARRAY[]::text[],
        "has_skiped_languages" = true
      WHERE user_id = $1
      RETURNING
        user_id,
        languages,
        "has_skiped_languages"
      `,
      [userId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        success: false,
        error: "User not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Language selection skipped",
      user: result.rows[0],
    });
  } catch (error) {
    console.error("Skip languages error:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to skip languages",
    });
  }
});
router.post("/devices", authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;
     console.log("Updated came")
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const { deviceId, pushToken, platform, appVersion } = req.body;

    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: "deviceId is required",
      });
    }

    if (!pushToken) {
      return res.status(400).json({
        success: false,
        message: "pushToken is required",
      });
    }

    if (!["android", "ios"].includes(platform)) {
      return res.status(400).json({
        success: false,
        message: "Invalid platform",
      });
    }

    // 1. Reassign token: Delete any existing row carrying this push_token 
    // for other users or different device IDs to prevent constraint errors.
    await pool.query(
      `DELETE FROM devices WHERE push_token = $1 AND (user_id != $2 OR device_id != $3)`,
      [pushToken, userId, deviceId]
    );

    // 2. Perform the upsert cleanly
    const result = await pool.query(
      `
      INSERT INTO devices (
        user_id,
        device_id,
        push_token,
        platform,
        app_version,
        last_seen_at
      )
      VALUES ($1, $2, $3, $4, $5, NOW())

      ON CONFLICT (user_id, device_id)
      DO UPDATE SET
        push_token = EXCLUDED.push_token,
        platform = EXCLUDED.platform,
        app_version = EXCLUDED.app_version,
        last_seen_at = NOW()

      RETURNING
        id,
        user_id,
        device_id,
        push_token,
        platform,
        app_version,
        last_seen_at
      `,
      [
        userId,
        deviceId,
        pushToken,
        platform,
        appVersion || null,
      ]
    );
   
    return res.status(200).json({
      success: true,
      message: "Device registered successfully",
      device: result.rows[0],
    });
  } catch (error) {
    console.error("Device registration error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to register device",
    });
  }
});
router.post("/follow", authorization, async (req, res) => {
  const { following_id, shouldFollow } = req.body;
  const follower_id = req.user.userId;

  // 1. Validate inputs BEFORE acquiring a DB connection
  if (!following_id) {
    return res.status(400).json({
      success: false,
      message: "following_id is required",
    });
  }

  if (typeof shouldFollow !== "boolean") {
    return res.status(400).json({
      success: false,
      message: "shouldFollow must be true or false",
    });
  }

  if (following_id === follower_id) {
    return res.status(400).json({
      success: false,
      message: "You cannot follow yourself",
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    if (shouldFollow) {
      // Atomic insert: returns inserted row if new, nothing if already existing
      const insertResult = await client.query(
        `
        INSERT INTO followers (follower_id, following_id)
        VALUES ($1, $2)
        ON CONFLICT (follower_id, following_id) DO NOTHING
        RETURNING id
        `,
        [follower_id, following_id]
      );

      const isNewFollow = insertResult.rowCount > 0;

      if (!isNewFollow) {
        await client.query("COMMIT");
        return res.status(200).json({
          success: true,
          following: true,
          changed: false,
          message: "Already following",
        });
      }

      // Update counters only if a new row was added
      await client.query(
        `UPDATE users SET total_followers = total_followers + 1 WHERE user_id = $1`,
        [following_id]
      );
      await client.query(
        `UPDATE users SET total_following = total_following + 1 WHERE user_id = $1`,
        [follower_id]
      );

      // Add Follow Notification
      const notificationId = await notificationService.addFollowNotification(client, {
        recipientId: following_id,
        actorId: follower_id,
      });

      await client.query("COMMIT");

      // Trigger Push & Socket Notification in background
      (async () => {
        try {
          if (notificationId) {
            notificationService.emitNotificationSocket(notificationId);
          }

          const userRes = await pool.query(
            `SELECT username, name FROM users WHERE user_id = $1 LIMIT 1`,
            [follower_id]
          );
          const follower = userRes.rows[0] || {};
          sendPushToUser({
            recipientId: following_id,
            title: "New Follower",
            body: `${follower.username || follower.name || "Someone"} started following you`,
            type: "follow",
            data: { type: "follow", senderId: follower_id },
          });
        } catch (e) {
          console.error("Follow push error:", e);
        }
      })();

      return res.status(200).json({
        success: true,
        following: true,
        changed: true,
        message: "Followed successfully",
      });
    } else {
      // Atomic delete
      const deleteResult = await client.query(
        `
        DELETE FROM followers
        WHERE follower_id = $1 AND following_id = $2
        RETURNING id
        `,
        [follower_id, following_id]
      );

      const wasFollowing = deleteResult.rowCount > 0;

      if (!wasFollowing) {
        await client.query("COMMIT");
        return res.status(200).json({
          success: true,
          following: false,
          changed: false,
          message: "Not following",
        });
      }

      // Update counters only if a row was deleted
      await client.query(
        `UPDATE users SET total_followers = GREATEST(total_followers - 1, 0) WHERE user_id = $1`,
        [following_id]
      );
      await client.query(
        `UPDATE users SET total_following = GREATEST(total_following - 1, 0) WHERE user_id = $1`,
        [follower_id]
      );

      // Remove Follow Notification (Hard Delete)
      await notificationService.removeFollowNotification(client, {
        recipientId: following_id,
        actorId: follower_id,
      });

      await client.query("COMMIT");
      return res.status(200).json({
        success: true,
        following: false,
        changed: true,
        message: "Unfollowed successfully",
      });
    }
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Follow route error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update follow status",
    });
  } finally {
    client.release();
  }
});

router.post("/block", authorization, async (req, res) => {
  const { blocked_id, shouldBlock, reason } = req.body;
  const blocker_id = req.user.userId;

  // 1. Input Validation
  if (!blocked_id) {
    return res.status(400).json({
      success: false,
      message: "blocked_id is required",
    });
  }

  if (typeof shouldBlock !== "boolean") {
    return res.status(400).json({
      success: false,
      message: "shouldBlock must be true or false",
    });
  }

  if (blocked_id === blocker_id) {
    return res.status(400).json({
      success: false,
      message: "You cannot block yourself",
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    if (shouldBlock) {
      // 2. Insert Block
      const insertResult = await client.query(
        `
        INSERT INTO blocks (blocker_id, blocked_id, reason)
        VALUES ($1, $2, $3)
        ON CONFLICT (blocker_id, blocked_id) DO NOTHING
        RETURNING block_id
        `,
        [blocker_id, blocked_id, reason?.trim() || null]
      );

      if (insertResult.rowCount === 0) {
        await client.query("COMMIT");
        return res.status(200).json({
          success: true,
          blocked: true,
          changed: false,
          message: "User is already blocked",
        });
      }

      // 3 & 4. Remove follows and update user counts in a single CTE query
      await client.query(
        `
        WITH deleted_follows AS (
          DELETE FROM followers
          WHERE (follower_id = $1 AND following_id = $2)
             OR (follower_id = $2 AND following_id = $1)
          RETURNING follower_id, following_id
        ),
        dec_following AS (
          UPDATE users
          SET total_following = GREATEST(total_following - 1, 0)
          WHERE user_id IN (SELECT follower_id FROM deleted_follows)
        )
        UPDATE users
        SET total_followers = GREATEST(total_followers - 1, 0)
        WHERE user_id IN (SELECT following_id FROM deleted_follows);
        `,
        [blocker_id, blocked_id]
      );

      // Delete follow notifications between both users in both directions
      await client.query(
        `
        DELETE FROM notifications
        WHERE type = 'FOLLOW'
          AND (
            (recipient_id = $1 AND actor_id = $2)
            OR (recipient_id = $2 AND actor_id = $1)
          )
        `,
        [blocker_id, blocked_id]
      );

      await client.query("COMMIT");

      return res.status(200).json({
        success: true,
        blocked: true,
        changed: true,
        message: "User blocked successfully",
      });
    }

    // 5. Unblock User
    const deleteResult = await client.query(
      `
      DELETE FROM blocks
      WHERE blocker_id = $1 AND blocked_id = $2
      RETURNING block_id
      `,
      [blocker_id, blocked_id]
    );

    await client.query("COMMIT");

    const wasBlocked = deleteResult.rowCount > 0;

    return res.status(200).json({
      success: true,
      blocked: false,
      changed: wasBlocked,
      message: wasBlocked ? "User unblocked successfully" : "User is not blocked",
    });

  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Block route error:", error);

    // Foreign key violation catch (e.g. invalid blocked_id)
    if (error.code === "23503") {
      return res.status(404).json({
        success: false,
        message: "User to block does not exist",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to update block status",
    });
  } finally {
    client.release();
  }
});

router.delete("/block/:userId", authorization, async (req, res) => {
  const blockerId = req.user.userId;
  const blockedId = req.params.userId;

  try {
    if (!blockedId) {
      return res.status(400).json({
        success: false,
        message: "User ID is required",
      });
    }

    if (blockedId === blockerId) {
      return res.status(400).json({
        success: false,
        message: "Invalid unblock request",
      });
    }

    const result = await pool.query(
      `
      DELETE FROM blocks
      WHERE blocker_id = $1
        AND blocked_id = $2
      RETURNING block_id
      `,
      [blockerId, blockedId]
    );

    const changed = result.rowCount > 0;

    return res.status(200).json({
      success: true,
      blocked: false,
      changed,
      message: changed
        ? "User unblocked successfully"
        : "User is not blocked",
    });
  } catch (error) {
    console.error("Unblock route error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to unblock user",
    });
  }
});

router.get("/notifications", authorization, async (req, res) => {
  const userId = req.user.userId;

  try {
    // ============================================================
    // 1. Pagination
    // ============================================================

    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      50
    );

    const cursor = req.query.cursor || null;

    let cursorCreatedAt = null;
    let cursorId = null;

    if (cursor) {
      try {
        const decoded = Buffer.from(cursor, "base64").toString("utf8");
        const parsed = JSON.parse(decoded);

        cursorCreatedAt = parsed.createdAt;
        cursorId = parsed.id;

        if (!cursorCreatedAt || !cursorId) {
          throw new Error("Invalid cursor");
        }
      } catch {
        return res.status(400).json({
          success: false,
          message: "Invalid cursor",
        });
      }
    }

    // ============================================================
    // 2. Fetch notifications
    // ============================================================

    const result = await pool.query(
      `
      SELECT
        n.id,
        n.type,
        n.post_id,
        n.metadata,
        n.is_read,
        n.created_at,

        CASE
          WHEN n.actor_id IS NOT NULL THEN
            json_build_object(
              'user_id', u.user_id,
              'username', u.username,
              'name', u.name,
              'profile_image', u.profile_image,
              'is_verified', u.is_verified
            )
          ELSE NULL
        END AS actor,

        CASE
          WHEN n.post_id IS NOT NULL THEN
            json_build_object(
              'post_id', p.post_id,
              'caption', p.caption,
              'media_url', p.media_url
            )
          ELSE NULL
        END AS post

      FROM notifications n

      LEFT JOIN users u
        ON u.user_id = n.actor_id

      LEFT JOIN posts p
        ON p.post_id = n.post_id

      WHERE
        n.recipient_id = $1
        AND n.is_deleted = false

        AND (
          $2::timestamptz IS NULL
          OR (n.created_at, n.id) < ($2::timestamptz, $3::uuid)
        )

      ORDER BY
        n.created_at DESC,
        n.id DESC

      LIMIT $4
      `,
      [
        userId,
        cursorCreatedAt,
        cursorId,
        limit + 1,
      ]
    );

    // ============================================================
    // 3. Pagination
    // ============================================================

    const hasMore = result.rows.length > limit;

    const notifications = hasMore
      ? result.rows.slice(0, limit)
      : result.rows;

    let nextCursor = null;

    if (hasMore && notifications.length > 0) {
      const lastNotification =
        notifications[notifications.length - 1];

      nextCursor = Buffer.from(
        JSON.stringify({
          createdAt: lastNotification.created_at,
          id: lastNotification.id,
        })
      ).toString("base64");
    }

    // ============================================================
    // 4. Format Display Message for Client
    // ============================================================

    const formattedNotifications = notifications.map((n) => {
      const actorName = n.actor?.username || n.actor?.name || "Someone";
      const totalCount = parseInt(n.metadata?.total_count || "1", 10);
      const othersCount = totalCount - 1;

      let message = "";
      if (n.type === "LIKE") {
        const reaction = n.metadata?.reaction_type || "love";
        const actionText = reaction === "love" ? "loved" : reaction === "like" ? "liked" : `reacted to`;
        message =
          othersCount === 0
            ? `${actorName} ${actionText} your post.`
            : othersCount === 1
            ? `${actorName} and 1 other reacted to your post.`
            : `${actorName} and ${othersCount} others reacted to your post.`;
      } else if (n.type === "COMMENT") {
        message =
          othersCount === 0
            ? `${actorName} commented on your post.`
            : othersCount === 1
            ? `${actorName} and 1 other commented on your post.`
            : `${actorName} and ${othersCount} others commented on your post.`;
      } else if (n.type === "FOLLOW") {
        message = `${actorName} started following you.`;
      } else {
        message = `${actorName} performed an action.`;
      }

      return {
        ...n,
        message,
      };
    });

    return res.json({
      success: true,
      notifications: formattedNotifications,

      pagination: {
        nextCursor,
        hasMore,
      },
    });

  } catch (error) {
    console.error("Get notifications error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch notifications",
    });
  }
});
router.post("/gender", authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;
    const gender = req.body?.gender;

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
      });
    }

    // Must be a string
    if (typeof gender !== "string") {
      return res.status(400).json({
        success: false,
        error: "Gender must be a string",
      });
    }

    // Clean value
    const cleanedGender = gender.trim();

    if (!cleanedGender) {
      return res.status(400).json({
        success: false,
        error: "Gender is required",
      });
    }

    const result = await pool.query(
      `
      UPDATE users
      SET gender = $1
      WHERE user_id = $2
      RETURNING
        user_id,
        gender
      `,
      [cleanedGender, userId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        success: false,
        error: "User not found",
      });
    }

    try {
      await redis.hset(
        `online:profile:${userId}`,
        "gender",
        cleanedGender.toUpperCase()
      );
    } catch (redisErr) {
      console.error("Failed to update gender in Redis profile:", redisErr);
    }

    return res.status(200).json({
      success: true,
      message: "Gender saved successfully",
      user: result.rows[0],
    });
  } catch (error) {
    console.error("Save gender error:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to save gender",
    });
  }
});

// ============================================================
// Followers List (Paginated)
// GET /users/:userId/followers
// Supports ?limit=20&cursor=<base64> OR ?limit=20&page=1
// ============================================================
router.get("/:userId/followers", authorization, async (req, res) => {
  const viewerId = req.user.userId;
  const targetUserId = req.params.userId;

  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const cursor = req.query.cursor || null;
    const page = parseInt(req.query.page, 10);

    let cursorCreatedAt = null;
    let cursorId = null;

    if (cursor) {
      try {
        const decoded = Buffer.from(cursor, "base64").toString("utf8");
        const parsed = JSON.parse(decoded);
        cursorCreatedAt = parsed.createdAt;
        cursorId = parsed.id;
        if (!cursorCreatedAt || !cursorId) {
          throw new Error("Invalid cursor");
        }
      } catch {
        return res.status(400).json({ success: false, message: "Invalid cursor" });
      }
    }

    let result;
    let hasMore = false;
    let nextCursor = null;

    if (cursorCreatedAt && cursorId) {
      // Cursor-based pagination
      result = await pool.query(
        `
        SELECT
          f.id AS relationship_id,
          f.created_at AS followed_at,
          u.user_id,
          u.username,
          u.name,
          u.profile_image,
          u.bio,
          u.is_verified,
          u.total_followers,
          u.total_following,
          (u.user_id = $1) AS is_self,
          EXISTS (
            SELECT 1 FROM followers f2
            WHERE f2.follower_id = $1 AND f2.following_id = u.user_id
          ) AS is_following,
          EXISTS (
            SELECT 1 FROM blocks b
            WHERE b.blocker_id = $1 AND b.blocked_id = u.user_id
          ) AS is_blocked
        FROM followers f
        JOIN users u ON u.user_id = f.follower_id
        WHERE f.following_id = $2
          AND (f.created_at, f.id) < ($3::timestamptz, $4::bigint)
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT $5
        `,
        [viewerId, targetUserId, cursorCreatedAt, cursorId, limit + 1]
      );
    } else if (!isNaN(page) && page > 0) {
      // Offset / page-based pagination
      const offset = (page - 1) * limit;
      result = await pool.query(
        `
        SELECT
          f.id AS relationship_id,
          f.created_at AS followed_at,
          u.user_id,
          u.username,
          u.name,
          u.profile_image,
          u.bio,
          u.is_verified,
          u.total_followers,
          u.total_following,
          (u.user_id = $1) AS is_self,
          EXISTS (
            SELECT 1 FROM followers f2
            WHERE f2.follower_id = $1 AND f2.following_id = u.user_id
          ) AS is_following,
          EXISTS (
            SELECT 1 FROM blocks b
            WHERE b.blocker_id = $1 AND b.blocked_id = u.user_id
          ) AS is_blocked
        FROM followers f
        JOIN users u ON u.user_id = f.follower_id
        WHERE f.following_id = $2
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT $3 OFFSET $4
        `,
        [viewerId, targetUserId, limit + 1, offset]
      );
    } else {
      // First page initial query
      result = await pool.query(
        `
        SELECT
          f.id AS relationship_id,
          f.created_at AS followed_at,
          u.user_id,
          u.username,
          u.name,
          u.profile_image,
          u.bio,
          u.is_verified,
          u.total_followers,
          u.total_following,
          (u.user_id = $1) AS is_self,
          EXISTS (
            SELECT 1 FROM followers f2
            WHERE f2.follower_id = $1 AND f2.following_id = u.user_id
          ) AS is_following,
          EXISTS (
            SELECT 1 FROM blocks b
            WHERE b.blocker_id = $1 AND b.blocked_id = u.user_id
          ) AS is_blocked
        FROM followers f
        JOIN users u ON u.user_id = f.follower_id
        WHERE f.following_id = $2
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT $3
        `,
        [viewerId, targetUserId, limit + 1]
      );
    }

    hasMore = result.rows.length > limit;
    const users = hasMore ? result.rows.slice(0, limit) : result.rows;

    if (hasMore && users.length > 0) {
      const lastItem = users[users.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({
          createdAt: lastItem.followed_at,
          id: lastItem.relationship_id,
        })
      ).toString("base64");
    }

    return res.status(200).json({
      success: true,
      users,
      pagination: {
        limit,
        hasMore,
        nextCursor,
        page: !isNaN(page) && page > 0 ? page : undefined,
      },
    });
  } catch (error) {
    console.error("Get followers error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch followers" });
  }
});

// ============================================================
// Following List (Paginated)
// GET /users/:userId/following
// Supports ?limit=20&cursor=<base64> OR ?limit=20&page=1
// ============================================================
router.get("/:userId/following", authorization, async (req, res) => {
  const viewerId = req.user.userId;
  const targetUserId = req.params.userId;

  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const cursor = req.query.cursor || null;
    const page = parseInt(req.query.page, 10);

    let cursorCreatedAt = null;
    let cursorId = null;

    if (cursor) {
      try {
        const decoded = Buffer.from(cursor, "base64").toString("utf8");
        const parsed = JSON.parse(decoded);
        cursorCreatedAt = parsed.createdAt;
        cursorId = parsed.id;
        if (!cursorCreatedAt || !cursorId) {
          throw new Error("Invalid cursor");
        }
      } catch {
        return res.status(400).json({ success: false, message: "Invalid cursor" });
      }
    }

    let result;
    let hasMore = false;
    let nextCursor = null;

    if (cursorCreatedAt && cursorId) {
      // Cursor-based pagination
      result = await pool.query(
        `
        SELECT
          f.id AS relationship_id,
          f.created_at AS followed_at,
          u.user_id,
          u.username,
          u.name,
          u.profile_image,
          u.bio,
          u.is_verified,
          u.total_followers,
          u.total_following,
          (u.user_id = $1) AS is_self,
          EXISTS (
            SELECT 1 FROM followers f2
            WHERE f2.follower_id = $1 AND f2.following_id = u.user_id
          ) AS is_following,
          EXISTS (
            SELECT 1 FROM blocks b
            WHERE b.blocker_id = $1 AND b.blocked_id = u.user_id
          ) AS is_blocked
        FROM followers f
        JOIN users u ON u.user_id = f.following_id
        WHERE f.follower_id = $2
          AND (f.created_at, f.id) < ($3::timestamptz, $4::bigint)
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT $5
        `,
        [viewerId, targetUserId, cursorCreatedAt, cursorId, limit + 1]
      );
    } else if (!isNaN(page) && page > 0) {
      // Offset / page-based pagination
      const offset = (page - 1) * limit;
      result = await pool.query(
        `
        SELECT
          f.id AS relationship_id,
          f.created_at AS followed_at,
          u.user_id,
          u.username,
          u.name,
          u.profile_image,
          u.bio,
          u.is_verified,
          u.total_followers,
          u.total_following,
          (u.user_id = $1) AS is_self,
          EXISTS (
            SELECT 1 FROM followers f2
            WHERE f2.follower_id = $1 AND f2.following_id = u.user_id
          ) AS is_following,
          EXISTS (
            SELECT 1 FROM blocks b
            WHERE b.blocker_id = $1 AND b.blocked_id = u.user_id
          ) AS is_blocked
        FROM followers f
        JOIN users u ON u.user_id = f.following_id
        WHERE f.follower_id = $2
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT $3 OFFSET $4
        `,
        [viewerId, targetUserId, limit + 1, offset]
      );
    } else {
      // First page initial query
      result = await pool.query(
        `
        SELECT
          f.id AS relationship_id,
          f.created_at AS followed_at,
          u.user_id,
          u.username,
          u.name,
          u.profile_image,
          u.bio,
          u.is_verified,
          u.total_followers,
          u.total_following,
          (u.user_id = $1) AS is_self,
          EXISTS (
            SELECT 1 FROM followers f2
            WHERE f2.follower_id = $1 AND f2.following_id = u.user_id
          ) AS is_following,
          EXISTS (
            SELECT 1 FROM blocks b
            WHERE b.blocker_id = $1 AND b.blocked_id = u.user_id
          ) AS is_blocked
        FROM followers f
        JOIN users u ON u.user_id = f.following_id
        WHERE f.follower_id = $2
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT $3
        `,
        [viewerId, targetUserId, limit + 1]
      );
    }

    hasMore = result.rows.length > limit;
    const users = hasMore ? result.rows.slice(0, limit) : result.rows;

    if (hasMore && users.length > 0) {
      const lastItem = users[users.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({
          createdAt: lastItem.followed_at,
          id: lastItem.relationship_id,
        })
      ).toString("base64");
    }

    return res.status(200).json({
      success: true,
      users,
      pagination: {
        limit,
        hasMore,
        nextCursor,
        page: !isNaN(page) && page > 0 ? page : undefined,
      },
    });
  } catch (error) {
    console.error("Get following error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch following" });
  }
});

// ============================================================
// Blocked Users List (Paginated)
// GET /users/blocked OR GET /users/:userId/blocked
// Only the user themselves can view their blocked list
// ============================================================
router.get(["/blocked", "/:userId/blocked"], authorization, async (req, res) => {
  const viewerId = req.user.userId;
  const targetUserId = req.params.userId || viewerId;

  // Privacy protection: users cannot view other people's blocked lists
  if (targetUserId !== viewerId) {
    return res.status(403).json({
      success: false,
      message: "You can only view your own blocked users list",
    });
  }

  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const cursor = req.query.cursor || null;
    const page = parseInt(req.query.page, 10);

    let cursorCreatedAt = null;
    let cursorId = null;

    if (cursor) {
      try {
        const decoded = Buffer.from(cursor, "base64").toString("utf8");
        const parsed = JSON.parse(decoded);
        cursorCreatedAt = parsed.createdAt;
        cursorId = parsed.id;
        if (!cursorCreatedAt || !cursorId) {
          throw new Error("Invalid cursor");
        }
      } catch {
        return res.status(400).json({ success: false, message: "Invalid cursor" });
      }
    }

    let result;
    let hasMore = false;
    let nextCursor = null;

    if (cursorCreatedAt && cursorId) {
      result = await pool.query(
        `
        SELECT
          b.block_id,
          b.created_at AS blocked_at,
          b.reason,
          u.user_id,
          u.username,
          u.name,
          u.profile_image,
          u.bio,
          u.is_verified,
          true AS is_blocked
        FROM blocks b
        JOIN users u ON u.user_id = b.blocked_id
        WHERE b.blocker_id = $1
          AND (b.created_at, b.block_id) < ($2::timestamptz, $3::bigint)
        ORDER BY b.created_at DESC, b.block_id DESC
        LIMIT $4
        `,
        [viewerId, cursorCreatedAt, cursorId, limit + 1]
      );
    } else if (!isNaN(page) && page > 0) {
      const offset = (page - 1) * limit;
      result = await pool.query(
        `
        SELECT
          b.block_id,
          b.created_at AS blocked_at,
          b.reason,
          u.user_id,
          u.username,
          u.name,
          u.profile_image,
          u.bio,
          u.is_verified,
          true AS is_blocked
        FROM blocks b
        JOIN users u ON u.user_id = b.blocked_id
        WHERE b.blocker_id = $1
        ORDER BY b.created_at DESC, b.block_id DESC
        LIMIT $2 OFFSET $3
        `,
        [viewerId, limit + 1, offset]
      );
    } else {
      result = await pool.query(
        `
        SELECT
          b.block_id,
          b.created_at AS blocked_at,
          b.reason,
          u.user_id,
          u.username,
          u.name,
          u.profile_image,
          u.bio,
          u.is_verified,
          true AS is_blocked
        FROM blocks b
        JOIN users u ON u.user_id = b.blocked_id
        WHERE b.blocker_id = $1
        ORDER BY b.created_at DESC, b.block_id DESC
        LIMIT $2
        `,
        [viewerId, limit + 1]
      );
    }

    hasMore = result.rows.length > limit;
    const users = hasMore ? result.rows.slice(0, limit) : result.rows;

    if (hasMore && users.length > 0) {
      const lastItem = users[users.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({
          createdAt: lastItem.blocked_at,
          id: lastItem.block_id,
        })
      ).toString("base64");
    }

    return res.status(200).json({
      success: true,
      users,
      pagination: {
        limit,
        hasMore,
        nextCursor,
        page: !isNaN(page) && page > 0 ? page : undefined,
      },
    });
  } catch (error) {
    console.error("Get blocked users error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch blocked users" });
  }
});

module.exports = router;
