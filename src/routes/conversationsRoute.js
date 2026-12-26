const express = require("express");
const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");
const { sendPushToUser } = require("../services/pushNotificationService");
const upload = require("../middlewares/uploadProfilePic");
const { PutObjectCommand } = require("@aws-sdk/client-s3");
const s3 = require("../utils/s3");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  emitGroupMemberAcceptedSocket,
  emitGroupMemberRemovedSocket,
  emitGroupMemberLeftSocket,
  emitGroupJoinRequestSocket,
} = require("../services/chatSocketService");

const BUCKET_NAME = process.env.AWS_S3_BUCKET;
const AWS_REGION = process.env.AWS_REGION;

router.get("/", authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const result = await pool.query(
      `
      SELECT
        c.id,
        c.type,
        c.name,
        c.avatar_url,
        c.description,

        CASE
          WHEN c.type = 'direct' THEN
            json_build_object(
              'id', other_user.user_id,
              'username', other_user.username,
              'name', other_user.name,
              'profileUrl', other_user.profile_image,
              'profile_image', other_user.profile_image,
              'is_verified', COALESCE(other_user.is_verified, false)
            )
          ELSE NULL
        END AS other_user,

        CASE
          WHEN lm.id IS NOT NULL THEN
            json_build_object(
              'id', lm.id,
              'client_id', lm.client_id,
              'clientId', lm.client_id,
              'senderId', lm.sender_uid,
              'sender_uid', lm.sender_uid,
              'type', lm.type,
              'body', lm.body,
              'seq', lm.seq,
              'createdAt', lm.created_at,
              'created_at', lm.created_at
            )
          ELSE NULL
        END AS "lastMessage",

        c.last_message_at,
        COALESCE(unread.count, 0)::INT AS "unreadCount",
        c.last_message_id,
        cp.last_read_seq,
        c.last_seq,
        c.updated_at

      FROM conversations c
      INNER JOIN conversation_participants cp
        ON cp.conversation_id = c.id
       AND cp.user_id = $1

      /* Fetch details of the other user for direct chats */
      LEFT JOIN LATERAL (
        SELECT
          u.user_id,
          u.username,
          u.name,
          u.profile_image,
          u.is_verified
        FROM conversation_participants cp2
        INNER JOIN users u
          ON u.user_id = cp2.user_id
        WHERE cp2.conversation_id = c.id
          AND cp2.user_id <> $1
        LIMIT 1
      ) other_user
        ON c.type = 'direct'

      /* Fetch the latest active message */
      LEFT JOIN LATERAL (
        SELECT
          m.id,
          m.client_id,
          m.sender_uid,
          m.type,
          m.body,
          m.seq,
          m.created_at
        FROM messages m
        WHERE m.conversation_id = c.id
          AND m.status = 'added'
        ORDER BY m.seq DESC
        LIMIT 1
      ) lm ON TRUE

      /* Count unread messages sent strictly by other users */
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::INT AS count
        FROM messages m
        WHERE m.conversation_id = c.id
          AND m.status = 'added'
          AND m.sender_uid <> $1
          AND m.seq > COALESCE(cp.last_read_seq, 0)
      ) unread ON TRUE
      WHERE c.type = 'direct'
      ORDER BY
        COALESCE(c.last_message_at, c.created_at) DESC
      `,
      [userId]
    );

    return res.status(200).json({
      success: true,
      conversations: result.rows,
    });

  } catch (error) {
    console.error("FETCH CONVERSATIONS ERROR:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch conversations",
    });
  }
});

