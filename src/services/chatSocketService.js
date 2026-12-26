const { getIO } = require("../socket/socket");
const pool = require("../config/db");

/**
 * Emit real-time new message socket event for 1-on-1 Direct Messages
 */
const emitNewMessageSocket = ({
  recipientId,
  senderId,
  conversationId,
  savedMessage,
  savedAttachments = [],
  senderInfo = {},
  recipientInfo = {},
  localConversationId = null,
}) => {
  try {
    const io = getIO();
    const chatNamespace = io.of("/chat");

    // 2. Format User Payload for both sides
    const senderPayload = {
      id: senderInfo.user_id || senderId,
      username: senderInfo.username || "",
      name: senderInfo.name || senderInfo.username || "",
      profileUrl: senderInfo.profile_image || "",
      profile_image: senderInfo.profile_image || "",
      is_verified: Boolean(senderInfo.is_verified),
    };

    const recipientPayload = {
      id: recipientInfo.user_id || recipientId,
      username: recipientInfo.username || "",
      name: recipientInfo.name || recipientInfo.username || "",
      profileUrl: recipientInfo.profile_image || "",
      profile_image: recipientInfo.profile_image || "",
      is_verified: Boolean(recipientInfo.is_verified),
    };

    // 1. Format Message for Client
    const formattedMessage = {
      ...savedMessage,
      conversationId: conversationId,
      conversation_id: conversationId,
      senderId: senderId,
      sender_uid: senderId,
      clientId: savedMessage.client_id,
      client_id: savedMessage.client_id,
      replyToId: savedMessage.reply_to_id,
      reply_to_id: savedMessage.reply_to_id,
      createdAt: savedMessage.created_at,
      created_at: savedMessage.created_at,
      userData: senderPayload,
      sender: senderPayload,
      attachments: savedAttachments,
      reply: null,
    };

    // 3. Shared Last Message Preview
    const lastMessagePreview = {
      id: savedMessage.id,
      client_id: savedMessage.client_id,
      senderId: senderId,
      type: savedMessage.type,
      body: savedMessage.body,
      seq: savedMessage.seq,
      createdAt: savedMessage.created_at,
    };

    // 4. Socket Payload for RECIPIENT (other_user IS the Sender)
    const recipientSocketPayload = {
      localConversationId: null,
      conversationId: conversationId,
      sender: senderPayload,
      message: formattedMessage,
      conversation: {
        id: conversationId,
        type: "direct",
        name: null,
        avatar_url: null,
        other_user: senderPayload,
        lastMessage: lastMessagePreview,
        last_message_at: savedMessage.created_at,
        unreadCount: 1,
        last_message_id: savedMessage.id,
        last_seq: savedMessage.seq,
        updated_at: savedMessage.created_at,
      },
    };

    // 5. Socket Payload for SENDER (other_user IS the Recipient)
    const senderSocketPayload = {
      localConversationId: localConversationId || null,
      conversationId: conversationId,
      sender: senderPayload,
      message: formattedMessage,
      conversation: {
        id: conversationId,
        type: "direct",
        name: null,
        avatar_url: null,
        other_user: recipientPayload,
        lastMessage: lastMessagePreview,
        last_message_at: savedMessage.created_at,
        unreadCount: 0,
        last_message_id: savedMessage.id,
        last_seq: savedMessage.seq,
        updated_at: savedMessage.created_at,
      },
    };

    // 6. Emit targeted payloads to respective rooms
    chatNamespace.to(`user:${recipientId}`).emit("new_message", recipientSocketPayload);
    chatNamespace.to(`user:${senderId}`).emit("new_message", senderSocketPayload);

    console.log(`[Socket] 📡 Emitted targeted 'new_message' to user:${recipientId} and user:${senderId}`);
  } catch (error) {
    console.error("[Socket] ❌ Error emitting new_message event:", error);
  }
};

/**
 * Emit real-time group message socket event (Event Name: 'new_group_message')
 */
