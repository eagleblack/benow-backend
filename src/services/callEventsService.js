let customIO = null;

/**
 * Allow injecting custom IO instance (useful for testing)
 */
function setIO(io) {
  customIO = io;
}

function getSocketIO() {
  if (customIO) return customIO;
  try {
    const { getIO } = require("../socket/socket");
    return getIO();
  } catch {
    return null;
  }
}

/**
 * Send event to a specific user via the existing /chat WebSocket namespace.
 * Targets the room 'user:<userId>' which is automatically synchronized across
 * cluster instances by the Redis adapter.
 */
function sendToUser(userId, event, payload) {
  try {
    const io = getSocketIO();
    if (!io) return;
    const chatNamespace = io.of("/chat");
    chatNamespace.to(`user:${userId}`).emit(event, payload);
  } catch (err) {
    // Non-blocking: socket disconnections must never crash the HTTP request or fail DB transactions
    console.warn(`[CallEvents] Failed to send event '${event}' to user ${userId}:`, err.message);
  }
}

/**
 * Event: call.incoming (sent to callee)
 */
function emitCallIncoming({ calleeId, callId, caller, type, expiresAt }) {
  sendToUser(calleeId, "call.incoming", {
    callId,
    caller: {
      userId: caller.user_id,
      username: caller.username,
      name: caller.name || caller.username,
      profileImage: caller.profile_image || null,
    },
    type,
    expiresAt,
  });
}

/**
 * Event: call.ringing (sent to caller)
 */
function emitCallRinging({ callerId, callId, ringingAt }) {
  sendToUser(callerId, "call.ringing", {
    callId,
    ringingAt: ringingAt || new Date().toISOString(),
  });
}

/**
 * Event: call.accepted (sent to caller)
 */
function emitCallAccepted({ callerId, callId, answeredAt }) {
  sendToUser(callerId, "call.accepted", {
    callId,
    answeredAt: answeredAt || new Date().toISOString(),
  });
}

/**
 * Event: call.declined (sent to caller)
 */
function emitCallDeclined({ callerId, callId, endedAt }) {
  sendToUser(callerId, "call.declined", {
    callId,
    endedAt: endedAt || new Date().toISOString(),
  });
}

/**
 * Event: call.canceled (sent to callee)
 */
function emitCallCanceled({ calleeId, callId, endedAt }) {
  sendToUser(calleeId, "call.canceled", {
    callId,
    endedAt: endedAt || new Date().toISOString(),
  });
}

/**
 * Event: call.ended (sent to participant)
 */
function emitCallEnded({ recipientId, callId, endReason, endedAt }) {
  sendToUser(recipientId, "call.ended", {
    callId,
    endReason: endReason || "user_hung_up",
    endedAt: endedAt || new Date().toISOString(),
  });
}

/**
 * Event: call.missed (sent to callee / caller)
 */
function emitCallMissed({ recipientId, callId, endedAt }) {
  sendToUser(recipientId, "call.missed", {
    callId,
    endedAt: endedAt || new Date().toISOString(),
  });
}

/**
 * Event: call.busy (sent to caller)
 */
function emitCallBusy({ callerId, calleeId }) {
  sendToUser(callerId, "call.busy", {
    calleeId,
    timestamp: new Date().toISOString(),
  });
}

module.exports = {
  setIO,
  sendToUser,
  emitCallIncoming,
  emitCallRinging,
  emitCallAccepted,
  emitCallDeclined,
  emitCallCanceled,
  emitCallEnded,
  emitCallMissed,
  emitCallBusy,
};