router.get(
  "/direct/:recipientId",
  authorization,
  async(req, res)=>{
    const client = await pool.connect();

 try {
    const currentUserId = req.user.userId;
    const { recipientId } = req.params;
    if (!recipientId) {
      return res.status(400).json({
        success: false,
        error: "recipientId is required",
      });
    }

    if (currentUserId === recipientId) {
      return res.status(400).json({
        success: false,
        error: "Cannot create a direct conversation with yourself",
      });
    }

    // ---------------------------------------------------------
    // 1. Build deterministic DM key
    // ---------------------------------------------------------
   
    const dmKey =
      currentUserId < recipientId
        ? `${currentUserId}:${recipientId}`
        : `${recipientId}:${currentUserId}`;

    // ---------------------------------------------------------
    // 2. Find direct conversation
    // ---------------------------------------------------------

    const conversationResult = await client.query(
      `
      SELECT
        c.id,
        c.type,
        c.name,
        c.avatar_url,
        c.created_by,
        c.last_seq,
        c.last_message_id,
        c.last_message_at,
        c.created_at,
        c.updated_at,

        lm.id AS last_msg_id,
        lm.client_id AS last_msg_client_id,
        lm.sender_uid AS last_msg_sender_uid,
        lm.type AS last_msg_type,
        lm.body AS last_msg_body,
        lm.seq AS last_msg_seq,
        lm.created_at AS last_msg_created_at

      FROM conversations c

      LEFT JOIN messages lm
        ON lm.id = c.last_message_id

      WHERE c.dm_key = $1
        AND c.type = 'direct'

      LIMIT 1
      `,
      [dmKey]
    );

    // ---------------------------------------------------------
    // 3. Conversation doesn't exist
    // ---------------------------------------------------------

    if (conversationResult.rows.length === 0) {
      return res.json({
        success: true,
        conversation: null,
        messages: [],
        hasMore: false,
      });
    }

    const conversation = conversationResult.rows[0];
    const conversationId = conversation.id;

    // ---------------------------------------------------------
    // 4. Get current user's participant information
    // ---------------------------------------------------------

    const participantResult = await client.query(
      `
      SELECT
        last_read_seq,
        last_read_at,
        muted_until,
        is_archived,
        is_pinned

      FROM conversation_participants

      WHERE conversation_id = $1
        AND user_id = $2

      LIMIT 1
      `,
      [conversationId, currentUserId]
    );

    const participant = participantResult.rows[0];

    // ---------------------------------------------------------
    // 5. Get recipient profile
    // ---------------------------------------------------------

    const userResult = await client.query(
      `
      SELECT
        user_id,
        username,
        profile_image,
        is_verified

      FROM users

      WHERE user_id = $1

      LIMIT 1
      `,
      [recipientId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Recipient not found",
      });
    }

    const otherUser = userResult.rows[0];

    // ---------------------------------------------------------
    // 6. Get latest 31 messages
    //
    // 31 instead of 30 lets us determine hasMore without
    // running COUNT(*).
    // ---------------------------------------------------------

    const messagesResult = await client.query(
      `
      SELECT
        m.id,
        m.conversation_id,
        m.sender_uid,
        m.client_id,
        m.type,
        m.body,
        m.reply_to_id,
        m.seq,
        m.status,
        m.created_at,
        m.updated_at,
        m.edited_at,
        m.deleted_at,

        u.username,
        u.name,
        u.profile_image,
        u.is_verified

      FROM messages m

      LEFT JOIN users u
        ON u.user_id = m.sender_uid

      WHERE m.conversation_id = $1

      ORDER BY m.seq DESC

      LIMIT 31
      `,
      [conversationId]
    );

    // ---------------------------------------------------------
    // 7. Calculate hasMore
    // ---------------------------------------------------------

    const hasMore = messagesResult.rows.length > 30;

    // Keep only latest 30
    const messageRows = messagesResult.rows.slice(0, 30);

    // Reverse because frontend expects oldest -> newest
    messageRows.reverse();

    // ---------------------------------------------------------
    // 8. Format messages
    // ---------------------------------------------------------

    const messages = messageRows.map((message) => {
      const senderPayload = {
        id: message.sender_uid,
        username: message.username || "",
        name: message.name || message.username || "",
        profileUrl: message.profile_image || "",
        profile_image: message.profile_image || "",
        is_verified: Boolean(message.is_verified),
      };

      return {
        id: message.id,
        conversationId: message.conversation_id,
        conversation_id: message.conversation_id,
        senderId: message.sender_uid,
        sender_uid: message.sender_uid,

        userData: senderPayload,
        sender: senderPayload,

        clientId: message.client_id,
        client_id: message.client_id,
        type: message.type,
        body: message.body,
        replyToId: message.reply_to_id,
        reply_to_id: message.reply_to_id,
        seq: message.seq,
        status: message.status,

        createdAt: message.created_at,
        created_at: message.created_at,
        updatedAt: message.updated_at,
        updated_at: message.updated_at,
        editedAt: message.edited_at,
        edited_at: message.edited_at,
        deletedAt: message.deleted_at,
        deleted_at: message.deleted_at,
      };
    });

    // ---------------------------------------------------------
    // 9. Build last message
    // ---------------------------------------------------------

    let lastMessage = null;

    if (conversation.last_msg_id) {
      lastMessage = {
        id: conversation.last_msg_id,
        client_id: conversation.last_msg_client_id,
        senderId: conversation.last_msg_sender_uid,
        type: conversation.last_msg_type,
        body: conversation.last_msg_body,
        seq: conversation.last_msg_seq,
        createdAt: conversation.last_msg_created_at,
      };
    }

    // ---------------------------------------------------------
    // 10. Calculate unread count
    // ---------------------------------------------------------

   const lastReadSeq = participant?.last_read_seq ?? 0;

const unreadResult = await client.query(
  `
  SELECT COUNT(*)::INT AS count
  FROM messages
  WHERE conversation_id = $1
    AND status = 'added'
    AND sender_uid <> $2
    AND seq > $3
  `,
  [conversationId, currentUserId, lastReadSeq]
);

const unreadCount = unreadResult.rows[0].count;

    // ---------------------------------------------------------
    // 11. Final conversation object
    // ---------------------------------------------------------

    const conversationData = {
      id: conversation.id,
      type: conversation.type,
      name: conversation.name,
      avatar_url: conversation.avatar_url,

      other_user: {
        id: otherUser.user_id,
        username: otherUser.username,
        profileUrl: otherUser.profile_image,
        is_verified: Boolean(otherUser.is_verified),
      },

      lastMessage,

      last_message_at: conversation.last_message_at,
      last_message_id: conversation.last_message_id,

      unreadCount,
      last_read_seq: lastReadSeq,
      last_seq: conversation.last_seq,

      updated_at: conversation.updated_at,
    };

    // ---------------------------------------------------------
    // 12. Response
    // ---------------------------------------------------------

    return res.json({
      success: true,
      conversation: conversationData,
      messages,
      hasMore,
    });

  } catch (error) {
    console.error(
      "getDirectConversation error:",
      error
    );

    return res.status(500).json({
      success: false,
      error: "Failed to fetch direct conversation",
    });

  } finally {
    client.release();
  }
  });

  router.get(
  "/:conversationId/messages",
  authorization,
  async (req, res) => {
    const client = await pool.connect();

    try {
      const { conversationId } = req.params;
      const userId = req.user?.userId;

      if (!userId) {
        return res.status(401).json({ success: false, error: "Unauthorized" });
      }

      if (!conversationId) {
        return res.status(400).json({ success: false, error: "conversationId is required" });
      }

      let limit = Number.parseInt(req.query.limit, 10);
      if (!Number.isFinite(limit)) limit = 20;
      limit = Math.min(Math.max(limit, 1), 100);

      let beforeSeq = null;
      if (
        req.query.before_seq !== undefined &&
        req.query.before_seq !== null &&
        req.query.before_seq !== ""
      ) {
        beforeSeq = Number.parseInt(req.query.before_seq, 10);
        if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1) {
          return res.status(400).json({ success: false, error: "Invalid before_seq" });
        }
      }

      // --------------------------------
      // Check conversation membership
      // --------------------------------
      const participantResult = await client.query(
        `
        SELECT 1
        FROM conversation_participants
        WHERE conversation_id = $1
          AND user_id = $2
        LIMIT 1
        `,
        [conversationId, userId]
      );

      if (participantResult.rowCount === 0) {
        return res.status(403).json({
          success: false,
          error: "You are not a participant of this conversation",
        });
      }

      // --------------------------------
      // Fetch messages with subquery (CTE)
      // --------------------------------
      const values = [conversationId];
      let seqFilter = "";

      if (beforeSeq !== null) {
        values.push(beforeSeq);
        seqFilter = `AND m.seq < $2`;
      }

      const limitParam = values.length + 1;
      values.push(limit + 1);

      const query = `
        WITH target_messages AS (
          SELECT m.*
          FROM messages m
          WHERE m.conversation_id = $1
            ${seqFilter}
          ORDER BY m.seq DESC
          LIMIT $${limitParam}
        )
        SELECT
          tm.id,
          tm.conversation_id,
          tm.sender_uid,
          tm.client_id,
          tm.type,
          tm.body,
          tm.reply_to_id,
          tm.seq,
          tm.status,
          tm.created_at,
          tm.updated_at,
          tm.edited_at,
          tm.deleted_at,

          u.username,
          u.name,
          u.profile_image,
          u.is_verified,

          COALESCE(
            jsonb_agg(
              jsonb_build_object(
                'id', ma.id,
                'client_id', ma.client_id,
                'kind', ma.kind,
                'storage_key', ma.storage_key,
                'media_url', ma.media_url,
                'thumbnail_key', ma.thumbnail_key,
                'thumbnail_url', ma.thumbnail_url,
                'mime_type', ma.mime_type,
                'size_bytes', ma.size_bytes,
                'duration_ms', ma.duration_ms,
                'width', ma.width,
                'height', ma.height,
                'waveform', ma.waveform,
                'status', ma.status,
                'created_at', ma.created_at
              )
            ) FILTER (WHERE ma.id IS NOT NULL),
            '[]'::jsonb
          ) AS attachments

        FROM target_messages tm

        LEFT JOIN users u
          ON u.user_id = tm.sender_uid

        LEFT JOIN message_attachments ma
          ON ma.message_id = tm.id

        GROUP BY 
          tm.id, tm.conversation_id, tm.sender_uid, tm.client_id, 
          tm.type, tm.body, tm.reply_to_id, tm.seq, tm.status, 
          tm.created_at, tm.updated_at, tm.edited_at, tm.deleted_at,
          u.username, u.name, u.profile_image, u.is_verified

        ORDER BY tm.seq DESC
      `;

      const result = await client.query(query, values);

      const hasMore = result.rows.length > limit;
      const rows = result.rows.slice(0, limit);

      // Return chronological order (Oldest -> Newest)
      rows.reverse();

      const messages = rows.map((message) => {
        const senderPayload = {
          id: message.sender_uid,
          username: message.username || "",
          name: message.name || message.username || "",
          profileUrl: message.profile_image || "",
          profile_image: message.profile_image || "",
          is_verified: Boolean(message.is_verified),
        };

        return {
          id: message.id,
          conversationId: message.conversation_id,
          conversation_id: message.conversation_id,
          senderId: message.sender_uid,
          sender_uid: message.sender_uid,

          userData: senderPayload,
          sender: senderPayload,

          clientId: message.client_id,
          client_id: message.client_id,
          type: message.type,
          body: message.body,
          replyToId: message.reply_to_id,
          reply_to_id: message.reply_to_id,
          seq: message.seq,
          status: message.status,

          attachments: message.attachments || [],

          createdAt: message.created_at,
          created_at: message.created_at,
          updatedAt: message.updated_at,
          updated_at: message.updated_at,
          editedAt: message.edited_at,
          edited_at: message.edited_at,
          deletedAt: message.deleted_at,
          deleted_at: message.deleted_at,
        };
      });

      return res.json({
        success: true,
        messages,
        has_more: hasMore,
      });
    } catch (error) {
      console.error("Fetch messages error:", error);
      return res.status(500).json({ success: false, error: "Failed to fetch messages" });
    } finally {
      client.release();
    }
  }
);

