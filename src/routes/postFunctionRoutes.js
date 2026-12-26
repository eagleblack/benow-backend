const express = require("express");
const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");
const notificationService = require("../services/notificationService");
const { sendPushToUser } = require("../services/pushNotificationService");

router.post(["/like", "/reaction"], authorization, async (req, res) => {
  const client = await pool.connect();

  try {
    const userId = req.user.userId;
    const { post_id, shouldLike, shouldReact, reaction_type, reaction } = req.body;

    // ----------------------------------
    // Validate request
    // ----------------------------------

    if (!post_id) {
      return res.status(400).json({
        success: false,
        message: "post_id is required",
      });
    }

    // Determine reaction intent (backward-compatible)
    let isReacting;
    if (shouldLike === false || shouldReact === false || reaction_type === null || reaction === null) {
      isReacting = false;
    } else if (shouldLike === true || shouldReact === true) {
      isReacting = true;
    } else if (reaction_type !== undefined || reaction !== undefined) {
      isReacting = Boolean(reaction_type || reaction);
    } else if (shouldLike !== undefined && typeof shouldLike !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "shouldLike must be a boolean",
      });
    } else {
      return res.status(400).json({
        success: false,
        message: "shouldLike (boolean) or reaction_type (string) is required",
      });
    }

    // Target reaction defaults to 'love'
    const rawReaction = reaction_type || reaction;
    const targetReaction =
      typeof rawReaction === "string" && rawReaction.trim()
        ? rawReaction.trim().toLowerCase()
        : "love";

    await client.query("BEGIN");

    // ----------------------------------
    // Verify post exists
    // ----------------------------------

    const postResult = await client.query(
      `
      SELECT post_id, user_id, total_likes
      FROM posts
      WHERE post_id = $1
      FOR UPDATE
      `,
      [post_id]
    );

    if (postResult.rowCount === 0) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Post not found",
      });
    }

    const post = postResult.rows[0];

    // ----------------------------------
    // Check current reaction state
    // ----------------------------------

    const likeResult = await client.query(
      `
      SELECT id, reaction_type
      FROM post_likes
      WHERE user_id = $1
        AND post_id = $2
      `,
      [userId, post_id]
    );

    const alreadyLiked = likeResult.rowCount > 0;
    const existingReaction = alreadyLiked ? (likeResult.rows[0].reaction_type || "love") : null;

    // ==================================
    // 1. UN-REACT / UNLIKE
    // ==================================

    if (!isReacting) {
      // Not liked -> idempotent no-op
      if (!alreadyLiked) {
        await client.query("COMMIT");

        return res.status(200).json({
          success: true,
          liked: false,
          is_liked: false,
          user_reaction: null,
          reaction_type: null,
          changed: false,
          total_likes: post.total_likes,
        });
      }

      // Remove like
      await client.query(
        `
        DELETE FROM post_likes
        WHERE user_id = $1
          AND post_id = $2
        `,
        [userId, post_id]
      );

      // Decrease total likes
      const updateResult = await client.query(
        `
        UPDATE posts
        SET total_likes = GREATEST(total_likes - 1, 0)
        WHERE post_id = $1
        RETURNING total_likes
        `,
        [post_id]
      );

      const totalLikes = updateResult.rows[0].total_likes;

      // Decrement/Delete Notification
      await notificationService.removeLikeNotification(client, {
        recipientId: post.user_id,
        actorId: userId,
        postId: post_id,
      });

      await client.query("COMMIT");

      return res.status(200).json({
        success: true,
        liked: false,
        is_liked: false,
        user_reaction: null,
        reaction_type: null,
        changed: true,
        total_likes: totalLikes,
      });
    }

    // ==================================
    // 2. REACT / LIKE
    // ==================================

    if (alreadyLiked) {
      // Same reaction -> idempotent no-op
      if (existingReaction === targetReaction) {
        await client.query("COMMIT");

        return res.status(200).json({
          success: true,
          liked: true,
          is_liked: true,
          user_reaction: targetReaction,
          reaction_type: targetReaction,
          changed: false,
          total_likes: post.total_likes,
        });
      }

      // Switch reaction (e.g., from 'like' to 'love') -> total_likes does NOT change
      await client.query(
        `
        UPDATE post_likes
        SET reaction_type = $1, created_at = NOW()
        WHERE user_id = $2
          AND post_id = $3
        `,
        [targetReaction, userId, post_id]
      );

      if (notificationService.updateLikeNotificationReaction) {
        await notificationService.updateLikeNotificationReaction(client, {
          recipientId: post.user_id,
          actorId: userId,
          postId: post_id,
          reactionType: targetReaction,
        });
      }

      await client.query("COMMIT");

      return res.status(200).json({
        success: true,
        liked: true,
        is_liked: true,
        user_reaction: targetReaction,
        reaction_type: targetReaction,
        changed: true,
        total_likes: post.total_likes,
      });
    }

    // ----------------------------------
    // Brand new reaction
    // ----------------------------------

    await client.query(
      `
      INSERT INTO post_likes (
        user_id,
        post_id,
        reaction_type
      )
      VALUES ($1, $2, $3)
      `,
      [userId, post_id, targetReaction]
    );

    // Increase total likes
    const updateResult = await client.query(
      `
      UPDATE posts
      SET total_likes = total_likes + 1
      WHERE post_id = $1
      RETURNING total_likes
      `,
      [post_id]
    );

    const totalLikes = updateResult.rows[0].total_likes;

    // Add/Update Notification
    const notificationId = await notificationService.addLikeNotification(client, {
      recipientId: post.user_id,
      actorId: userId,
      postId: post_id,
      reactionType: targetReaction,
    });

    await client.query("COMMIT");

    // Trigger Push & Socket Notification in background
    if (post.user_id !== userId) {
      (async () => {
        try {
          if (notificationId) {
            notificationService.emitNotificationSocket(notificationId);
          }

          const userRes = await pool.query(
            `SELECT username, name FROM users WHERE user_id = $1 LIMIT 1`,
            [userId]
          );
          const liker = userRes.rows[0] || {};
          const actorDisplayName = liker.username || liker.name || "Someone";
          const pushTitle = targetReaction === "love" ? "New Reaction" : "New Like";
          const pushBody =
            targetReaction === "love"
              ? `${actorDisplayName} loved your post`
              : `${actorDisplayName} reacted to your post`;

          sendPushToUser({
            recipientId: post.user_id,
            title: pushTitle,
            body: pushBody,
            type: "like",
            data: { type: "like", postId: post_id, senderId: userId, reactionType: targetReaction },
          });
        } catch (e) {
          console.error("Like push error:", e);
        }
      })();
    }

    return res.status(200).json({
      success: true,
      liked: true,
      is_liked: true,
      user_reaction: targetReaction,
      reaction_type: targetReaction,
      changed: true,
      total_likes: totalLikes,
    });
  } catch (error) {
    await client.query("ROLLBACK");

    console.error("Post like error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to update post like",
    });
  } finally {
    client.release();
  }
});
router.post("/report", authorization, async (req, res) => {
  const reporterId = req.user.userId;

  const {
    postId,
    reason,
    description,
  } = req.body;

  try {
    // ============================================================
    // 1. Validate input
    // ============================================================

    if (!postId) {
      return res.status(400).json({
        success: false,
        error: "Post ID is required",
      });
    }

    if (!reason || typeof reason !== "string") {
      return res.status(400).json({
        success: false,
        error: "Report reason is required",
      });
    }

    // Optional description validation
    if (
      description &&
      (typeof description !== "string" || description.length > 1000)
    ) {
      return res.status(400).json({
        success: false,
        error: "Description must be less than 1000 characters",
      });
    }


    // ============================================================
    // 2. Check if post exists
    // ============================================================

    const postResult = await pool.query(
      `
      SELECT
        post_id,
        user_id
      FROM posts
      WHERE post_id = $1
      LIMIT 1
      `,
      [postId]
    );

    if (postResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Post not found",
      });
    }

    const post = postResult.rows[0];


    // ============================================================
    // 3. Prevent reporting own post
    // ============================================================

    if (post.user_id === reporterId) {
      return res.status(400).json({
        success: false,
        error: "You cannot report your own post",
      });
    }


    // ============================================================
    // 4. Check if already reported
    // ============================================================

    const existingReport = await pool.query(
      `
      SELECT report_id
      FROM reports
      WHERE reporter_id = $1
        AND post_id = $2
      LIMIT 1
      `,
      [reporterId, postId]
    );

    if (existingReport.rows.length > 0) {
      return res.status(409).json({
        success: false,
        error: "You have already reported this post",
      });
    }


    // ============================================================
    // 5. Create report
    // ============================================================

    const reportResult = await pool.query(
      `
      INSERT INTO reports (
        reporter_id,
        post_id,
        reason,
        description,
        status
      )
      VALUES ($1, $2, $3, $4, 'pending')

      RETURNING
        report_id,
        post_id,
        reason,
        description,
        status,
        created_at
      `,
      [
        reporterId,
        postId,
        reason.trim(),
        description?.trim() || null,
      ]
    );


    // ============================================================
    // 6. Success
    // ============================================================

    return res.status(201).json({
      success: true,
      message: "Report submitted successfully",
      report: reportResult.rows[0],
    });

  } catch (error) {
    console.error("REPORT POST ERROR:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to submit report",
    });
  }
});
router.post("/view", authorization, async (req, res) => {
  const viewerId = req.user.userId;
  const { post_id } = req.body;

  if (!post_id) {
    return res.status(400).json({ success: false, message: "post_id is required" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1. Verify post exists
    const postRes = await client.query(
      `SELECT post_id, user_id, total_views FROM posts WHERE post_id = $1 FOR UPDATE`,
      [post_id]
    );

    if (postRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Post not found" });
    }

    const post = postRes.rows[0];

    // Optional: Don't count author viewing their own post
    if (post.user_id === viewerId) {
      await client.query("ROLLBACK");
      return res.status(200).json({
        success: true,
        is_author: true,
        already_viewed: true,
        total_views: post.total_views,
      });
    }

    // 2. Insert view (idempotent: does nothing if already viewed)
    const insertRes = await client.query(
      `INSERT INTO post_views (post_id, viewer_id, viewed_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (post_id, viewer_id) DO NOTHING
       RETURNING id`,
      [post_id, viewerId]
    );

    let totalViews = post.total_views;

    // 3. If newly inserted, increment counter on posts
    if (insertRes.rowCount > 0) {
      const updateRes = await client.query(
        `UPDATE posts SET total_views = total_views + 1 WHERE post_id = $1 RETURNING total_views`,
        [post_id]
      );
      totalViews = updateRes.rows[0].total_views;
    }

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      already_viewed: insertRes.rowCount === 0,
      total_views: totalViews,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Post view error:", error);
    return res.status(500).json({ success: false, message: "Failed to record post view" });
  } finally {
    client.release();
  }
});
router.post("/batch-views", authorization, async (req, res) => {
  const viewerId = req.user.userId;
  const { post_ids } = req.body;

  if (!Array.isArray(post_ids) || post_ids.length === 0) {
    return res.status(400).json({ success: false, message: "post_ids array is required" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Insert only new views (excluding author's own posts)
    const inserted = await client.query(
      `INSERT INTO post_views (post_id, viewer_id, viewed_at)
       SELECT p.post_id, $1, NOW()
       FROM posts p
       WHERE p.post_id = ANY($2::uuid[])
         AND p.user_id != $1
       ON CONFLICT (post_id, viewer_id) DO NOTHING
       RETURNING post_id`,
      [viewerId, post_ids]
    );

    // Update view counters for only the newly inserted posts
    if (inserted.rowCount > 0) {
      const newPostIds = inserted.rows.map(r => r.post_id);
      await client.query(
        `UPDATE posts
         SET total_views = total_views + 1
         WHERE post_id = ANY($1::uuid[])`,
        [newPostIds]
      );
    }

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      views_recorded: inserted.rowCount,
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Batch view error:", error);
    return res.status(500).json({ success: false, message: "Failed to record batch views" });
  } finally {
    client.release();
  }
});
module.exports = router;