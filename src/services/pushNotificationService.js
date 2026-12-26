const admin = require("../firebase");
const pool = require("../config/db");

/**
 * Delete invalid / unregistered FCM push tokens from the devices table
 * @param {string[]} invalidTokens
 */
const removeInvalidTokens = async (invalidTokens) => {
  if (!invalidTokens || invalidTokens.length === 0) return;

  try {
    await pool.query(
      `DELETE FROM devices WHERE push_token = ANY($1::text[])`,
      [invalidTokens]
    );
    console.log(`[Push Notification] Removed ${invalidTokens.length} stale push token(s).`);
  } catch (error) {
    console.error("[Push Notification] Failed to remove stale tokens:", error);
  }
};

/**
 * Send push notification to all connected devices belonging to a given user
 * @param {Object} params
 * @param {string|number} params.recipientId - User ID of the recipient
 * @param {string} params.title - Title of the push notification
 * @param {string} params.body - Content body of the push notification
 * @param {Object} [params.data] - Custom data payload (e.g. conversationId, type, senderId)
 */
const sendPushToUser = async ({ recipientId, title, body, type = "chat-message", data = {} }) => {
  try {
    console.log(`[Push Notification] 🚀 Attempting to send push notification to recipientId: ${recipientId}`);

    // 1. Query all registered push tokens for recipient
    const result = await pool.query(
      `SELECT push_token FROM devices WHERE user_id = $1 AND push_token IS NOT NULL AND push_token != ''`,
      [recipientId]
    );

    if (result.rowCount === 0) {
      console.log(`[Push Notification] ⚠️ No active tokens found in 'devices' table for user_id: ${recipientId}`);
      return;
    }

    const tokens = result.rows.map((row) => row.push_token);
    console.log(`[Push Notification] 📱 Found ${tokens.length} token(s) for user_id: ${recipientId}`);

    // 2. Include 'type' alongside your custom data payload
    const rawData = {
      ...data,
      type, // e.g. "chat-message", "follow", "like"
      title: title || "New Notification",
      body: body || "",
    };

    // Ensure all data values are strings
    const formattedData = {};
    for (const [key, value] of Object.entries(rawData)) {
      if (value !== undefined && value !== null) {
        formattedData[key] = String(value);
      }
    }

    const messagePayload = {
      tokens,
      data: formattedData,
      android: {
        priority: "high",
      },
      apns: {
        payload: {
          aps: {
            contentAvailable: true,
          },
        },
      },
    };

    console.log(`[Push Notification] 📦 Sending FCM Payload:`, JSON.stringify(messagePayload, null, 2));

    // 3. Send multicast
    const response = await admin.messaging().sendEachForMulticast(messagePayload);
    console.log(`[Push Notification] 📊 FCM Result - Success: ${response.successCount}, Failure: ${response.failureCount}`);

    // 4. Cleanup invalid tokens
    const invalidTokens = [];
    response.responses.forEach((res, index) => {
      if (!res.success) {
        console.error(`[Push Notification] ❌ Failed for token [${tokens[index].substring(0, 20)}...]:`, res.error);
        const errorCode = res.error?.code;
        if (
          errorCode === "messaging/invalid-registration-token" ||
          errorCode === "messaging/registration-token-not-registered"
        ) {
          invalidTokens.push(tokens[index]);
        }
      } else {
        console.log(`[Push Notification] ✅ Successfully sent to token [${tokens[index].substring(0, 20)}...]`);
      }
    });

    if (invalidTokens.length > 0) {
      await removeInvalidTokens(invalidTokens);
    }
  } catch (error) {
    console.error("[Push Notification] ❌ Unexpected Error sending notification:", error);
  }
};

/**
 * Send Multicast Push Notification to all approved members of a group (except sender)
 */
