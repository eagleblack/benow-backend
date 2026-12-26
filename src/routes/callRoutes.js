const express = require("express");
const authenticate = require("../middlewares/auth");
const pool = require("../config/db");
const callsService = require("../services/callsService");
const callEvents = require("../services/callEventsService");
const {
  sendCallIncomingPush,
  sendCallCanceledPush,
} = require("../services/pushNotificationService");

const router = express.Router();

// Simple in-memory rate limiter per caller: max 10 createCall requests per 30 seconds
const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW_MS = 30 * 1000;
const MAX_CALL_REQUESTS_PER_WINDOW = 10;

const callRateLimiter = (req, res, next) => {
  const userId = req.user?.userId || req.user?.id || req.user?.user_id;
  if (!userId) return next();

  const now = Date.now();
  const entry = rateLimitMap.get(userId) || [];
  const recent = entry.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);

  if (recent.length >= MAX_CALL_REQUESTS_PER_WINDOW) {
    return res.status(429).json({
      success: false,
      message: "Too many call attempts. Please wait a moment.",
      code: "RATE_LIMITED",
    });
  }

  recent.push(now);
  rateLimitMap.set(userId, recent);
  next();
};

// Periodically clean stale rate limiter entries
setInterval(() => {
  const cutoff = Date.now() - RATE_LIMIT_WINDOW_MS;
  for (const [key, timestamps] of rateLimitMap.entries()) {
    const valid = timestamps.filter((t) => t > cutoff);
    if (valid.length === 0) {
      rateLimitMap.delete(key);
    } else {
      rateLimitMap.set(key, valid);
    }
  }
}, 60000).unref();

const getAuthUserId = (req) => {
  return req.user?.userId || req.user?.id || req.user?.user_id;
};

/**
 * POST /calls
 * Body: { calleeId, type }
 * Header: Idempotency-Key (required)
 */
router.post("/", authenticate, callRateLimiter, async (req, res) => {
  const callerId = getAuthUserId(req);
  const { calleeId, type } = req.body || {};
  const idempotencyKey = req.headers["idempotency-key"];

  try {
    const result = await callsService.createCall({
      callerId,
      calleeId,
      type,
      idempotencyKey,
    });

    // If new call, fetch caller public profile and notify callee over WebSocket
    if (!result.isExisting) {
      try {
        const callerQuery = await pool.query(
          "SELECT user_id, username, name, profile_image FROM users WHERE user_id = $1 LIMIT 1",
          [callerId]
        );
        const callerInfo = callerQuery.rows[0] || { user_id: callerId, username: "Unknown" };

        callEvents.emitCallIncoming({
          calleeId,
          callId: result.call.id,
          caller: callerInfo,
          type: result.call.type,
          expiresAt: result.call.ring_expires_at,
        });

        sendCallIncomingPush({
          calleeId,
          callId: result.call.id,
          caller: callerInfo,
          type: result.call.type,
          expiresAt: result.call.ring_expires_at,
        }).catch((pushErr) => console.warn("[CallsRoute] Push error:", pushErr.message));
      } catch (evtErr) {
        console.warn("[CallsRoute] Error emitting call.incoming event:", evtErr.message);
      }
    }

    return res.status(result.isExisting ? 200 : 201).json({
      success: true,
      call: result.call,
      token: result.token,
      url: result.url,
      isExisting: result.isExisting,
    });
  } catch (err) {
    if (err.code === "BUSY") {
      callEvents.emitCallBusy({ callerId, calleeId });
    }
    const status = err.status || 500;
    return res.status(status).json({
      success: false,
      message: err.message || "Failed to create call",
      code: err.code || "INTERNAL_ERROR",
    });
  }
});

/**
 * POST /calls/:id/ringing
 * Callee app confirms incoming call screen is active
 */
router.post("/:id/ringing", authenticate, async (req, res) => {
  const userId = getAuthUserId(req);
  const callId = req.params.id;

  try {
    const call = await callsService.setRinging(callId, userId);
    callEvents.emitCallRinging({
      callerId: call.caller_id,
      callId: call.id,
      ringingAt: call.ringing_at,
    });
    return res.status(200).json({ success: true, call });
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      message: err.message,
      code: err.code || "INTERNAL_ERROR",
    });
  }
});

/**
 * POST /calls/:id/accept
 * Callee accepts the call
 */
