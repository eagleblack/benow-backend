const express = require("express");
const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");
const notificationService = require("../services/notificationService");
const { sendPushToUser } = require("../services/pushNotificationService");


// ======================================================
// POST /comments
// Create a comment and increment posts.total_comments
// ======================================================
router.post("/", authorization, async (req, res) => {
  const client = await pool.connect();

  try {
    const userId = req.user?.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const { postId, content } = req.body;

    if (!postId) {
      return res.status(400).json({
        success: false,
        message: "postId is required",
      });
    }

    if (typeof content !== "string" || !content.trim()) {
      return res.status(400).json({
        success: false,
        message: "Comment content is required",
      });
    }

    const trimmedContent = content.trim();

    if (trimmedContent.length > 1000) {
      return res.status(400).json({
        success: false,
        message: "Comment cannot exceed 1000 characters",
      });
    }

    await client.query("BEGIN");

    // --------------------------------------------------
    // Verify post exists
    // --------------------------------------------------
    const postResult = await client.query(
      `
      SELECT post_id, user_id
      FROM posts
      WHERE post_id = $1
      FOR UPDATE
      `,
      [postId]
    );

    if (postResult.rowCount === 0) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Post not found",
      });
    }

    const postOwnerId = postResult.rows[0].user_id;

    // --------------------------------------------------
    // Create comment
    // --------------------------------------------------
    const commentResult = await client.query(
      `
      INSERT INTO post_comments (
        post_id,
        user_id,
        content
      )
      VALUES ($1, $2, $3)
      RETURNING
        id,
        post_id,
        user_id,
        content,
        created_at,
        updated_at
      `,
      [postId, userId, trimmedContent]
    );

    const comment = commentResult.rows[0];

    // --------------------------------------------------
    // Increment post comment count
    // --------------------------------------------------
    await client.query(
      `
      UPDATE posts
      SET total_comments = total_comments + 1
      WHERE post_id = $1
      `,
      [postId]
    );

    // Add/Update Notification
    const notificationId = await notificationService.addCommentNotification(client, {
      recipientId: postOwnerId,
      actorId: userId,
      postId: postId,
      commentText: trimmedContent,
    });

    await client.query("COMMIT");

    // Trigger Push & Socket Notification in background
    if (postOwnerId !== userId) {
      (async () => {
        try {
          if (notificationId) {
            notificationService.emitNotificationSocket(notificationId);
          }

          const userRes = await pool.query(
            `SELECT username, name FROM users WHERE user_id = $1 LIMIT 1`,
            [userId]
          );
          const commenter = userRes.rows[0] || {};
          sendPushToUser({
            recipientId: postOwnerId,
            title: "New Comment",
            body: `${commenter.username || commenter.name || "Someone"} commented: ${trimmedContent.substring(0, 50)}`,
            type: "comment",
            data: { type: "comment", postId: postId, senderId: userId },
          });
        } catch (e) {
          console.error("Comment push error:", e);
        }
      })();
    }

    return res.status(201).json({
      success: true,
      message: "Comment added successfully",
      comment,
    });
  } catch (error) {
    await client.query("ROLLBACK");

    console.error("Create comment error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to add comment",
    });
  } finally {
    client.release();
  }
});


