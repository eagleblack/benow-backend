router.post("/send-message", authorization, async (req, res) => {
  const client = await pool.connect();

  try {
    const senderId = req.user?.userId;

    const {
      recipientId,
      inboxType,
      message,
      localConversationId
    } = req.body;
   

    // --------------------------------------------------
    // 1. Validate request
    // --------------------------------------------------

    if (!senderId) {
      return res.status(401).json({
        status: "Error",
        message: "Unauthorized",
      });
    }

    if (inboxType !== "direct") {
      return res.status(400).json({
        status: "Error",
        message: "Only direct messages are supported",
      });
    }

    if (!recipientId) {
      return res.status(400).json({
        status: "Error",
        message: "recipientId is required",
      });
    }

    if (senderId === recipientId) {
      return res.status(400).json({
        status: "Error",
        message: "You cannot send a message to yourself",
      });
    }

    if (!message) {
      return res.status(400).json({
        status: "Error",
        message: "message is required",
      });
    }

   const {
  client_id,
  type,
  body = "",
  reply_to_id = null,
  attachments = [],
} = message;

    if (!client_id) {
      return res.status(400).json({
        status: "Error",
        message: "message.client_id is required",
      });
    }
const allowedTypes = [
  "text",
  "image",
  "audio",
  "video",
  "file",
];

if (!allowedTypes.includes(type)) {
  return res.status(400).json({
    status: "Error",
    message: "Invalid message type",
  });
}

if (typeof body !== "string") {
  return res.status(400).json({
    status: "Error",
    message: "Invalid message body",
  });
}

const cleanBody = body.trim();

if (cleanBody.length > 5000) {
  return res.status(400).json({
    status: "Error",
    message: "Message is too long",
  });
}

    // --------------------------------------------------
    // 2. Start transaction
    // --------------------------------------------------

    await client.query("BEGIN");

    // --------------------------------------------------
    // 3. Make sure recipient exists
    // --------------------------------------------------

    const recipientResult = await client.query(
      `
      SELECT user_id
      FROM users
      WHERE user_id = $1
      LIMIT 1
      `,
      [recipientId]
    );

    if (recipientResult.rowCount === 0) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        status: "Error",
        message: "Recipient not found",
      });
    }

    // --------------------------------------------------
    // 4. Create deterministic DM key
    //
    // Example:
    // userA + userB
    //
    // becomes:
    // smallerUUID:largerUUID
    //
    // This prevents duplicate conversations.
    // --------------------------------------------------

    const dmKey =
      senderId < recipientId
        ? `${senderId}:${recipientId}`
        : `${recipientId}:${senderId}`;

    // --------------------------------------------------
    // 5. Find or create conversation
    // --------------------------------------------------

    await client.query(
      `
      INSERT INTO conversations (
        type,
        dm_key,
        created_by
      )
      VALUES (
        'direct',
        $1,
        $2
      )
      ON CONFLICT (dm_key)
      DO NOTHING
      `,
      [dmKey, senderId]
    );

    // --------------------------------------------------
    // 6. Lock conversation row
    //
    // IMPORTANT:
    // This guarantees two messages sent at the same time
    // get different sequential seq values.
    // --------------------------------------------------

    const conversationResult = await client.query(
      `
      SELECT
        id,
        type,
        dm_key,
        name,
        avatar_url,
        last_seq,
        last_message_id,
        last_message_at,
        created_at,
        updated_at
      FROM conversations
      WHERE dm_key = $1
      FOR UPDATE
      `,
      [dmKey]
    );

    if (conversationResult.rowCount === 0) {
      throw new Error("Failed to create/find conversation");
    }

    const conversation = conversationResult.rows[0];

    const conversationId = conversation.id;

    // --------------------------------------------------
    // 7. Make sure both users are participants
    // --------------------------------------------------

    await client.query(
      `
      INSERT INTO conversation_participants (
        conversation_id,
        user_id
      )
      VALUES
        ($1, $2),
        ($1, $3)
      ON CONFLICT (conversation_id, user_id)
      DO NOTHING
      `,
      [
        conversationId,
        senderId,
        recipientId,
      ]
    );

    // --------------------------------------------------
    // 8. IDEMPOTENCY CHECK
    //
    // Client may retry the exact same message.
    //
    // client_id is generated on the mobile app and must
    // remain the same when retrying.
    // --------------------------------------------------

    const existingMessageResult = await client.query(
      `
      SELECT
        id,
        conversation_id,
        sender_uid,
        client_id,
        type,
        body,
        reply_to_id,
        seq,
        status,
        created_at,
        updated_at,
        edited_at,
        deleted_at
      FROM messages
      WHERE conversation_id = $1
        AND sender_uid = $2
        AND client_id = $3
      LIMIT 1
      `,
      [
        conversationId,
        senderId,
        client_id,
      ]
    );

    if (existingMessageResult.rowCount > 0) {
      const existingMessage = existingMessageResult.rows[0];

      await client.query("COMMIT");

      return res.status(200).json({
  status: "Success",
  duplicate: true,

  localConversationId: localConversationId || null,

  conversation: {
    id: conversation.id,
    type: conversation.type,
    dm_key: conversation.dm_key,
    name: conversation.name,
    avatar_url: conversation.avatar_url,
  },

  message: {
    ...existingMessage,
    attachments: [],
    reply: null,
  },
});
    }

    // --------------------------------------------------
    // 9. Generate next message sequence
    // --------------------------------------------------

    const seqResult = await client.query(
      `
      UPDATE conversations
      SET last_seq = last_seq + 1
      WHERE id = $1
      RETURNING last_seq
      `,
      [conversationId]
    );

    const seq = seqResult.rows[0].last_seq;

    // --------------------------------------------------
    // 10. Insert message
    //
    // Do NOT trust:
    // - id
    // - conversation_id
    // - seq
    // - status
    // - created_at
    //
    // These are server/database fields.
    // --------------------------------------------------

    const messageResult = await client.query(
      `
      INSERT INTO messages (
        conversation_id,
        sender_uid,
        client_id,
        type,
        body,
        reply_to_id,
        seq,
        status
      )
      VALUES (
        $1,
        $2,
        $3,
        'text',
        $4,
        $5,
        $6,
        'added'
      )
      RETURNING
        id,
        conversation_id,
        sender_uid,
        client_id,
        type,
        body,
        reply_to_id,
        seq,
        status,
        created_at,
        updated_at,
        edited_at,
        deleted_at
      `,
      [
        conversationId,
        senderId,
        client_id,
        cleanBody,
        reply_to_id,
        seq,
      ]
    );

    const savedMessage = messageResult.rows[0];