// ======================================================
// GET /:conversationId/seq-gap - Catch-up missed sequence gap messages
// ======================================================
router.get(
  "/:conversationId/seq-gap",
  authorization,
  async (req, res) => {
    const client = await pool.connect();

    try {
      const { conversationId } = req.params;
      const userId = req.user?.userId;

      if (!userId) {
        return res.status(401).json({ success: false, error: "Unauthorized" });
      }

      if (!conversationId) {
        return res.status(400).json({ success: false, error: "conversationId is required" });
      }

      // Parse from_seq (e.g. lastSeq + 1)
      const fromSeqRaw = req.query.from_seq ?? req.query.fromSeq ?? 1;
      const fromSeq = Number.parseInt(fromSeqRaw, 10);
      if (!Number.isSafeInteger(fromSeq) || fromSeq < 1) {
        return res.status(400).json({ success: false, error: "from_seq must be a positive integer" });
      }

      // Optional to_seq
      let toSeq = null;
      if (req.query.to_seq !== undefined && req.query.to_seq !== null && req.query.to_seq !== "") {
        toSeq = Number.parseInt(req.query.to_seq, 10);
        if (!Number.isSafeInteger(toSeq) || toSeq < fromSeq) {
          return res.status(400).json({ success: false, error: "to_seq must be an integer >= from_seq" });
        }
      }

      // Limit for catch-up batch
      let limit = Number.parseInt(req.query.limit, 10);
      if (!Number.isFinite(limit)) limit = 50;
      limit = Math.min(Math.max(limit, 1), 100);

      // Check conversation membership & get current last_seq
      const convCheck = await client.query(
        `
        SELECT c.id, c.last_seq
        FROM conversations c
        INNER JOIN conversation_participants cp
          ON cp.conversation_id = c.id AND cp.user_id = $2
        WHERE c.id = $1
        LIMIT 1
        `,
        [conversationId, userId]
      );

      if (convCheck.rowCount === 0) {
        return res.status(403).json({
          success: false,
          error: "Conversation not found or you are not a participant",
        });
      }

      const currentSeq = convCheck.rows[0].last_seq || 0;

      // Query missed messages from from_seq onwards (seq ASC for catch-up ordering)
      const values = [conversationId, fromSeq];
      let toSeqFilter = "";

      if (toSeq !== null) {
        values.push(toSeq);
        toSeqFilter = `AND m.seq <= $3`;
      }

      const limitParam = values.length + 1;
      values.push(limit + 1);

      const query = `
        WITH target_messages AS (
          SELECT m.*
          FROM messages m
          WHERE m.conversation_id = $1
            AND m.seq >= $2
            ${toSeqFilter}
            AND m.status = 'added'
          ORDER BY m.seq ASC
          LIMIT $${limitParam}
        )
        SELECT
          tm.id,
          tm.conversation_id,
          tm.sender_uid,
          tm.client_id,
          tm.type,
          tm.body,
          tm.reply_to_id,
          tm.seq,
          tm.status,
          tm.created_at,
          tm.updated_at,
          tm.edited_at,
          tm.deleted_at,

          u.username,
          u.name,
          u.profile_image,
          u.is_verified,

          COALESCE(
            jsonb_agg(
              jsonb_build_object(
                'id', ma.id,
                'client_id', ma.client_id,
                'kind', ma.kind,
                'storage_key', ma.storage_key,
                'media_url', ma.media_url,
                'thumbnail_key', ma.thumbnail_key,
                'thumbnail_url', ma.thumbnail_url,
                'mime_type', ma.mime_type,
                'size_bytes', ma.size_bytes,
                'duration_ms', ma.duration_ms,
                'width', ma.width,
                'height', ma.height,
                'waveform', ma.waveform,
                'status', ma.status,
                'created_at', ma.created_at
              )
            ) FILTER (WHERE ma.id IS NOT NULL),
            '[]'::jsonb
          ) AS attachments

        FROM target_messages tm
        LEFT JOIN users u ON u.user_id = tm.sender_uid
        LEFT JOIN message_attachments ma ON ma.message_id = tm.id
        GROUP BY 
          tm.id, tm.conversation_id, tm.sender_uid, tm.client_id, 
          tm.type, tm.body, tm.reply_to_id, tm.seq, tm.status, 
          tm.created_at, tm.updated_at, tm.edited_at, tm.deleted_at,
          u.username, u.name, u.profile_image, u.is_verified
        ORDER BY tm.seq ASC
      `;

      const result = await client.query(query, values);
      const hasMore = result.rows.length > limit;
      const rows = hasMore ? result.rows.slice(0, limit) : result.rows;

      const messages = rows.map((message) => {
        const senderPayload = {
          id: message.sender_uid,
          username: message.username || "",
          name: message.name || message.username || "",
          profileUrl: message.profile_image || "",
          profile_image: message.profile_image || "",
          is_verified: Boolean(message.is_verified),
        };

        return {
          id: message.id,
          conversationId: message.conversation_id,
          conversation_id: message.conversation_id,
          senderId: message.sender_uid,
          sender_uid: message.sender_uid,

          userData: senderPayload,
          sender: senderPayload,

          clientId: message.client_id,
          client_id: message.client_id,
          type: message.type,
          body: message.body,
          replyToId: message.reply_to_id,
          reply_to_id: message.reply_to_id,
          seq: message.seq,
          status: message.status,

          attachments: message.attachments || [],

          createdAt: message.created_at,
          created_at: message.created_at,
          updatedAt: message.updated_at,
          updated_at: message.updated_at,
          editedAt: message.edited_at,
          edited_at: message.edited_at,
          deletedAt: message.deleted_at,
          deleted_at: message.deleted_at,
        };
      });

      return res.status(200).json({
        success: true,
        conversationId,
        from_seq: fromSeq,
        current_seq: currentSeq,
        has_more: hasMore,
        messages,
      });
    } catch (error) {
      console.error("Fetch sequence gap error:", error);
      return res.status(500).json({ success: false, error: "Failed to fetch sequence gap messages" });
    } finally {
      client.release();
    }
  }
);

