const pool = require("../config/db");

/**
 * Handle LIKE Notification (SELECT FOR UPDATE + INSERT/UPDATE)
 * Aggregates likes/reactions for the same recipient and post without needing ON CONFLICT unique constraints.
 */
const addLikeNotification = async (client, { recipientId, actorId, postId, reactionType = "love" }) => {
  if (recipientId === actorId) return; // Self-likes don't generate notifications

  const existingRes = await client.query(
    `SELECT id, metadata FROM notifications WHERE recipient_id = $1 AND post_id = $2 AND type = 'LIKE' LIMIT 1 FOR UPDATE`,
    [recipientId, postId]
  );

  if (existingRes.rowCount === 0) {
    const insertRes = await client.query(
      `INSERT INTO notifications (recipient_id, actor_id, post_id, type, metadata, is_read, created_at)
       VALUES ($1, $2, $3, 'LIKE', $4::jsonb, false, NOW())
       RETURNING id`,
      [recipientId, actorId, postId, JSON.stringify({ total_count: 1, reaction_type: reactionType })]
    );
    return insertRes.rows[0]?.id;
  } else {
    const currentCount = parseInt(existingRes.rows[0].metadata?.total_count || "0", 10);
    const newMetadata = JSON.stringify({
      ...existingRes.rows[0].metadata,
      total_count: currentCount + 1,
      reaction_type: reactionType,
    });

    await client.query(
      `UPDATE notifications SET actor_id = $1, metadata = $2::jsonb, is_read = false, created_at = NOW() WHERE id = $3`,
      [actorId, newMetadata, existingRes.rows[0].id]
    );
    return existingRes.rows[0].id;
  }
};

/**
 * Handle Updating Reaction Type on Existing LIKE Notification
 */
const updateLikeNotificationReaction = async (client, { recipientId, actorId, postId, reactionType = "love" }) => {
  if (recipientId === actorId) return;

  const existingRes = await client.query(
    `SELECT id, metadata FROM notifications WHERE recipient_id = $1 AND post_id = $2 AND type = 'LIKE' LIMIT 1 FOR UPDATE`,
    [recipientId, postId]
  );

  if (existingRes.rowCount > 0) {
    const newMetadata = JSON.stringify({
      ...existingRes.rows[0].metadata,
      reaction_type: reactionType,
    });

    await client.query(
      `UPDATE notifications SET actor_id = $1, metadata = $2::jsonb WHERE id = $3`,
      [actorId, newMetadata, existingRes.rows[0].id]
    );
    return existingRes.rows[0].id;
  }
};

/**
 * Handle UNLIKE Notification (DECREMENT or HARD DELETE)
 */
const removeLikeNotification = async (client, { recipientId, actorId, postId }) => {
  if (recipientId === actorId) return;

  // 1. Fetch current total_count
  const { rows } = await client.query(
    `SELECT id, metadata->>'total_count' AS total_count FROM notifications WHERE recipient_id = $1 AND post_id = $2 AND type = 'LIKE'`,
    [recipientId, postId]
  );

  if (rows.length === 0) return;
  const totalCount = parseInt(rows[0].total_count || "1", 10);

  if (totalCount <= 1) {
    // Hard delete if it's the last remaining like
    await client.query(
      `DELETE FROM notifications WHERE recipient_id = $1 AND post_id = $2 AND type = 'LIKE'`,
      [recipientId, postId]
    );
  } else {
    // Decrement count and update actor_id to latest remaining liker
    const latestLikerRes = await client.query(
      `SELECT user_id, reaction_type FROM post_likes WHERE post_id = $1 AND user_id != $2 ORDER BY created_at DESC LIMIT 1`,
      [postId, actorId]
    );
    const latestLikerRow = latestLikerRes.rows[0];
    const latestLiker = latestLikerRow?.user_id || actorId;
    const latestReaction = latestLikerRow?.reaction_type || "love";
    const newMetadata = JSON.stringify({
      total_count: Math.max(totalCount - 1, 1),
      reaction_type: latestReaction,
    });

    await client.query(
      `UPDATE notifications SET actor_id = $1, metadata = $2::jsonb WHERE id = $3`,
      [latestLiker, newMetadata, rows[0].id]
    );
  }
};

