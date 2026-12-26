const crypto = require("crypto");
const pool = require("../config/db");
const livekitService = require("./livekitService");

const FINAL_STATUSES = Object.freeze([
  "ended",
  "canceled",
  "declined",
  "missed",
  "busy",
  "failed",
]);

class CallError extends Error {
  constructor(message, status = 400, code = "BAD_REQUEST") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Check block rules in both directions and check callee existence.
 * Throws 403 CallError if blocked or callee is unavailable.
 */
async function checkBlocksAndAvailability(clientOrPool, callerId, calleeId) {
  // 1. Caller cannot call themselves
  if (callerId === calleeId) {
    throw new CallError("Cannot call yourself", 400, "SELF_CALL_NOT_ALLOWED");
  }

  // 2. Check if callee exists in users table
  const calleeCheck = await clientOrPool.query(
    "SELECT user_id FROM users WHERE user_id = $1 LIMIT 1",
    [calleeId]
  );
  if (calleeCheck.rows.length === 0) {
    throw new CallError("User is unavailable for calls", 403, "CALL_UNAVAILABLE");
  }

  // 3. Check if CALLER blocked CALLEE
  const callerBlockedCallee = await clientOrPool.query(
    "SELECT 1 FROM blocks WHERE blocker_id = $1 AND blocked_id = $2 LIMIT 1",
    [callerId, calleeId]
  );
  if (callerBlockedCallee.rows.length > 0) {
    throw new CallError("You have blocked this user", 403, "CALLER_BLOCKED_CALLEE");
  }

  // 4. Check if CALLEE blocked CALLER
  const calleeBlockedCaller = await clientOrPool.query(
    "SELECT 1 FROM blocks WHERE blocker_id = $1 AND blocked_id = $2 LIMIT 1",
    [calleeId, callerId]
  );
  if (calleeBlockedCaller.rows.length > 0) {
    // Identical response to callee missing/unavailable, never reveal block
    throw new CallError("User is unavailable for calls", 403, "CALL_UNAVAILABLE");
  }
}

/**
 * Initiate a 1:1 call with atomic transaction, busy check, and idempotency
 */
async function createCall({ callerId, calleeId, type, idempotencyKey }) {
  if (!calleeId) {
    throw new CallError("calleeId is required", 400, "CALLEE_REQUIRED");
  }
  if (!["audio", "video"].includes(type)) {
    throw new CallError("type must be 'audio' or 'video'", 400, "INVALID_TYPE");
  }
  if (!idempotencyKey || typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
    throw new CallError("Idempotency-Key header is required", 400, "IDEMPOTENCY_KEY_REQUIRED");
  }

  const trimmedKey = idempotencyKey.trim();

  // Step 1: Privacy and blocks verification (BEFORE any DB writes)
  await checkBlocksAndAvailability(pool, callerId, calleeId);

  // Step 2: Idempotency fast path
  const existingCallRes = await pool.query(
    "SELECT * FROM calls WHERE caller_id = $1 AND idempotency_key = $2 LIMIT 1",
    [callerId, trimmedKey]
  );
  if (existingCallRes.rows.length > 0) {
    const existingCall = existingCallRes.rows[0];
    const tokenInfo = await livekitService.generateCallToken(existingCall.livekit_room, callerId);
    return {
      call: existingCall,
      token: tokenInfo.token,
      url: tokenInfo.url,
      isExisting: true,
    };
  }

  // Step 3: Pre-create room and prepare call record
  const callId = crypto.randomUUID();
  const livekitRoom = callId;

  // Create room on LiveKit. If this fails, no DB record is written.
  try {
    await livekitService.createCallRoom(livekitRoom);
  } catch (livekitErr) {
    console.error("[LiveKit] Room creation failed:", livekitErr);
    throw new CallError("Failed to initialize media room", 502, "LIVEKIT_ERROR");
  }

  // Step 4: Atomic DB transaction: insert calls row and both active_calls rows
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Insert calls row
    const insertCallSql = `
      INSERT INTO calls (
        id, caller_id, callee_id, type, status, livekit_room, idempotency_key,
        ring_expires_at, max_ends_at
      ) VALUES (
        $1, $2, $3, $4, 'initiated', $5, $6,
        now() + interval '40 seconds',
        now() + interval '4 hours'
      ) RETURNING *;
    `;
    let callRow;
    try {
      const callInsertRes = await client.query(insertCallSql, [
        callId,
        callerId,
        calleeId,
        type,
        livekitRoom,
        trimmedKey,
      ]);
      callRow = callInsertRes.rows[0];
    } catch (insertErr) {
      // Handle concurrent insert with identical idempotency_key
      if (insertErr.code === "23505" && insertErr.constraint === "calls_caller_id_idempotency_key_key") {
        await client.query("ROLLBACK");
        // Delete the speculative room created
        await livekitService.deleteCallRoom(livekitRoom);
        const existing = await pool.query(
          "SELECT * FROM calls WHERE caller_id = $1 AND idempotency_key = $2 LIMIT 1",
          [callerId, trimmedKey]
        );
        if (existing.rows.length > 0) {
          const call = existing.rows[0];
          const tokenInfo = await livekitService.generateCallToken(call.livekit_room, callerId);
          return {
            call,
            token: tokenInfo.token,
            url: tokenInfo.url,
            isExisting: true,
          };
        }
      }
      throw insertErr;
    }

    // Insert active_calls for caller and callee
    try {
      await client.query(
        "INSERT INTO active_calls (user_id, call_id) VALUES ($1, $2)",
        [callerId, callId]
      );
      await client.query(
        "INSERT INTO active_calls (user_id, call_id) VALUES ($1, $2)",
        [calleeId, callId]
      );
    } catch (activeErr) {
      // Primary key conflict on active_calls: either caller or callee is busy
      if (activeErr.code === "23505") {
        await client.query("ROLLBACK");
        // Clean up LiveKit room
        await livekitService.deleteCallRoom(livekitRoom);
        throw new CallError("User is currently busy on another call", 486, "BUSY");
      }
      throw activeErr;
    }

    await client.query("COMMIT");

    // Caller gets token
    const tokenInfo = await livekitService.generateCallToken(livekitRoom, callerId);
    return {
      call: callRow,
      token: tokenInfo.token,
      url: tokenInfo.url,
      isExisting: false,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    await livekitService.deleteCallRoom(livekitRoom).catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Callee confirms ringing UI is displayed
 */
async function setRinging(callId, calleeId) {
  const sql = `
    UPDATE calls
    SET status = 'ringing',
        ringing_at = COALESCE(ringing_at, now()),
        version = version + 1
    WHERE id = $1 AND callee_id = $2 AND status = 'initiated'
    RETURNING *;
  `;
  const result = await pool.query(sql, [callId, calleeId]);
  if (result.rows.length === 0) {
    // Check if call exists or already moved beyond initiated
    const check = await pool.query("SELECT * FROM calls WHERE id = $1", [callId]);
    if (check.rows.length === 0) {
      throw new CallError("Call not found", 404, "CALL_NOT_FOUND");
    }
    const current = check.rows[0];
    if (current.callee_id !== calleeId) {
      throw new CallError("You are not the callee of this call", 403, "FORBIDDEN");
    }
    if (current.status === "ringing") {
      return current; // Idempotent ringing
    }
    throw new CallError(`Cannot set ringing from status '${current.status}'`, 409, "INVALID_STATE_TRANSITION");
  }
  return result.rows[0];
}

/**
 * Callee accepts the call: atomic CAS from initiated|ringing -> accepted
 */
async function acceptCall(callId, calleeId) {
  const sql = `
    UPDATE calls
    SET status = 'accepted',
        answered_at = now(),
        version = version + 1
    WHERE id = $1 AND callee_id = $2 AND status IN ('initiated', 'ringing')
    RETURNING *;
  `;
  const result = await pool.query(sql, [callId, calleeId]);
  if (result.rows.length === 0) {
    const check = await pool.query("SELECT * FROM calls WHERE id = $1", [callId]);
    if (check.rows.length === 0) {
      throw new CallError("Call not found", 404, "CALL_NOT_FOUND");
    }
    const current = check.rows[0];
    if (current.callee_id !== calleeId) {
      throw new CallError("You are not the callee of this call", 403, "FORBIDDEN");
    }
    if (current.status === "accepted" || current.status === "connected") {
      const tokenInfo = await livekitService.generateCallToken(current.livekit_room, calleeId);
      return {
        call: current,
        token: tokenInfo.token,
        url: tokenInfo.url,
      };
    }
    throw new CallError(`Call cannot be accepted in status '${current.status}'`, 409, "INVALID_STATE_TRANSITION");
  }

  const call = result.rows[0];
  const tokenInfo = await livekitService.generateCallToken(call.livekit_room, calleeId);
  return {
    call,
    token: tokenInfo.token,
    url: tokenInfo.url,
  };
}

/**
 * Callee declines call: status -> declined, deletes active_calls rows
 */
async function declineCall(callId, calleeId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const sql = `
      UPDATE calls
      SET status = 'declined',
          ended_at = now(),
          end_reason = 'declined',
          version = version + 1
      WHERE id = $1 AND callee_id = $2 AND status IN ('initiated', 'ringing')
      RETURNING *;
    `;
    const result = await client.query(sql, [callId, calleeId]);
    if (result.rows.length === 0) {
      await client.query("ROLLBACK");
      const check = await pool.query("SELECT * FROM calls WHERE id = $1", [callId]);
      if (check.rows.length === 0) {
        throw new CallError("Call not found", 404, "CALL_NOT_FOUND");
      }
      const current = check.rows[0];
      if (current.callee_id !== calleeId) {
        throw new CallError("You are not the callee of this call", 403, "FORBIDDEN");
      }
      throw new CallError(`Call cannot be declined in status '${current.status}'`, 409, "INVALID_STATE_TRANSITION");
    }

    const call = result.rows[0];
    await client.query("DELETE FROM active_calls WHERE call_id = $1", [callId]);
    await client.query("COMMIT");

    // Asynchronously delete room
    livekitService.deleteCallRoom(call.livekit_room).catch(() => {});
    return call;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Caller cancels call before answer: status -> canceled, deletes active_calls rows
 */
async function cancelCall(callId, callerId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const sql = `
      UPDATE calls
      SET status = 'canceled',
          ended_at = now(),
          end_reason = 'canceled',
          version = version + 1
      WHERE id = $1 AND caller_id = $2 AND status IN ('initiated', 'ringing')
      RETURNING *;
    `;
    const result = await client.query(sql, [callId, callerId]);
    if (result.rows.length === 0) {
      await client.query("ROLLBACK");
      const check = await pool.query("SELECT * FROM calls WHERE id = $1", [callId]);
      if (check.rows.length === 0) {
        throw new CallError("Call not found", 404, "CALL_NOT_FOUND");
      }
      const current = check.rows[0];
      if (current.caller_id !== callerId) {
        throw new CallError("You are not the caller of this call", 403, "FORBIDDEN");
      }
      throw new CallError(`Call cannot be canceled in status '${current.status}'`, 409, "INVALID_STATE_TRANSITION");
    }

    const call = result.rows[0];
    await client.query("DELETE FROM active_calls WHERE call_id = $1", [callId]);
    await client.query("COMMIT");

    // Asynchronously delete room
    livekitService.deleteCallRoom(call.livekit_room).catch(() => {});
    return call;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Caller or callee ends call after answer: status -> ended, deletes active_calls rows
 */
async function endCall(callId, userId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const sql = `
      UPDATE calls
      SET status = 'ended',
          ended_at = now(),
          end_reason = 'user_hung_up',
          version = version + 1
      WHERE id = $1 AND (caller_id = $2 OR callee_id = $2) AND status IN ('accepted', 'connected')
      RETURNING *;
    `;
    const result = await client.query(sql, [callId, userId]);
    if (result.rows.length === 0) {
      await client.query("ROLLBACK");
      const check = await pool.query("SELECT * FROM calls WHERE id = $1", [callId]);
      if (check.rows.length === 0) {
        throw new CallError("Call not found", 404, "CALL_NOT_FOUND");
      }
      const current = check.rows[0];
      if (current.caller_id !== userId && current.callee_id !== userId) {
        throw new CallError("You are not a participant in this call", 403, "FORBIDDEN");
      }
      throw new CallError(`Call cannot be ended in status '${current.status}'`, 409, "INVALID_STATE_TRANSITION");
    }

    const call = result.rows[0];
    await client.query("DELETE FROM active_calls WHERE call_id = $1", [callId]);
    await client.query("COMMIT");

    // Asynchronously delete room
    livekitService.deleteCallRoom(call.livekit_room).catch(() => {});
    return call;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Re-issue participant LiveKit token if call is active and user is a participant
 */
async function getParticipantToken(callId, userId) {
  const check = await pool.query("SELECT * FROM calls WHERE id = $1", [callId]);
  if (check.rows.length === 0) {
    throw new CallError("Call not found", 404, "CALL_NOT_FOUND");
  }

  const call = check.rows[0];
  const isCaller = call.caller_id === userId;
  const isCallee = call.callee_id === userId;

  if (!isCaller && !isCallee) {
    throw new CallError("You are not a participant in this call", 403, "FORBIDDEN");
  }

  if (FINAL_STATUSES.includes(call.status)) {
    throw new CallError(`Cannot issue token for completed call (${call.status})`, 409, "CALL_COMPLETED");
  }

  // Callee only receives token after call has been accepted
  if (isCallee && ["initiated", "ringing"].includes(call.status)) {
    throw new CallError("Callee cannot get token before accepting the call", 403, "CALL_NOT_ACCEPTED");
  }

  return await livekitService.generateCallToken(call.livekit_room, userId);
}

/**
 * Return user's current non-final call, if any
 */
async function getActiveCall(userId) {
  const sql = `
    SELECT c.*
    FROM active_calls a
    JOIN calls c ON a.call_id = c.id
    WHERE a.user_id = $1
      AND c.status NOT IN ('ended', 'canceled', 'declined', 'missed', 'busy', 'failed')
    LIMIT 1;
  `;
  const result = await pool.query(sql, [userId]);
  return result.rows[0] || null;
}

/**
 * Return paginated call history for a user enriched with direction, duration, and other user info.
 * Supports cursor-based pagination (?cursor=<base64>) and page/offset pagination (?page=1 / ?offset=0).
 */
async function getCallHistory(userId, { limit = 20, cursor = null, page = null, offset = null } = {}) {
  const sanitizedLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);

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
      throw new CallError("Invalid cursor", 400, "INVALID_CURSOR");
    }
  }

  const numericPage = parseInt(page, 10);
  let effectiveOffset = null;
  if (!isNaN(numericPage) && numericPage > 0) {
    effectiveOffset = (numericPage - 1) * sanitizedLimit;
  } else if (offset !== null && offset !== undefined && !isNaN(parseInt(offset, 10))) {
    effectiveOffset = Math.max(parseInt(offset, 10), 0);
  }

  let result;
  if (cursorCreatedAt && cursorId) {
    // Cursor-based pagination
    const sql = `
      SELECT
        c.*,
        CASE
          WHEN c.caller_id = $1 THEN 'outgoing'
          ELSE 'incoming'
        END AS direction,
        CASE
          WHEN c.answered_at IS NOT NULL AND c.ended_at IS NOT NULL THEN
            GREATEST(ROUND(EXTRACT(EPOCH FROM (c.ended_at - c.answered_at)))::int, 0)
          ELSE 0
        END AS duration_seconds,
        CASE
          WHEN u.user_id IS NOT NULL THEN json_build_object(
            'user_id', u.user_id,
            'name', u.name,
            'username', u.username,
            'profile_image', u.profile_image
          )
          ELSE NULL
        END AS other_user
      FROM calls c
      LEFT JOIN users u ON u.user_id = (
        CASE
          WHEN c.caller_id = $1 THEN c.callee_id
          ELSE c.caller_id
        END
      )
      WHERE (c.caller_id = $1 OR c.callee_id = $1)
        AND (c.created_at, c.id) < ($2::timestamptz, $3::uuid)
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT $4;
    `;
    result = await pool.query(sql, [userId, cursorCreatedAt, cursorId, sanitizedLimit + 1]);
  } else if (effectiveOffset !== null) {
    // Offset / Page-based pagination
    const sql = `
      SELECT
        c.*,
        CASE
          WHEN c.caller_id = $1 THEN 'outgoing'
          ELSE 'incoming'
        END AS direction,
        CASE
          WHEN c.answered_at IS NOT NULL AND c.ended_at IS NOT NULL THEN
            GREATEST(ROUND(EXTRACT(EPOCH FROM (c.ended_at - c.answered_at)))::int, 0)
          ELSE 0
        END AS duration_seconds,
        CASE
          WHEN u.user_id IS NOT NULL THEN json_build_object(
            'user_id', u.user_id,
            'name', u.name,
            'username', u.username,
            'profile_image', u.profile_image
          )
          ELSE NULL
        END AS other_user
      FROM calls c
      LEFT JOIN users u ON u.user_id = (
        CASE
          WHEN c.caller_id = $1 THEN c.callee_id
          ELSE c.caller_id
        END
      )
      WHERE (c.caller_id = $1 OR c.callee_id = $1)
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT $2 OFFSET $3;
    `;
    result = await pool.query(sql, [userId, sanitizedLimit + 1, effectiveOffset]);
  } else {
    // Initial first page query
    const sql = `
      SELECT
        c.*,
        CASE
          WHEN c.caller_id = $1 THEN 'outgoing'
          ELSE 'incoming'
        END AS direction,
        CASE
          WHEN c.answered_at IS NOT NULL AND c.ended_at IS NOT NULL THEN
            GREATEST(ROUND(EXTRACT(EPOCH FROM (c.ended_at - c.answered_at)))::int, 0)
          ELSE 0
        END AS duration_seconds,
        CASE
          WHEN u.user_id IS NOT NULL THEN json_build_object(
            'user_id', u.user_id,
            'name', u.name,
            'username', u.username,
            'profile_image', u.profile_image
          )
          ELSE NULL
        END AS other_user
      FROM calls c
      LEFT JOIN users u ON u.user_id = (
        CASE
          WHEN c.caller_id = $1 THEN c.callee_id
          ELSE c.caller_id
        END
      )
      WHERE (c.caller_id = $1 OR c.callee_id = $1)
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT $2;
    `;
    result = await pool.query(sql, [userId, sanitizedLimit + 1]);
  }

  const hasMore = result.rows.length > sanitizedLimit;
  const calls = hasMore ? result.rows.slice(0, sanitizedLimit) : result.rows;

  let nextCursor = null;
  if (hasMore && calls.length > 0) {
    const lastItem = calls[calls.length - 1];
    nextCursor = Buffer.from(
      JSON.stringify({
        createdAt: lastItem.created_at,
        id: lastItem.id,
      })
    ).toString("base64");
  }

  return {
    calls,
    pagination: {
      limit: sanitizedLimit,
      hasMore,
      nextCursor,
      page: !isNaN(numericPage) && numericPage > 0 ? numericPage : undefined,
    },
  };
}

module.exports = {
  CallError,
  FINAL_STATUSES,
  checkBlocksAndAvailability,
  createCall,
  setRinging,
  acceptCall,
  declineCall,
  cancelCall,
  endCall,
  getParticipantToken,
  getActiveCall,
  getCallHistory,
};
