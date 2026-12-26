const express = require("express");
const {
  PutObjectCommand,
  GetObjectCommand,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const crypto = require("crypto");

const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");
const s3 = require("../utils/s3");
const { sendPushToUser, sendGroupPushNotification } = require("../services/pushNotificationService");
const { emitNewMessageSocket, emitGroupMessageSocket } = require("../services/chatSocketService");

const BUCKET_NAME = process.env.AWS_S3_BUCKET;
const AWS_REGION = process.env.AWS_REGION;

const MAX_IMAGE_SIZE = 10 * 1024 * 1024; // 10 MB
const MAX_VIDEO_SIZE = 100 * 1024 * 1024; // 100 MB
const ALLOWED_TYPES = {
  image: [
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/heic",
  ],

  video: [
    "video/mp4",
    "video/quicktime",
    "video/webm",
  ],

  audio: [
    "audio/mpeg",
    "audio/mp4",
    "audio/wav",
    "audio/aac",
  ],
};


function getExtensionFromMime(mimeType) {
  const extensions = {
    // Images
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/heic": "heic",
    "image/heif": "heif",

    // Videos
    "video/mp4": "mp4",
    "video/quicktime": "mov",
    "video/webm": "webm",

    // Audio
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/x-m4a": "m4a",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/aac": "aac",
    "audio/ogg": "ogg",
    "audio/webm": "webm",

    // Common files
    "application/pdf": "pdf",
    "text/plain": "txt",
    "application/zip": "zip",
    "application/json": "json",
  };

  return extensions[mimeType?.toLowerCase()] || "bin";
}
router.post("/send-message", authorization, async (req, res) => {
  const client = await pool.connect();
  let inTransaction = false;

  try {
    const senderId = req.user?.userId;
    console.log("[send-message] Incoming request body:", JSON.stringify(req.body, null, 2));

    const { recipientId, inboxType, message, localConversationId, conversationId: reqConversationId } = req.body || {};

    // Helper for error responses with logging
    const respondWithError = (statusCode, messageStr) => {
      console.error(`[send-message ERROR ${statusCode}] ${messageStr}`);
      return res.status(statusCode).json({ status: "Error", message: messageStr });
    };

    // =========================================================
    // 1. BASIC VALIDATION
    // =========================================================
    if (!senderId) return respondWithError(401, "Unauthorized");
    if (!["direct", "group"].includes(inboxType)) {
      return respondWithError(400, `inboxType must be 'direct' or 'group' (received: ${inboxType})`);
    }

    if (inboxType === "direct") {
      if (!recipientId) return respondWithError(400, "recipientId is required for direct messages");
      if (senderId === recipientId) return respondWithError(400, "You cannot send a message to yourself");
    } else if (inboxType === "group") {
      if (!reqConversationId && !req.body.conversationId) {
        return respondWithError(400, "conversationId is required for group messages");
      }
    }

    if (!message || typeof message !== "object") return respondWithError(400, "message object is required");

    // =========================================================
    // 2. MESSAGE VALIDATION
    // =========================================================
    const { client_id, type, body = "", reply_to_id = null, attachments = [] } = message;
    const allowedTypes = ["text", "image", "audio", "video", "file"];
    const mediaTypes = ["image", "audio", "video", "file"];

    if (!client_id || typeof client_id !== "string") return respondWithError(400, "message.client_id is required");
    if (!allowedTypes.includes(type)) return respondWithError(400, `Invalid message type: '${type}'`);
    if (typeof body !== "string") return respondWithError(400, "Invalid message body (must be string)");
    if (!Array.isArray(attachments)) return respondWithError(400, "attachments must be an array");

    const cleanBody = body.trim();
    if (cleanBody.length > 5000) return respondWithError(400, "Message is too long (> 5000 chars)");

    // =========================================================
    // 3. TEXT / MEDIA RULES
    // =========================================================
    if (type === "text") {
      if (!cleanBody) return respondWithError(400, "Text message body cannot be empty");
      if (attachments.length > 0) return respondWithError(400, "Text messages cannot contain attachments");
    }

    if (mediaTypes.includes(type) && attachments.length === 0) {
      return respondWithError(400, "Media messages require at least one attachment");
    }

    // =========================================================
    // 4. ATTACHMENT VALIDATION
    // =========================================================
    const validatedAttachments = [];
    if (mediaTypes.includes(type)) {
      const expectedPrefix = `users/${senderId}/chat-media/`;

      for (const att of attachments) {
        if (!att || typeof att !== "object") return respondWithError(400, "Invalid attachment object");
        if (!att.client_id || typeof att.client_id !== "string") return respondWithError(400, "attachment.client_id is required");
        if (att.kind !== type) return respondWithError(400, `Message type ('${type}') does not match attachment kind ('${att.kind}')`);
        if (!att.storage_key || typeof att.storage_key !== "string") return respondWithError(400, "attachment.storage_key is required");

        if (!att.storage_key.startsWith(expectedPrefix)) {
          return respondWithError(403, `Invalid attachment storage key: '${att.storage_key}' (expected prefix: '${expectedPrefix}')`);
        }

        const mediaUrl = `https://${BUCKET_NAME}.s3.${AWS_REGION}.amazonaws.com/${att.storage_key}`;
        const thumbnailUrl = att.thumbnail_key
          ? `https://${BUCKET_NAME}.s3.${AWS_REGION}.amazonaws.com/${att.thumbnail_key}`
          : null;

        validatedAttachments.push({
          client_id: att.client_id,
          kind: att.kind,
          storage_key: att.storage_key,
          media_url: mediaUrl,
          thumbnail_key: att.thumbnail_key || null,
          thumbnail_url: thumbnailUrl,
          mime_type: att.mime_type || null,
          size_bytes: Number.isFinite(att.size_bytes) && att.size_bytes >= 0 ? att.size_bytes : null,
          duration_ms: Number.isInteger(att.duration_ms) && att.duration_ms >= 0 ? att.duration_ms : null,
          width: Number.isInteger(att.width) && att.width >= 0 ? att.width : null,
          height: Number.isInteger(att.height) && att.height >= 0 ? att.height : null,
          waveform: att.waveform || null,
        });
      }
    }

    // =========================================================
    // 5. START TRANSACTION & RESOLVE CONVERSATION
    // =========================================================
    await client.query("BEGIN");
    inTransaction = true;

    let conversationId = null;
    let targetConversation = null;
    let groupInfo = null;

    if (inboxType === "direct") {
      // Verify Recipient
      const recipientResult = await client.query(`SELECT user_id FROM users WHERE user_id = $1 LIMIT 1`, [recipientId]);
      if (recipientResult.rowCount === 0) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return respondWithError(404, `Recipient user not found: ${recipientId}`);
      }

      const dmKey = senderId < recipientId ? `${senderId}:${recipientId}` : `${recipientId}:${senderId}`;

      const convResult = await client.query(
        `
        INSERT INTO conversations (type, dm_key, created_by)
        VALUES ('direct', $1, $2)
        ON CONFLICT (dm_key) DO UPDATE SET updated_at = NOW()
        RETURNING *
        `,
        [dmKey, senderId]
      );

      targetConversation = convResult.rows[0];
      conversationId = targetConversation.id;

      // Ensure Participants
      await client.query(
        `
        INSERT INTO conversation_participants (conversation_id, user_id)
        VALUES ($1, $2), ($1, $3)
        ON CONFLICT (conversation_id, user_id) DO NOTHING
        `,
        [conversationId, senderId, recipientId]
      );
    } else if (inboxType === "group") {
      conversationId = reqConversationId || req.body.conversationId;

      // Check group exists
      const groupCheck = await client.query(
        `SELECT id, name, avatar_url, type FROM conversations WHERE id = $1 AND type = 'group' LIMIT 1`,
        [conversationId]
      );

      if (groupCheck.rowCount === 0) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return respondWithError(404, `Group conversation not found: ${conversationId}`);
      }

      groupInfo = groupCheck.rows[0];
      targetConversation = groupInfo;

      // Check membership
      const memberCheck = await client.query(
        `SELECT role FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2 LIMIT 1`,
        [conversationId, senderId]
      );

      if (memberCheck.rowCount === 0) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return respondWithError(403, `User ${senderId} is not a member of group ${conversationId}`);
      }
    }

    // Fetch sender profile details to attach to message response
    const senderUserResult = await client.query(
      `SELECT user_id, username, name, profile_image, is_verified FROM users WHERE user_id = $1 LIMIT 1`,
      [senderId]
    );
    const senderUserInfo = senderUserResult.rows[0] || {};
    const senderPayload = {
      id: senderUserInfo.user_id || senderId,
      username: senderUserInfo.username || "",
      name: senderUserInfo.name || senderUserInfo.username || "",
      profileUrl: senderUserInfo.profile_image || "",
      profile_image: senderUserInfo.profile_image || "",
      is_verified: Boolean(senderUserInfo.is_verified),
    };

    const formatMessageResponse = (msg, atts = []) => ({
      ...msg,
      conversationId: msg.conversation_id,
      conversation_id: msg.conversation_id,
      senderId: msg.sender_uid,
      sender_uid: msg.sender_uid,
      clientId: msg.client_id,
      client_id: msg.client_id,
      replyToId: msg.reply_to_id,
      reply_to_id: msg.reply_to_id,
      createdAt: msg.created_at,
      created_at: msg.created_at,
      userData: senderPayload,
      sender: senderPayload,
      attachments: atts,
      reply: null,
    });

    // =========================================================
    // 7. IDEMPOTENCY CHECK
    // =========================================================
    const existingMessageResult = await client.query(
      `
      SELECT id, conversation_id, sender_uid, client_id, type, body, reply_to_id, seq, status, created_at, updated_at, edited_at, deleted_at
      FROM messages
      WHERE conversation_id = $1 AND sender_uid = $2 AND client_id = $3
      LIMIT 1
      `,
      [conversationId, senderId, client_id]
    );

    if (existingMessageResult.rowCount > 0) {
      const existingMessage = existingMessageResult.rows[0];

      const attachmentsResult = await client.query(
        `
        SELECT id, client_id, kind, storage_key, media_url, thumbnail_key, thumbnail_url, mime_type, size_bytes, duration_ms, width, height, waveform, status, created_at
        FROM message_attachments
        WHERE message_id = $1
        ORDER BY created_at ASC
        `,
        [existingMessage.id]
      );

      await client.query("COMMIT");
      inTransaction = false;

      return res.status(200).json({
        status: "Success",
        duplicate: true,
        localConversationId: localConversationId || null,
        conversation: targetConversation,
        message: formatMessageResponse(existingMessage, attachmentsResult.rows),
      });
    }

    // =========================================================
    // 8. VALIDATE REPLY
    // =========================================================
    if (reply_to_id) {
      const replyCheck = await client.query(
        `SELECT id FROM messages WHERE id = $1 AND conversation_id = $2 LIMIT 1`,
        [reply_to_id, conversationId]
      );

      if (replyCheck.rowCount === 0) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return respondWithError(400, `Target reply message (${reply_to_id}) does not exist in conversation ${conversationId}`);
      }
    }

    // =========================================================
    // 9. ATOMIC SEQUENCE INCREMENT & MESSAGE INSERT
    // =========================================================
    const seqResult = await client.query(
      `UPDATE conversations SET last_seq = last_seq + 1 WHERE id = $1 RETURNING last_seq`,
      [conversationId]
    );
    const seq = seqResult.rows[0].last_seq;

    const messageResult = await client.query(
      `
      INSERT INTO messages (conversation_id, sender_uid, client_id, type, body, reply_to_id, seq, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'added')
      RETURNING id, conversation_id, sender_uid, client_id, type, body, reply_to_id, seq, status, created_at, updated_at, edited_at, deleted_at
      `,
      [conversationId, senderId, client_id, type, cleanBody || null, reply_to_id, seq]
    );

    const savedMessage = messageResult.rows[0];

    // =========================================================
    // 10. BATCH INSERT ATTACHMENTS (INCLUDES THUMBNAIL_URL)
    // =========================================================
    let savedAttachments = [];

    if (validatedAttachments.length > 0) {
      const attValues = [];
      const queryParams = [];
      let paramIdx = 1;

      for (const att of validatedAttachments) {
        attValues.push(
          `($${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, 'uploaded')`
        );

        queryParams.push(
          savedMessage.id,
          att.client_id,
          att.kind,
          att.storage_key,
          att.media_url,
          att.thumbnail_key,
          att.thumbnail_url,
          att.mime_type,
          att.size_bytes,
          att.duration_ms,
          att.width,
          att.height,
          att.waveform
        );
      }

      const batchAttResult = await client.query(
        `
        INSERT INTO message_attachments (
          message_id, client_id, kind, storage_key, media_url, thumbnail_key, thumbnail_url,
          mime_type, size_bytes, duration_ms, width, height, waveform, status
        )
        VALUES ${attValues.join(", ")}
        RETURNING id, client_id, kind, storage_key, media_url, thumbnail_key, thumbnail_url,
                  mime_type, size_bytes, duration_ms, width, height, waveform, status, created_at
        `,
        queryParams
      );

      savedAttachments = batchAttResult.rows;
    }

    // =========================================================
    // 11. UPDATE CONVERSATION PREVIEW & SENDER READ STATE
    // =========================================================
    const updatedConvResult = await client.query(
      `
      UPDATE conversations
      SET last_message_id = $1, last_message_at = $2
      WHERE id = $3
      RETURNING *
      `,
      [savedMessage.id, savedMessage.created_at, conversationId]
    );

    await client.query(
      `
      UPDATE conversation_participants
      SET last_read_seq = GREATEST(last_read_seq, $1), last_read_at = NOW()
      WHERE conversation_id = $2 AND user_id = $3
      `,
      [savedMessage.seq, conversationId, senderId]
    );

    // =========================================================
    // 12. COMMIT & RETURN CANONICAL RESPONSE
    // =========================================================
    await client.query("COMMIT");
    inTransaction = false;

    // Trigger background Socket emission and Push Notification
    (async () => {
      try {
        if (inboxType === "direct") {
          const usersResult = await pool.query(
            `SELECT user_id, username, name, profile_image, is_verified FROM users WHERE user_id IN ($1, $2)`,
            [senderId, recipientId]
          );
          const senderInfo = usersResult.rows.find((u) => u.user_id == senderId) || {};
          const recipientInfo = usersResult.rows.find((u) => u.user_id == recipientId) || {};

          // 1. Emit Socket Event for Direct Message
          emitNewMessageSocket({
            recipientId,
            senderId,
            conversationId,
            savedMessage,
            savedAttachments,
            senderInfo,
            recipientInfo,
            localConversationId,
          });

          // 2. Trigger Push Notification for Direct Message
          let notificationBody = savedMessage.body || "";
          if (savedMessage.type === "image") {
            notificationBody = savedMessage.body
              ? `Sent an image: ${savedMessage.body}`
              : "Sent an image";
          }

          sendPushToUser({
            recipientId,
            title: senderInfo.name || senderInfo.username || "New Message",
            body: notificationBody,
            type: "chat-message",
            data: {
              sender_id: senderId,
              username: senderInfo.username || "",
              name: senderInfo.name || "",
              profile_url: senderInfo.profile_image || "",
              message_seq: savedMessage.seq,
              conversation_id: conversationId,
              message_id: savedMessage.id,
              msg_type: savedMessage.type,
            },
          });
        } else if (inboxType === "group") {
          const senderResult = await pool.query(
            `SELECT user_id, username, name, profile_image FROM users WHERE user_id = $1`,
            [senderId]
          );
          const senderInfo = senderResult.rows[0] || {};

          // 1. Emit Socket Event for Group Message
          if (typeof emitGroupMessageSocket === "function") {
            emitGroupMessageSocket({
              groupId: conversationId,
              senderId,
              savedMessage,
              savedAttachments,
              senderInfo,
              groupInfo,
              localConversationId,
            });
          } else {
            console.error("[Post-Commit Broadcast] ⚠️ emitGroupMessageSocket is not a function. Please deploy updated src/services/chatSocketService.js and restart PM2 (pm2 restart benow-ap).");
          }

          // 2. Trigger Push Notification for Group Members
          if (typeof sendGroupPushNotification === "function") {
            sendGroupPushNotification({
              groupId: conversationId,
              senderId,
              senderName: senderInfo.name || senderInfo.username || "Group Member",
              groupName: groupInfo.name || "Group Chat",
              groupAvatarUrl: groupInfo.avatar_url || "",
              messageText: savedMessage.body || "",
              messageType: savedMessage.type,
              seq: savedMessage.seq,
            });
          } else {
            console.error("[Post-Commit Broadcast] ⚠️ sendGroupPushNotification is not a function. Please deploy updated src/services/pushNotificationService.js and restart PM2.");
          }
        }
      } catch (pushErr) {
        console.error("[Post-Commit Broadcast] Trigger error:", pushErr);
      }
    })();

    return res.status(201).json({
      status: "Success",
      duplicate: false,
      localConversationId: localConversationId || null,
      conversation: updatedConvResult.rows[0],
      message: formatMessageResponse(savedMessage, savedAttachments),
    });
  } catch (error) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("ROLLBACK ERROR:", rollbackError);
      }
    }

    console.error("SEND MESSAGE ERROR:", error);
    return res.status(500).json({ status: "Error", message: "Failed to send message" });
  } finally {
    client.release();
  }
});

