const express = require("express");
const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");

router.get("/notifications", authorization, async (req, res) => {
  const userId = req.user.userId;

  try {
    const result = await pool.query(
      `
      SELECT COUNT(*)::int AS unread_count
      FROM notifications
      WHERE recipient_id = $1
        AND is_read = false
        AND is_deleted = false
      `,
      [userId]
    );

    return res.json({
      success: true,
      unreadCount: result.rows[0].unread_count,
    });

  } catch (error) {
    console.error("GET /notifications/unread-count error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to get unread notification count",
    });
  }
});
router.get("/conversations", authorization, async (req, res) => {
  const userId = req.user.userId;

  try {
    const result = await pool.query(
      `
      SELECT COUNT(*)::int AS "unreadConversations"
      FROM conversation_participants cp
      INNER JOIN conversations c
        ON c.id = cp.conversation_id
      WHERE cp.user_id = $1
        AND c.last_seq > cp.last_read_seq
        AND c.type = 'direct'
      `,
      [userId]
    );

    return res.json({
      success: true,
      unreadConversations: result.rows[0].unreadConversations,
    });
  } catch (error) {
    console.error("GET /conversations error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch unread conversations",
    });
  }
});

router.get("/conversations-group", authorization, async (req, res) => {
  const userId = req.user.userId;

  try {
    const result = await pool.query(
      `
      SELECT COUNT(*)::int AS "unreadConversations"
      FROM conversation_participants cp
      INNER JOIN conversations c
        ON c.id = cp.conversation_id
      WHERE cp.user_id = $1
        AND c.last_seq > cp.last_read_seq
        AND c.type = 'group'
      `,
      [userId]
    );

    return res.json({
      success: true,
      unreadConversationsGroup: result.rows[0]?.unreadConversations || 0,
    });
  } catch (error) {
    console.error("GET /conversations-group error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch unread group conversations",
    });
  }
});
module.exports=router;