// --------------------------------------------------
// 11. Mark sender as having read their own message
// --------------------------------------------------

await client.query(
  `
  UPDATE conversation_participants
  SET last_read_seq = GREATEST(last_read_seq, $1)
  WHERE conversation_id = $2
    AND user_id = $3
  `,
  [
    savedMessage.seq,
    conversationId,
    senderId,
  ]
);
    // --------------------------------------------------
    // 11. Update conversation preview
    // --------------------------------------------------

    await client.query(
      `
      UPDATE conversations
      SET
        last_message_id = $1,
        last_message_at = $2
      WHERE id = $3
      `,
      [
        savedMessage.id,
        savedMessage.created_at,
        conversationId,
      ]
    );

    // --------------------------------------------------
    // 12. Commit
    // --------------------------------------------------

    await client.query("COMMIT");

    // --------------------------------------------------
    // 13. Return canonical server objects
    // --------------------------------------------------

   return res.status(201).json({
  status: "Success",
  duplicate: false,

  localConversationId: localConversationId || null,

  conversation: {
    id: conversation.id,
    type: conversation.type,
    dm_key: conversation.dm_key,
    name: conversation.name,
    avatar_url: conversation.avatar_url,
  },

  message: {
    ...savedMessage,
    attachments: [],
    reply: null,
  },
});

  } catch (error) {
    await client.query("ROLLBACK");

    console.error("SEND MESSAGE ERROR:", error);

    // PostgreSQL unique violation
    if (error.code === "23505") {
      return res.status(409).json({
        status: "Error",
        message: "Message already exists",
      });
    }

    return res.status(500).json({
      status: "Error",
      message: "Failed to send message",
    });

  } finally {
    client.release();
  }
});