/**
 * Handle COMMENT Notification (SELECT FOR UPDATE + INSERT/UPDATE)
 * Aggregates comments for the same recipient and post without needing ON CONFLICT unique constraints.
 */
const addCommentNotification = async (client, { recipientId, actorId, postId, commentText = "" }) => {
  if (recipientId === actorId) return; // Self-comments don't generate notifications

  const truncatedComment = commentText.length > 100 ? commentText.substring(0, 100) + "..." : commentText;

  const existingRes = await client.query(
    `SELECT id, metadata FROM notifications WHERE recipient_id = $1 AND post_id = $2 AND type = 'COMMENT' LIMIT 1 FOR UPDATE`,
    [recipientId, postId]
  );

  if (existingRes.rowCount === 0) {
    const initialMetadata = JSON.stringify({
      total_count: 1,
      last_comment: truncatedComment,
    });

    const insertRes = await client.query(
      `INSERT INTO notifications (recipient_id, actor_id, post_id, type, metadata, is_read, created_at)
       VALUES ($1, $2, $3, 'COMMENT', $4::jsonb, false, NOW())
       RETURNING id`,
      [recipientId, actorId, postId, initialMetadata]
    );
    return insertRes.rows[0]?.id;
  } else {
    const currentCount = parseInt(existingRes.rows[0].metadata?.total_count || "0", 10);
    const updatedMetadata = JSON.stringify({
      total_count: currentCount + 1,
      last_comment: truncatedComment,
    });

    await client.query(
      `UPDATE notifications SET actor_id = $1, metadata = $2::jsonb, is_read = false, created_at = NOW() WHERE id = $3`,
      [actorId, updatedMetadata, existingRes.rows[0].id]
    );
    return existingRes.rows[0].id;
  }
};

/**
 * Handle REMOVE COMMENT Notification (DECREMENT or HARD DELETE)
 */