// ======================================================
// GET /posts/:postId/comments
//
// Cursor pagination
// Maximum 50 comments per request.
//
// GET /posts/:postId/comments
// GET /posts/:postId/comments?limit=50
// GET /posts/:postId/comments?limit=50&cursor=...
// ======================================================
router.get(
  "/posts/:postId",
  authorization,
  async (req, res) => {
    try {
      const postId = req.params.postId;

      let { cursor, limit = 50 } = req.query;

      limit = Number(limit);

      // --------------------------------------------------
      // Limit: 1 - 50
      // --------------------------------------------------
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
        limit = 50;
      }

      // --------------------------------------------------
      // Verify post exists
      // --------------------------------------------------
      const postResult = await pool.query(
        `
        SELECT post_id
        FROM posts
        WHERE post_id = $1
        LIMIT 1
        `,
        [postId]
      );

      if (postResult.rowCount === 0) {
        return res.status(404).json({
          success: false,
          message: "Post not found",
        });
      }

      // --------------------------------------------------
      // Decode cursor
      //
      // Cursor:
      // {
      //   createdAt: "...",
      //   id: "..."
      // }
      // --------------------------------------------------
      let cursorCreatedAt = null;
      let cursorId = null;

      if (cursor) {
        try {
          const decoded = JSON.parse(
            Buffer.from(cursor, "base64").toString("utf8")
          );

          cursorCreatedAt = decoded.createdAt;
          cursorId = decoded.id;

          if (!cursorCreatedAt || !cursorId) {
            throw new Error("Invalid cursor");
          }
        } catch (error) {
          return res.status(400).json({
            success: false,
            message: "Invalid cursor",
          });
        }
      }

      // --------------------------------------------------
      // Build cursor condition
      // --------------------------------------------------
      const queryParams = [postId];

      let cursorCondition = "";

      if (cursorCreatedAt && cursorId) {
        queryParams.push(cursorCreatedAt, cursorId);

        cursorCondition = `
          AND (
            pc.created_at,
            pc.id
          ) < ($2::timestamptz, $3::uuid)
        `;
      }

      // Fetch one extra row to determine hasMore
      queryParams.push(limit + 1);

      const result = await pool.query(
        `
        SELECT
          pc.id,
          pc.post_id,
          pc.user_id,
          pc.content,
          pc.created_at,
          pc.updated_at,

          u.username,
          u.profile_image

        FROM post_comments pc

        INNER JOIN users u
          ON u.user_id = pc.user_id

        WHERE pc.post_id = $1
          AND pc.deleted_at IS NULL
          ${cursorCondition}

        ORDER BY
          pc.created_at DESC,
          pc.id DESC

        LIMIT $${queryParams.length}
        `,
        queryParams
      );

      // --------------------------------------------------
      // Determine whether another page exists
      // --------------------------------------------------
      const hasMore = result.rows.length > limit;

      const comments = hasMore
        ? result.rows.slice(0, limit)
        : result.rows;

      // --------------------------------------------------
      // Generate next cursor
      // --------------------------------------------------
      let nextCursor = null;
        console.log(comments)
      if (hasMore && comments.length > 0) {
        const lastComment = comments[comments.length - 1];

        nextCursor = Buffer.from(
          JSON.stringify({
            createdAt: lastComment.created_at,
            id: lastComment.id,
          })
        ).toString("base64");
      }

      return res.status(200).json({
        success: true,
        comments,
        pagination: {
          limit,
          hasMore,
          nextCursor,
        },
      });
    } catch (error) {
      console.error("Fetch comments error:", error);

      return res.status(500).json({
        success: false,
        message: "Failed to fetch comments",
      });
    }
  }
);


// ======================================================
// DELETE /comments/:commentId
//
// Soft delete comment
// Only the comment owner can delete it.
//
// Also decrements posts.total_comments.
// ======================================================
router.delete(
  "/:commentId",
  authorization,
  async (req, res) => {
    const client = await pool.connect();

    try {
      const userId = req.user?.userId;
      const commentId = req.params.commentId;

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Unauthorized",
        });
      }

      await client.query("BEGIN");

      // --------------------------------------------------
      // Find and lock the comment
      // --------------------------------------------------
      const commentResult = await client.query(
        `
        SELECT
          id,
          post_id,
          user_id,
          deleted_at
        FROM post_comments
        WHERE id = $1
        FOR UPDATE
        `,
        [commentId]
      );

      if (commentResult.rowCount === 0) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          success: false,
          message: "Comment not found",
        });
      }

      const comment = commentResult.rows[0];

      // --------------------------------------------------
      // Make sure user owns the comment
      // --------------------------------------------------
      if (comment.user_id !== userId) {
        await client.query("ROLLBACK");

        return res.status(403).json({
          success: false,
          message: "You are not allowed to delete this comment",
        });
      }

      // --------------------------------------------------
      // Already deleted
      // --------------------------------------------------
      if (comment.deleted_at) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          success: false,
          message: "Comment already deleted",
        });
      }

      // --------------------------------------------------
      // Soft delete
      // --------------------------------------------------
      await client.query(
        `
        UPDATE post_comments
        SET
          deleted_at = NOW(),
          updated_at = NOW()
        WHERE id = $1
        `,
        [commentId]
      );

      // --------------------------------------------------
      // Decrement post comment count
      //
      // GREATEST prevents the count from becoming negative
      // if existing data is inconsistent.
      // --------------------------------------------------
      await client.query(
        `
        UPDATE posts
        SET total_comments = GREATEST(total_comments - 1, 0)
        WHERE post_id = $1
        `,
        [comment.post_id]
      );

      // Decrement/Remove Comment Notification
      const postOwnerRes = await client.query(
        `SELECT user_id FROM posts WHERE post_id = $1 LIMIT 1`,
        [comment.post_id]
      );
      const postOwnerId = postOwnerRes.rows[0]?.user_id;

      if (postOwnerId) {
        await notificationService.removeCommentNotification(client, {
          recipientId: postOwnerId,
          actorId: userId,
          postId: comment.post_id,
        });
      }

      await client.query("COMMIT");

      return res.status(200).json({
        success: true,
        message: "Comment deleted successfully",
        comment: {
          id: comment.id,
          post_id: comment.post_id,
          deleted_at: new Date(),
        },
      });
    } catch (error) {
      await client.query("ROLLBACK");

      console.error("Delete comment error:", error);

      return res.status(500).json({
        success: false,
        message: "Failed to delete comment",
      });
    } finally {
      client.release();
    }
  }
);


module.exports = router;