router.patch(
  "/:conversationId/read",
  authorization,
  async (req, res) => {
    const currentUserId = req.user?.userId;
    const { conversationId } = req.params;
    const { lastReadSeq } = req.body;

    if (!currentUserId) {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }

    if (!conversationId) {
      return res.status(400).json({ success: false, error: "conversationId is required" });
    }

    const seq = Number(lastReadSeq);
    if (!Number.isSafeInteger(seq) || seq < 0) {
      return res.status(400).json({
        success: false,
        error: "lastReadSeq must be a non-negative integer",
      });
    }

    try {
      const result = await pool.query(
        `
        WITH calculated AS (
          SELECT 
            cp.conversation_id,
            cp.user_id,
            cp.last_read_seq AS old_seq,
            cp.last_read_at AS old_at,
            GREATEST(
              COALESCE(cp.last_read_seq, 0),
              LEAST($1, COALESCE(c.last_seq, 0))
            ) AS new_seq
          FROM conversation_participants cp
          JOIN conversations c ON cp.conversation_id = c.id
          WHERE cp.conversation_id = $2
            AND cp.user_id = $3
        )
        UPDATE conversation_participants cp
        SET
          last_read_seq = calc.new_seq,
          last_read_at = CASE
            WHEN calc.new_seq > COALESCE(calc.old_seq, 0) THEN NOW()
            ELSE calc.old_at
          END
        FROM calculated calc
        WHERE cp.conversation_id = calc.conversation_id
          AND cp.user_id = calc.user_id
        RETURNING
          cp.conversation_id,
          cp.user_id,
          cp.last_read_seq,
          cp.last_read_at
        `,
        [seq, conversationId, currentUserId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: "Conversation not found or user is not a participant",
        });
      }

      const participant = result.rows[0];

      return res.status(200).json({
        success: true,
        conversationId: participant.conversation_id,
        lastReadSeq: participant.last_read_seq,
        lastReadAt: participant.last_read_at,
      });
    } catch (error) {
      if (error.code === "22P02") {
        return res.status(400).json({
          success: false,
          error: "Invalid conversation ID format",
        });
      }

      console.error("UPDATE LAST READ SEQ ERROR:", error);

      return res.status(500).json({
        success: false,
        error: "Failed to update last read sequence",
      });
    }
  }
);