const removeCommentNotification = async (client, { recipientId, actorId, postId }) => {
  if (recipientId === actorId) return;

  const { rows } = await client.query(
    `SELECT id, metadata->>'total_count' AS total_count FROM notifications WHERE recipient_id = $1 AND post_id = $2 AND type = 'COMMENT'`,
    [recipientId, postId]
  );

  if (rows.length === 0) return;
  const totalCount = parseInt(rows[0].total_count || "1", 10);

  if (totalCount <= 1) {
    // Hard delete if it's the last remaining comment
    await client.query(
      `DELETE FROM notifications WHERE recipient_id = $1 AND post_id = $2 AND type = 'COMMENT'`,
      [recipientId, postId]
    );
  } else {
    // Query latest remaining comment text and commenter
    const latestCommentRes = await client.query(
      `SELECT user_id, content FROM post_comments WHERE post_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      [postId]
    );

    const latestCommenter = latestCommentRes.rows[0]?.user_id || actorId;
    const latestCommentText = latestCommentRes.rows[0]?.content || "";
    const truncatedText = latestCommentText.length > 100 ? latestCommentText.substring(0, 100) + "..." : latestCommentText;
    const newMetadata = JSON.stringify({
      total_count: Math.max(totalCount - 1, 1),
      last_comment: truncatedText,
    });

    await client.query(
      `UPDATE notifications SET actor_id = $1, metadata = $2::jsonb WHERE id = $3`,
      [latestCommenter, newMetadata, rows[0].id]
    );
  }
};

/**
 * Handle FOLLOW Notification (INSERT)
 */
const addFollowNotification = async (client, { recipientId, actorId }) => {
  if (recipientId === actorId) return;

  const insertRes = await client.query(
    `
    INSERT INTO notifications (recipient_id, actor_id, type, is_read, created_at)
    VALUES ($1, $2, 'FOLLOW', false, NOW())
    RETURNING id
    `,
    [recipientId, actorId]
  );
  return insertRes.rows[0]?.id;
};

/**
 * Handle UNFOLLOW Notification (HARD DELETE)
 */
const removeFollowNotification = async (client, { recipientId, actorId }) => {
  await client.query(
    `DELETE FROM notifications WHERE recipient_id = $1 AND actor_id = $2 AND type = 'FOLLOW'`,
    [recipientId, actorId]
  );
};

/**
 * Fetch Notifications for a user with actor metadata and formatted display text
 */
const getUserNotifications = async (userId, limit = 20, offset = 0) => {
  const result = await pool.query(
    `
    SELECT
      n.id,
      n.recipient_id,
      n.actor_id,
      n.post_id,
      n.type,
      n.metadata,
      n.is_read,
      n.created_at,
      u.username AS actor_username,
      u.name AS actor_name,
      u.profile_image AS actor_profile_image
    FROM notifications n
    LEFT JOIN users u ON u.user_id = n.actor_id
    WHERE n.recipient_id = $1
    ORDER BY n.created_at DESC
    LIMIT $2 OFFSET $3
    `,
    [userId, limit, offset]
  );

  return result.rows.map((row) => {
    const totalCount = parseInt(row.metadata?.total_count || "1", 10);
    const othersCount = totalCount - 1;

    let text = "";
    if (row.type === "LIKE") {
      const reaction = row.metadata?.reaction_type || "love";
      const actionText = reaction === "love" ? "loved" : reaction === "like" ? "liked" : `reacted to`;
      text =
        othersCount === 0
          ? `${row.actor_username || "Someone"} ${actionText} your post.`
          : othersCount === 1
          ? `${row.actor_username || "Someone"} and 1 other reacted to your post.`
          : `${row.actor_username || "Someone"} and ${othersCount} others reacted to your post.`;
    } else if (row.type === "COMMENT") {
      text =
        othersCount === 0
          ? `${row.actor_username || "Someone"} commented on your post.`
          : othersCount === 1
          ? `${row.actor_username || "Someone"} and 1 other commented on your post.`
          : `${row.actor_username || "Someone"} and ${othersCount} others commented on your post.`;
    } else if (row.type === "FOLLOW") {
      text = `${row.actor_username || "Someone"} started following you.`;
    }

    return {
      id: row.id,
      recipientId: row.recipient_id,
      actorId: row.actor_id,
      postId: row.post_id,
      type: row.type,
      metadata: row.metadata,
      isRead: row.is_read,
      createdAt: row.created_at,
      actor: {
        id: row.actor_id,
        username: row.actor_username,
        name: row.actor_name,
        profileImage: row.actor_profile_image,
      },
      text,
    };
  });
};

/**
 * Real-time socket delivery for notifications.
 * Emits 'new_notification' to user:<recipientId> across all active devices.
 */
const emitNotificationSocket = async (notificationId) => {
  if (!notificationId) return;

  try {
    const result = await pool.query(
      `
      SELECT
        n.id,
        n.recipient_id,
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
      LEFT JOIN users u ON u.user_id = n.actor_id
      LEFT JOIN posts p ON p.post_id = n.post_id
      WHERE n.id = $1
      LIMIT 1
      `,
      [notificationId]
    );

    if (result.rowCount === 0) return;

    const n = result.rows[0];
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

    const payload = {
      ...n,
      message,
    };

    let getIO;
    try {
      getIO = require("../socket/socket").getIO;
    } catch {}
    if (!getIO) return;

    const io = getIO();
    if (!io) return;

    // Emit to default namespace
    io.to(`user:${n.recipient_id}`).emit("new_notification", payload);

    // Also emit to /chat namespace if active
    try {
      io.of("/chat").to(`user:${n.recipient_id}`).emit("new_notification", payload);
    } catch {}

    console.log(`[Socket] 📡 Emitted 'new_notification' to user:${n.recipient_id}`);
  } catch (error) {
    console.error("[Socket] ❌ Error emitting notification event:", error);
  }
};

module.exports = {
  addLikeNotification,
  updateLikeNotificationReaction,
  removeLikeNotification,
  addCommentNotification,
  removeCommentNotification,
  addFollowNotification,
  removeFollowNotification,
  getUserNotifications,
  emitNotificationSocket,
};