router.post("/:id/accept", authenticate, async (req, res) => {
  const userId = getAuthUserId(req);
  const callId = req.params.id;

  try {
    const result = await callsService.acceptCall(callId, userId);
    callEvents.emitCallAccepted({
      callerId: result.call.caller_id,
      callId: result.call.id,
      answeredAt: result.call.answered_at,
    });
    sendCallCanceledPush({
      recipientId: userId,
      callId: result.call.id,
      reason: "answered_elsewhere",
    }).catch((pushErr) => console.warn("[CallsRoute] Push error:", pushErr.message));

    return res.status(200).json({
      success: true,
      call: result.call,
      token: result.token,
      url: result.url,
    });
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      message: err.message,
      code: err.code || "INTERNAL_ERROR",
    });
  }
});

/**
 * POST /calls/:id/decline
 * Callee declines the call
 */
router.post("/:id/decline", authenticate, async (req, res) => {
  const userId = getAuthUserId(req);
  const callId = req.params.id;

  try {
    const call = await callsService.declineCall(callId, userId);
    callEvents.emitCallDeclined({
      callerId: call.caller_id,
      callId: call.id,
      endedAt: call.ended_at,
    });
    sendCallCanceledPush({
      recipientId: userId,
      callId: call.id,
      reason: "declined",
    }).catch((pushErr) => console.warn("[CallsRoute] Push error:", pushErr.message));

    return res.status(200).json({ success: true, call });
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      message: err.message,
      code: err.code || "INTERNAL_ERROR",
    });
  }
});

/**
 * POST /calls/:id/cancel
 * Caller cancels the call before answer
 */
router.post("/:id/cancel", authenticate, async (req, res) => {
  const userId = getAuthUserId(req);
  const callId = req.params.id;

  try {
    const call = await callsService.cancelCall(callId, userId);
    callEvents.emitCallCanceled({
      calleeId: call.callee_id,
      callId: call.id,
      endedAt: call.ended_at,
    });
    sendCallCanceledPush({
      recipientId: call.callee_id,
      callId: call.id,
      reason: "caller_hung_up",
    }).catch((pushErr) => console.warn("[CallsRoute] Push error:", pushErr.message));

    return res.status(200).json({ success: true, call });
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      message: err.message,
      code: err.code || "INTERNAL_ERROR",
    });
  }
});

/**
 * POST /calls/:id/end
 * Participant ends call after answer
 */
router.post("/:id/end", authenticate, async (req, res) => {
  const userId = getAuthUserId(req);
  const callId = req.params.id;

  try {
    const call = await callsService.endCall(callId, userId);
    const otherUserId = call.caller_id === userId ? call.callee_id : call.caller_id;
    callEvents.emitCallEnded({
      recipientId: otherUserId,
      callId: call.id,
      endReason: call.end_reason,
      endedAt: call.ended_at,
    });
    return res.status(200).json({ success: true, call });
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      message: err.message,
      code: err.code || "INTERNAL_ERROR",
    });
  }
});

/**
 * POST /calls/:id/token
 * Re-issue LiveKit token for active call participant
 */
router.post("/:id/token", authenticate, async (req, res) => {
  const userId = getAuthUserId(req);
  const callId = req.params.id;

  try {
    const tokenInfo = await callsService.getParticipantToken(callId, userId);
    return res.status(200).json({
      success: true,
      token: tokenInfo.token,
      url: tokenInfo.url,
      roomName: tokenInfo.roomName,
    });
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      message: err.message,
      code: err.code || "INTERNAL_ERROR",
    });
  }
});

/**
 * GET /calls/active
 * Return user's current non-final call, if any
 */
router.get("/active", authenticate, async (req, res) => {
  const userId = getAuthUserId(req);

  try {
    const call = await callsService.getActiveCall(userId);
    return res.status(200).json({
      success: true,
      call: call || null,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Failed to retrieve active call",
    });
  }
});

/**
 * GET /calls/history
 * Paginated call history for user
 */
router.get("/history", authenticate, async (req, res) => {
  const userId = getAuthUserId(req);
  const { limit, offset, page, cursor } = req.query;

  try {
    const result = await callsService.getCallHistory(userId, { limit, offset, page, cursor });
    return res.status(200).json({
      success: true,
      calls: result.calls,
      pagination: result.pagination,
    });
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      message: err.message || "Failed to retrieve call history",
      code: err.code || "INTERNAL_ERROR",
    });
  }
});

module.exports = router;