// ======================================================
// GROUP CHAT MANAGEMENT ROUTES
// ======================================================

// 1. POST /group - Create a new group
router.post("/group", authorization, upload.single("avatar"), async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user?.userId;
    const { name, description = null } = req.body;

    if (!userId) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    if (typeof name !== "string" || !name.trim()) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(400).json({ success: false, message: "Group name is required" });
    }

    const cleanName = name.trim();
    if (cleanName.length > 100) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(400).json({ success: false, message: "Group name cannot exceed 100 characters" });
    }

    await client.query("BEGIN");

    // Insert group conversation first to generate groupId
    const convResult = await client.query(
      `
      INSERT INTO conversations (type, name, description, created_by)
      VALUES ('group', $1, $2, $3)
      RETURNING *
      `,
      [cleanName, description, userId]
    );

    const group = convResult.rows[0];
    const groupId = group.id;
    let avatarUrl = req.body.avatar_url || null;

    // Handle avatar file upload to S3
    if (req.file) {
      try {
        const fileExt = path.extname(req.file.originalname) || ".jpg";
        const key = `groups/${groupId}/avatar-${Date.now()}${fileExt}`;
        const fileBuffer = fs.readFileSync(req.file.path);

        await s3.send(
          new PutObjectCommand({
            Bucket: BUCKET_NAME,
            Key: key,
            Body: fileBuffer,
            ContentType: req.file.mimetype,
          })
        );

        avatarUrl = `https://${BUCKET_NAME}.s3.${AWS_REGION}.amazonaws.com/${key}`;

        // Update group conversation with uploaded avatar_url
        await client.query(
          `UPDATE conversations SET avatar_url = $1 WHERE id = $2`,
          [avatarUrl, groupId]
        );

        group.avatar_url = avatarUrl;
      } finally {
        if (fs.existsSync(req.file.path)) {
          fs.unlinkSync(req.file.path);
        }
      }
    }

    // Add creator as owner participant
    await client.query(
      `
      INSERT INTO conversation_participants (conversation_id, user_id, role)
      VALUES ($1, $2, 'owner')
      `,
      [groupId, userId]
    );

    await client.query("COMMIT");

    return res.status(201).json({
      success: true,
      message: "Group created successfully",
      group,
    });
  } catch (error) {
    if (req.file && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
    await client.query("ROLLBACK");
    console.error("CREATE GROUP ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to create group" });
  } finally {
    client.release();
  }
});