router.post("/upload-init", authorization, async (req, res) => {
  const userId = req.user?.userId;

  const {
    type,
    mimeType,
    sizeBytes,
    width,
    height,
    durationMs,
  } = req.body;

  if (!userId) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized",
    });
  }

  if (!type || !mimeType || sizeBytes == null) {
    return res.status(400).json({
      success: false,
      message: "type, mimeType and sizeBytes are required",
    });
  }

  if (!ALLOWED_TYPES[type]) {
    return res.status(400).json({
      success: false,
      message: "Unsupported media type",
    });
  }

  if (!ALLOWED_TYPES[type].includes(mimeType)) {
    return res.status(400).json({
      success: false,
      message: "Unsupported MIME type",
    });
  }

  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) {
    return res.status(400).json({
      success: false,
      message: "Invalid sizeBytes",
    });
  }

  const maxSize =
    type === "video"
      ? MAX_VIDEO_SIZE
      : MAX_IMAGE_SIZE;

  if (sizeBytes > maxSize) {
    return res.status(413).json({
      success: false,
      message: "File is too large",
    });
  }

  const mediaId = crypto.randomUUID();
  const extension = getExtensionFromMime(mimeType);

  const objectKey =
    `users/${userId}/chat-media/${mediaId}.${extension}`;

  try {
    const command = new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: objectKey,
      ContentType: mimeType,
    });

    const uploadUrl = await getSignedUrl(
      s3,
      command,
      {
        expiresIn: 15 * 60,
      }
    );

    return res.status(200).json({
      success: true,
      uploadUrl,
      storageKey: objectKey,
      media: {
        id: mediaId,
        type,
        mimeType,
        sizeBytes,
        width: width ?? null,
        height: height ?? null,
        durationMs: durationMs ?? null,
      },
      expiresIn: 900,
    });
  } catch (error) {
    console.error(
      "MEDIA UPLOAD INIT ERROR:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Failed to initialize upload",
    });
  }
});

module.exports = router;