const emitGroupMessageSocket = async ({
  groupId,
  senderId,
  savedMessage,
  savedAttachments = [],
  senderInfo = {},
  groupInfo = {},
  localConversationId = null,
}) => {
  try {
    const io = getIO();
    const chatNamespace = io.of("/chat");

    // 2. Format Sender Payload
    const senderPayload = {
      id: senderInfo.user_id || senderId,
      username: senderInfo.username || "",
      name: senderInfo.name || senderInfo.username || "",
      profileUrl: senderInfo.profile_image || "",
      profile_image: senderInfo.profile_image || "",
    };

    // 1. Format Message for Client
    const formattedMessage = {
      ...savedMessage,
      conversationId: groupId,
      conversation_id: groupId,
      senderId: senderId,
      sender_uid: senderId,
      clientId: savedMessage.client_id,
      client_id: savedMessage.client_id,
      replyToId: savedMessage.reply_to_id,
      reply_to_id: savedMessage.reply_to_id,
      createdAt: savedMessage.created_at,
      created_at: savedMessage.created_at,
      userData: senderPayload,
      sender: senderPayload,
      attachments: savedAttachments,
      reply: null,
    };

    // 3. Emit to Active Group Chat Room (conversation:${groupId})
    chatNamespace.to(`conversation:${groupId}`).emit("new_group_message", {
      conversationId: groupId,
      sender: senderPayload,
      message: formattedMessage,
      group: {
        id: groupId,
        name: groupInfo.name || "",
        avatar_url: groupInfo.avatar_url || null,
      },
    });

    // 4. Emit to each group member's personal room for Inbox List sync
    const membersRes = await pool.query(
      `SELECT user_id FROM conversation_participants WHERE conversation_id = $1`,
      [groupId]
    );

    for (const row of membersRes.rows) {
      const memberId = row.user_id;
      const isSender = memberId == senderId;

      chatNamespace.to(`user:${memberId}`).emit("new_group_message", {
        localConversationId: isSender ? localConversationId : null,
        conversationId: groupId,
        sender: senderPayload,
        message: formattedMessage,
        conversation: {
          id: groupId,
          type: "group",
          name: groupInfo.name || "",
          avatar_url: groupInfo.avatar_url || null,
          lastMessage: {
            id: savedMessage.id,
            client_id: savedMessage.client_id,
            senderId: senderId,
            type: savedMessage.type,
            body: savedMessage.body,
            seq: savedMessage.seq,
            createdAt: savedMessage.created_at,
          },
          last_message_at: savedMessage.created_at,
          unreadCount: isSender ? 0 : 1,
          last_message_id: savedMessage.id,
          last_seq: savedMessage.seq,
          updated_at: savedMessage.created_at,
        },
      });
    }

    console.log(`[Socket] 📡 Emitted 'new_group_message' for groupId: ${groupId}`);
  } catch (error) {
    console.error("[Socket] ❌ Error emitting new_group_message event:", error);
  }
};

/**
 * Emit socket event when a user's join request is approved/accepted
 */
const emitGroupMemberAcceptedSocket = async ({ groupId, user, adminId }) => {
  try {
    const io = getIO();
    const chatNamespace = io.of("/chat");

    // Fetch updated total member count and group details
    const countRes = await pool.query(
      `SELECT COUNT(*)::INT AS total_members FROM conversation_participants WHERE conversation_id = $1`,
      [groupId]
    );
    const totalMembers = countRes.rows[0]?.total_members || 1;

    const groupRes = await pool.query(
      `SELECT id, name, avatar_url, description FROM conversations WHERE id = $1 LIMIT 1`,
      [groupId]
    );
    const groupInfo = groupRes.rows[0] || {};

    const payload = {
      groupId,
      conversationId: groupId,
      member: {
        user_id: user.user_id,
        username: user.username || "",
        name: user.name || "",
        profile_image: user.profile_image || "",
        role: user.role || "member",
        joined_at: user.joined_at || new Date().toISOString(),
      },
      memberCount: totalMembers,
      total_members: totalMembers,
      conversation: {
        id: groupId,
        name: groupInfo.name || "",
        avatar_url: groupInfo.avatar_url || null,
        description: groupInfo.description || "",
        total_members: totalMembers,
      },
      approvedBy: adminId,
    };

    // 1. Emit to active group conversation screen
    chatNamespace.to(`conversation:${groupId}`).emit("group_member_accepted", payload);

    // 2. Emit to the accepted user's personal room so their UI updates immediately
    chatNamespace.to(`user:${user.user_id}`).emit("group_member_accepted", payload);

    console.log(`[Socket] 📡 Emitted 'group_member_accepted' for user: ${user.user_id} in group: ${groupId}`);
  } catch (error) {
    console.error("[Socket] ❌ Error emitting group_member_accepted event:", error);
  }
};