// 2. POST /group/:groupId/join - Request to join a group
router.post("/group/:groupId/join", authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;
    const { groupId } = req.params;

    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    // Verify group exists
    const groupResult = await pool.query(
      `SELECT id, name, avatar_url FROM conversations WHERE id = $1 AND type = 'group' LIMIT 1`,
      [groupId]
    );

    if (groupResult.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Group not found" });
    }

    const group = groupResult.rows[0];

    // Check if already an approved participant
    const partResult = await pool.query(
      `SELECT role FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2 LIMIT 1`,
      [groupId, userId]
    );

    if (partResult.rowCount > 0) {
      return res.status(400).json({ success: false, message: "You are already a member of this group" });
    }

    // Insert join request
    const reqResult = await pool.query(
      `
      INSERT INTO group_join_requests (conversation_id, user_id, status)
      VALUES ($1, $2, 'pending')
      ON CONFLICT (conversation_id, user_id) DO NOTHING
      RETURNING *
      `,
      [groupId, userId]
    );

    if (reqResult.rowCount === 0) {
      return res.status(200).json({ success: true, message: "Join request is already pending" });
    }

    // Notify admins in background
    (async () => {
      try {
        const adminsResult = await pool.query(
          `SELECT user_id FROM conversation_participants WHERE conversation_id = $1 AND role IN ('owner', 'admin')`,
          [groupId]
        );
        const userResult = await pool.query(
          `SELECT username, name, profile_image FROM users WHERE user_id = $1 LIMIT 1`,
          [userId]
        );
        const requester = userResult.rows[0] || {};
        const adminIds = adminsResult.rows.map((r) => r.user_id);

        // 1. Emit real-time socket event to all owners/admins
        emitGroupJoinRequestSocket({
          groupId,
          groupInfo: group,
          requester: {
            user_id: userId,
            username: requester.username,
            name: requester.name,
            profile_image: requester.profile_image,
          },
          request: reqResult.rows[0],
          adminIds,
        }).catch((err) => console.error("Group join socket error:", err));

        // 2. Send push notifications to all owners/admins
        for (const adminId of adminIds) {
          sendPushToUser({
            recipientId: adminId,
            title: "Group Join Request",
            body: `${requester.username || requester.name || "Someone"} requested to join ${group.name}`,
            type: "group_join_request",
            data: {
              type: "group_join_request",
              groupId,
              group_name: group.name,
              group_avatar_url: group.avatar_url || "",
              avatar_url: group.avatar_url || "",
              requesterId: userId,
              requester_name: requester.name || requester.username || "",
              requester_profile_url: requester.profile_image || "",
            },
          });
        }
      } catch (e) {
        console.error("Group join push error:", e);
      }
    })();

    return res.status(201).json({
      success: true,
      message: "Join request submitted successfully",
      request: reqResult.rows[0],
    });
  } catch (error) {
    console.error("JOIN GROUP ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to request join group" });
  }
});

// 3. GET /group/:groupId/requests - Fetch pending join requests (Admin only)
router.get("/group/:groupId/requests", authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;
    const { groupId } = req.params;

    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    // Check requester is admin/owner
    const adminCheck = await pool.query(
      `SELECT role FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2 AND role IN ('owner', 'admin') LIMIT 1`,
      [groupId, userId]
    );

    if (adminCheck.rowCount === 0) {
      return res.status(403).json({ success: false, message: "Only group admins can view join requests" });
    }

    const requestsResult = await pool.query(
      `
      SELECT
        r.id,
        r.conversation_id,
        r.user_id,
        r.status,
        r.created_at,
        u.username,
        u.name,
        u.profile_image
      FROM group_join_requests r
      JOIN users u ON u.user_id = r.user_id
      WHERE r.conversation_id = $1 AND r.status = 'pending'
      ORDER BY r.created_at ASC
      `,
      [groupId]
    );

    return res.status(200).json({
      success: true,
      requests: requestsResult.rows,
    });
  } catch (error) {
    console.error("FETCH JOIN REQUESTS ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch join requests" });
  }
});

// 4. POST /group/:groupId/requests/:targetUserId/approve - Approve join request (Admin only)
router.post("/group/:groupId/requests/:targetUserId/approve", authorization, async (req, res) => {
  const client = await pool.connect();
  try {
    const adminId = req.user?.userId;
    const { groupId, targetUserId } = req.params;

    if (!adminId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    // Verify requester is admin/owner
    const adminCheck = await client.query(
      `SELECT role FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2 AND role IN ('owner', 'admin') LIMIT 1`,
      [groupId, adminId]
    );

    if (adminCheck.rowCount === 0) {
      return res.status(403).json({ success: false, message: "Only group admins can approve requests" });
    }

    await client.query("BEGIN");

    // Check pending request
    const reqCheck = await client.query(
      `SELECT id FROM group_join_requests WHERE conversation_id = $1 AND user_id = $2 AND status = 'pending' FOR UPDATE`,
      [groupId, targetUserId]
    );

    if (reqCheck.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "No pending request found for this user" });
    }

    // Add user to conversation_participants
    await client.query(
      `
      INSERT INTO conversation_participants (conversation_id, user_id, role)
      VALUES ($1, $2, 'member')
      ON CONFLICT (conversation_id, user_id) DO NOTHING
      `,
      [groupId, targetUserId]
    );

    // Delete request from group_join_requests
    await client.query(
      `DELETE FROM group_join_requests WHERE conversation_id = $1 AND user_id = $2`,
      [groupId, targetUserId]
    );

    await client.query("COMMIT");

    // Trigger push notification to approved user & emit socket event
    (async () => {
      try {
        const groupRes = await pool.query(`SELECT name, avatar_url FROM conversations WHERE id = $1 LIMIT 1`, [groupId]);
        const group = groupRes.rows[0] || {};
        const groupName = group.name || "group";
        sendPushToUser({
          recipientId: targetUserId,
          title: "Group Request Approved",
          body: `Your request to join ${groupName} was approved!`,
          type: "group_request_approved",
          data: {
            type: "group_request_approved",
            groupId,
            group_name: groupName,
            group_avatar_url: group.avatar_url || "",
            avatar_url: group.avatar_url || "",
          },
        });
      } catch (e) {
        console.error("Approve push error:", e);
      }

      try {
        const userRes = await pool.query(
          `SELECT cp.user_id, cp.role, cp.joined_at, u.username, u.name, u.profile_image 
           FROM conversation_participants cp 
           JOIN users u ON u.user_id = cp.user_id 
           WHERE cp.conversation_id = $1 AND cp.user_id = $2 
           LIMIT 1`,
          [groupId, targetUserId]
        );
        const approvedMember = userRes.rows[0] || { user_id: targetUserId, role: "member" };
        await emitGroupMemberAcceptedSocket({
          groupId,
          user: approvedMember,
          adminId,
        });
      } catch (socketErr) {
        console.error("Approve socket error:", socketErr);
      }
    })();

    return res.status(200).json({
      success: true,
      message: "User approved and added to group",
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("APPROVE JOIN REQUEST ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to approve join request" });
  } finally {
    client.release();
  }
});