const sendGroupPushNotification = async ({
  groupId,
  senderId,
  senderName,
  groupName,
  groupAvatarUrl = "",
  messageText,
  messageType,
  seq,
}) => {
  try {
    console.log(`[Group Push] 🚀 Sending push to members of groupId: ${groupId}`);

    const result = await pool.query(
      `
      SELECT d.push_token 
      FROM conversation_participants cp
      JOIN devices d ON d.user_id = cp.user_id
      WHERE cp.conversation_id = $1 
        AND cp.user_id != $2 
        AND d.push_token IS NOT NULL 
        AND d.push_token != ''
      `,
      [groupId, senderId]
    );

    if (result.rowCount === 0) {
      console.log(`[Group Push] ⚠️ No active member tokens found for groupId: ${groupId}`);
      return;
    }

    const tokens = result.rows.map((row) => row.push_token);
    console.log(`[Group Push] 📱 Found ${tokens.length} token(s) for groupId: ${groupId}`);

    let bodyText = `${senderName}: ${messageText}`;
    if (messageType === "image") {
      bodyText = messageText ? `${senderName}: 📷 ${messageText}` : `${senderName}: 📷 Sent an image`;
    }

    const messagePayload = {
      tokens,
      data: {
        type: "group_chat_message",
        conversation_id: String(groupId),
        group_name: String(groupName),
        group_avatar_url: String(groupAvatarUrl || ""),
        avatar_url: String(groupAvatarUrl || ""),
        sender_id: String(senderId),
        username: String(senderName),
        msg_type: String(messageType),
        message_seq: String(seq),
        title: String(groupName || "Group Chat"),
        body: String(bodyText),
      },
      android: { priority: "high" },
      apns: { payload: { aps: { contentAvailable: true } } },
    };

    const response = await admin.messaging().sendEachForMulticast(messagePayload);
    console.log(`[Group Push] 📊 FCM Result - Success: ${response.successCount}, Failure: ${response.failureCount}`);

    const invalidTokens = [];
    response.responses.forEach((res, index) => {
      if (!res.success) {
        const errorCode = res.error?.code;
        if (
          errorCode === "messaging/invalid-registration-token" ||
          errorCode === "messaging/registration-token-not-registered"
        ) {
          invalidTokens.push(tokens[index]);
        }
      }
    });

    if (invalidTokens.length > 0) {
      await removeInvalidTokens(invalidTokens);
    }
  } catch (error) {
    console.error("[Group Push] ❌ Error:", error);
  }
};

/**
 * Send High-Priority Data-Only Push Notification for Incoming Calls
 */
const sendCallIncomingPush = async ({ calleeId, callId, caller = {}, type = "audio", expiresAt }) => {
  try {
    const result = await pool.query(
      `SELECT push_token FROM devices WHERE user_id = $1 AND push_token IS NOT NULL AND push_token != ''`,
      [calleeId]
    );

    if (result.rowCount === 0) {
      console.log(`[Call Push] No active device tokens found for callee: ${calleeId}`);
      return;
    }

    const tokens = result.rows.map((row) => row.push_token);

    const messagePayload = {
      tokens,
      data: {
        type: "CALL_INCOMING",
        callId: String(callId),
        callerId: String(caller.user_id || caller.userId || ""),
        callerName: String(caller.name || caller.username || "Unknown"),
        callerAvatar: String(caller.profile_image || caller.profileImage || ""),
        callType: String(type),
        expiresAt: String(expiresAt || ""),
      },
      android: {
        priority: "high",
        ttl: 40, // Drops push if delayed beyond 40 seconds
      },
      apns: {
        payload: {
          aps: {
            contentAvailable: true,
          },
        },
      },
    };

    const response = await admin.messaging().sendEachForMulticast(messagePayload);
    console.log(`[Call Push] 📞 Incoming call push sent - Success: ${response.successCount}, Failure: ${response.failureCount}`);

    const invalidTokens = [];
    response.responses.forEach((res, index) => {
      if (!res.success) {
        const errorCode = res.error?.code;
        if (
          errorCode === "messaging/invalid-registration-token" ||
          errorCode === "messaging/registration-token-not-registered"
        ) {
          invalidTokens.push(tokens[index]);
        }
      }
    });

    if (invalidTokens.length > 0) {
      await removeInvalidTokens(invalidTokens);
    }
  } catch (error) {
    console.error("[Call Push] ❌ Error sending incoming call push:", error);
  }
};

/**
 * Send High-Priority Data-Only Push Notification to Dismiss / Cancel a Call Screen
 */
const sendCallCanceledPush = async ({ recipientId, callId, reason = "caller_hung_up" }) => {
  try {
    const result = await pool.query(
      `SELECT push_token FROM devices WHERE user_id = $1 AND push_token IS NOT NULL AND push_token != ''`,
      [recipientId]
    );

    if (result.rowCount === 0) {
      return;
    }

    const tokens = result.rows.map((row) => row.push_token);

    const messagePayload = {
      tokens,
      data: {
        type: "CALL_CANCELED",
        callId: String(callId),
        reason: String(reason),
      },
      android: {
        priority: "high",
      },
      apns: {
        payload: {
          aps: {
            contentAvailable: true,
          },
        },
      },
    };

    const response = await admin.messaging().sendEachForMulticast(messagePayload);
    console.log(`[Call Push] ⏹️ Cancel call push sent (${reason}) - Success: ${response.successCount}, Failure: ${response.failureCount}`);

    const invalidTokens = [];
    response.responses.forEach((res, index) => {
      if (!res.success) {
        const errorCode = res.error?.code;
        if (
          errorCode === "messaging/invalid-registration-token" ||
          errorCode === "messaging/registration-token-not-registered"
        ) {
          invalidTokens.push(tokens[index]);
        }
      }
    });

    if (invalidTokens.length > 0) {
      await removeInvalidTokens(invalidTokens);
    }
  } catch (error) {
    console.error("[Call Push] ❌ Error sending cancel call push:", error);
  }
};

module.exports = {
  sendPushToUser,
  sendGroupPushNotification,
  removeInvalidTokens,
  sendCallIncomingPush,
  sendCallCanceledPush,
};