/**
 * Emit socket event when a member is removed (kicked) by an admin
 */
const emitGroupMemberRemovedSocket = async ({ groupId, removedUserId, removedByUserId }) => {
  try {
    const io = getIO();
    const chatNamespace = io.of("/chat");

    const countRes = await pool.query(
      `SELECT COUNT(*)::INT AS total_members FROM conversation_participants WHERE conversation_id = $1`,
      [groupId]
    );
    const totalMembers = countRes.rows[0]?.total_members || 0;

    const payload = {
      groupId,
      conversationId: groupId,
      removedUserId,
      removedByUserId,
      memberCount: totalMembers,
      total_members: totalMembers,
    };

    // 1. Emit to active group screen
    chatNamespace.to(`conversation:${groupId}`).emit("group_member_removed", payload);

    // 2. Emit to removed user's personal room so their client can eject from chat and update inbox
    chatNamespace.to(`user:${removedUserId}`).emit("group_member_removed", payload);

    console.log(`[Socket] 📡 Emitted 'group_member_removed' for user: ${removedUserId} from group: ${groupId}`);
  } catch (error) {
    console.error("[Socket] ❌ Error emitting group_member_removed event:", error);
  }
};

/**
 * Emit socket event when a member voluntarily leaves the group
 */
const emitGroupMemberLeftSocket = async ({ groupId, leftUserId, newOwnerId = null }) => {
  try {
    const io = getIO();
    const chatNamespace = io.of("/chat");

    const countRes = await pool.query(
      `SELECT COUNT(*)::INT AS total_members FROM conversation_participants WHERE conversation_id = $1`,
      [groupId]
    );
    const totalMembers = countRes.rows[0]?.total_members || 0;

    const payload = {
      groupId,
      conversationId: groupId,
      leftUserId,
      newOwnerId,
      memberCount: totalMembers,
      total_members: totalMembers,
    };

    // 1. Emit to active group screen
    chatNamespace.to(`conversation:${groupId}`).emit("group_member_left", payload);

    // 2. Emit to user's personal room so their other active tabs or devices update
    chatNamespace.to(`user:${leftUserId}`).emit("group_member_left", payload);

    console.log(`[Socket] 📡 Emitted 'group_member_left' for user: ${leftUserId} from group: ${groupId}`);
  } catch (error) {
    console.error("[Socket] ❌ Error emitting group_member_left event:", error);
  }
};

/**
 * Emit socket event when a new user requests to join a group
 * Emits 'new_group_join_request' to each owner/admin's personal room (user:<adminId>)
 */
const emitGroupJoinRequestSocket = async ({
  groupId,
  groupInfo = {},
  requester = {},
  request = {},
  adminIds = [],
}) => {
  try {
    const io = getIO();
    const chatNamespace = io.of("/chat");

    const payload = {
      type: "group_join_request",
      groupId,
      conversationId: groupId,
      group: {
        id: groupId,
        name: groupInfo.name || "",
        avatar_url: groupInfo.avatar_url || null,
      },
      requester: {
        user_id: requester.user_id,
        username: requester.username || "",
        name: requester.name || requester.username || "",
        profile_image: requester.profile_image || "",
      },
      request: {
        id: request.id,
        status: request.status || "pending",
        created_at: request.created_at || new Date().toISOString(),
      },
      createdAt: request.created_at || new Date().toISOString(),
    };

    for (const adminId of adminIds) {
      chatNamespace.to(`user:${adminId}`).emit("new_group_join_request", payload);
      try {
        io.to(`user:${adminId}`).emit("new_group_join_request", payload);
      } catch {}
    }

    console.log(`[Socket] 📡 Emitted 'new_group_join_request' for group ${groupId} to admins:`, adminIds);
  } catch (error) {
    console.error("[Socket] ❌ Error emitting new_group_join_request event:", error);
  }
};

module.exports = {
  emitNewMessageSocket,
  emitGroupMessageSocket,
  emitGroupMemberAcceptedSocket,
  emitGroupMemberRemovedSocket,
  emitGroupMemberLeftSocket,
  emitGroupJoinRequestSocket,
};