// 5. POST /group/:groupId/requests/:targetUserId/reject - Reject join request (Admin only)
router.post("/group/:groupId/requests/:targetUserId/reject", authorization, async (req, res) => {
  try {
    const adminId = req.user?.userId;
    const { groupId, targetUserId } = req.params;

    if (!adminId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    // Verify requester is admin/owner
    const adminCheck = await pool.query(
      `SELECT role FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2 AND role IN ('owner', 'admin') LIMIT 1`,
      [groupId, adminId]
    );

    if (adminCheck.rowCount === 0) {
      return res.status(403).json({ success: false, message: "Only group admins can reject requests" });
    }

    // Delete request
    const delResult = await pool.query(
      `DELETE FROM group_join_requests WHERE conversation_id = $1 AND user_id = $2 RETURNING id`,
      [groupId, targetUserId]
    );

    if (delResult.rowCount === 0) {
      return res.status(404).json({ success: false, message: "No request found to reject" });
    }

    return res.status(200).json({
      success: true,
      message: "Join request rejected successfully",
    });
  } catch (error) {
    console.error("REJECT JOIN REQUEST ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to reject join request" });
  }
});

// 6. POST /group/:groupId/leave - Leave group
router.post("/group/:groupId/leave", authorization, async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = req.user?.userId;
    const { groupId } = req.params;

    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    // Check participant
    const partCheck = await pool.query(
      `SELECT role FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2 LIMIT 1`,
      [groupId, userId]
    );

    if (partCheck.rowCount === 0) {
      return res.status(400).json({ success: false, message: "You are not a member of this group" });
    }

    const userRole = partCheck.rows[0].role;

    await client.query("BEGIN");

    // Remove user from conversation_participants
    await client.query(
      `DELETE FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2`,
      [groupId, userId]
    );

    let nextOwnerId = null;
    // If owner left, auto-promote next admin or member to owner if any remain
    if (userRole === "owner") {
      const remainingRes = await client.query(
        `SELECT user_id, role FROM conversation_participants WHERE conversation_id = $1 ORDER BY CASE WHEN role = 'admin' THEN 1 ELSE 2 END, joined_at ASC LIMIT 1`,
        [groupId]
      );

      if (remainingRes.rowCount > 0) {
        nextOwnerId = remainingRes.rows[0].user_id;
        await client.query(
          `UPDATE conversation_participants SET role = 'owner' WHERE conversation_id = $1 AND user_id = $2`,
          [groupId, nextOwnerId]
        );
      }
    }

    await client.query("COMMIT");

    // Emit real-time group_member_left socket event
    emitGroupMemberLeftSocket({
      groupId,
      leftUserId: userId,
      newOwnerId,
    }).catch((err) => console.error("Leave socket error:", err));

    return res.status(200).json({
      success: true,
      message: "Left group successfully",
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("LEAVE GROUP ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to leave group" });
  } finally {
    client.release();
  }
});

// 7. DELETE /group/:groupId/members/:targetUserId - Kick member (Admin only)
router.delete("/group/:groupId/members/:targetUserId", authorization, async (req, res) => {
  try {
    const adminId = req.user?.userId;
    const { groupId, targetUserId } = req.params;

    if (!adminId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    if (adminId === targetUserId) {
      return res.status(400).json({ success: false, message: "Cannot kick yourself. Use leave group instead." });
    }

    // Verify requester is owner or admin
    const adminCheck = await pool.query(
      `SELECT role FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2 AND role IN ('owner', 'admin') LIMIT 1`,
      [groupId, adminId]
    );

    if (adminCheck.rowCount === 0) {
      return res.status(403).json({ success: false, message: "Only group admins can remove members" });
    }

    const adminRole = adminCheck.rows[0].role;

    // Check target user role
    const targetCheck = await pool.query(
      `SELECT role FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2 LIMIT 1`,
      [groupId, targetUserId]
    );

    if (targetCheck.rowCount === 0) {
      return res.status(404).json({ success: false, message: "Target user is not a member of this group" });
    }

    const targetRole = targetCheck.rows[0].role;

    // Admin cannot kick owner
    if (targetRole === "owner") {
      return res.status(403).json({ success: false, message: "Group owner cannot be removed" });
    }

    // Admin cannot kick another admin unless requester is owner
    if (targetRole === "admin" && adminRole !== "owner") {
      return res.status(403).json({ success: false, message: "Only group owner can remove admins" });
    }

    // Delete member
    await pool.query(
      `DELETE FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2`,
      [groupId, targetUserId]
    );

    // Emit real-time group_member_removed socket event
    emitGroupMemberRemovedSocket({
      groupId,
      removedUserId: targetUserId,
      removedByUserId: adminId,
    }).catch((err) => console.error("Kick socket error:", err));

    return res.status(200).json({
      success: true,
      message: "Member removed from group successfully",
    });
  } catch (error) {
    console.error("KICK MEMBER ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to remove member from group" });
  }
});

// 8. GET /group_conversation - Return all group conversations the user is part of
router.get(["/group_conversation", "/group-conversations"], authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const result = await pool.query(
      `
      SELECT
        c.id,
        c.type,
        c.name,
        c.avatar_url,
        c.description,
        c.created_by,
        cp.role AS user_role,
        cp.joined_at,

        (
          SELECT COUNT(*)::INT 
          FROM conversation_participants 
          WHERE conversation_id = c.id
        ) AS total_members,

        CASE
          WHEN lm.id IS NOT NULL THEN
            json_build_object(
              'id', lm.id,
              'client_id', lm.client_id,
              'clientId', lm.client_id,
              'senderId', lm.sender_uid,
              'sender_uid', lm.sender_uid,
              'type', lm.type,
              'body', lm.body,
              'seq', lm.seq,
              'createdAt', lm.created_at,
              'created_at', lm.created_at
            )
          ELSE NULL
        END AS "lastMessage",

        c.last_message_at,
        COALESCE(unread.count, 0)::INT AS "unreadCount",
        c.last_seq,
        c.updated_at

      FROM conversations c

      INNER JOIN conversation_participants cp
        ON cp.conversation_id = c.id AND cp.user_id = $1

      LEFT JOIN LATERAL (
        SELECT m.id, m.client_id, m.sender_uid, m.type, m.body, m.seq, m.created_at
        FROM messages m
        WHERE m.conversation_id = c.id AND m.status = 'added'
        ORDER BY m.seq DESC LIMIT 1
      ) lm ON TRUE

      LEFT JOIN LATERAL (
        SELECT COUNT(*)::INT AS count
        FROM messages m
        WHERE m.conversation_id = c.id 
          AND m.status = 'added' 
          AND m.sender_uid <> $1 
          AND m.seq > COALESCE(cp.last_read_seq, 0)
      ) unread ON TRUE

      WHERE c.type = 'group'
      ORDER BY COALESCE(c.last_message_at, c.created_at) DESC
      `,
      [userId]
    );

    return res.status(200).json({
      success: true,
      conversations: result.rows,
    });
  } catch (error) {
    console.error("FETCH GROUP CONVERSATIONS ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch group conversations" });
  }
});

// 9. GET /group-discover - Discover groups user is NOT a member of (Paginated)
router.get("/group-discover", authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const cursor = req.query.cursor || null;
    const searchQuery = req.query.search ? `%${req.query.search.trim()}%` : null;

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

    const result = await pool.query(
      `
      SELECT
        c.id,
        c.type,
        c.name,
        c.avatar_url,
        c.description,
        c.created_by,
        c.created_at,

        (
          SELECT COUNT(*)::INT 
          FROM conversation_participants 
          WHERE conversation_id = c.id
        ) AS total_members,

        (
          SELECT status 
          FROM group_join_requests r 
          WHERE r.conversation_id = c.id AND r.user_id = $1 
          LIMIT 1
        ) AS join_request_status

      FROM conversations c

      WHERE c.type = 'group'
        AND NOT EXISTS (
          SELECT 1 
          FROM conversation_participants cp 
          WHERE cp.conversation_id = c.id AND cp.user_id = $1
        )
        AND ($2::text IS NULL OR c.name ILIKE $2)
        AND (
          $3::timestamptz IS NULL 
          OR (c.created_at, c.id) < ($3::timestamptz, $4::uuid)
        )

      ORDER BY c.created_at DESC, c.id DESC
      LIMIT $5
      `,
      [userId, searchQuery, cursorCreatedAt, cursorId, limit + 1]
    );

    const hasMore = result.rows.length > limit;
    const rawGroups = hasMore ? result.rows.slice(0, limit) : result.rows;

    const groups = rawGroups.map((g) => ({
      ...g,
      join_request_status: g.join_request_status || null,
      is_requested: g.join_request_status === "pending",
    }));

    let nextCursor = null;
    if (hasMore && groups.length > 0) {
      const lastGroup = groups[groups.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({
          createdAt: lastGroup.created_at,
          id: lastGroup.id,
        })
      ).toString("base64");
    }

    return res.status(200).json({
      success: true,
      groups,
      pagination: {
        nextCursor,
        hasMore,
      },
    });
  } catch (error) {
    console.error("DISCOVER GROUPS ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to discover groups" });
  }
});

// 10. GET /group/:groupId/members - Fetch all members in a group
router.get("/group/:groupId/members", authorization, async (req, res) => {
  try {
    const userId = req.user?.userId;
    const { groupId } = req.params;

    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    // Verify requesting user is a member of the group
    const memberCheck = await pool.query(
      `SELECT role FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2 LIMIT 1`,
      [groupId, userId]
    );

    if (memberCheck.rowCount === 0) {
      return res.status(403).json({ success: false, message: "You must be a group member to view the member list" });
    }

    const searchQuery = req.query.search ? `%${req.query.search.trim()}%` : null;

    const membersResult = await pool.query(
      `
      SELECT
        cp.user_id,
        cp.role,
        cp.joined_at,
        u.username,
        u.name,
        u.profile_image,
        u.is_verified
      FROM conversation_participants cp
      JOIN users u ON u.user_id = cp.user_id
      WHERE cp.conversation_id = $1
        AND ($2::text IS NULL OR u.username ILIKE $2 OR u.name ILIKE $2)
      ORDER BY 
        CASE 
          WHEN cp.role = 'owner' THEN 1 
          WHEN cp.role = 'admin' THEN 2 
          ELSE 3 
        END,
        cp.joined_at ASC
      `,
      [groupId, searchQuery]
    );

    return res.status(200).json({
      success: true,
      members: membersResult.rows,
    });
  } catch (error) {
    console.error("FETCH GROUP MEMBERS ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch group members" });
  }
});

module.exports = router;