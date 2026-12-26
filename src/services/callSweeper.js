const pool = require("../config/db");
const livekitService = require("./livekitService");
const callEvents = require("./callEventsService");
const { sendCallCanceledPush } = require("./pushNotificationService");

let sweeperInterval = null;
let isSweeping = false;

/**
 * Sweep expired calls using FOR UPDATE SKIP LOCKED
 * Guarantees zero race conditions between concurrent cluster nodes
 */
async function sweepExpiredCalls() {
  if (isSweeping) return;
  isSweeping = true;

  const client = await pool.connect();
  const finalizedCalls = [];

  try {
    await client.query("BEGIN");

    // 1. Fetch expired calls with lock
    const selectExpiredSql = `
      SELECT id, caller_id, callee_id, status, livekit_room, ring_expires_at, grace_expires_at, max_ends_at
      FROM calls
      WHERE (
        (status IN ('initiated', 'ringing') AND ring_expires_at IS NOT NULL AND ring_expires_at <= now())
        OR
        (status IN ('accepted', 'connected') AND grace_expires_at IS NOT NULL AND grace_expires_at <= now())
        OR
        (status IN ('initiated', 'ringing', 'accepted', 'connected') AND max_ends_at IS NOT NULL AND max_ends_at <= now())
      )
      FOR UPDATE SKIP LOCKED
      LIMIT 50;
    `;
    const res = await client.query(selectExpiredSql);

    for (const call of res.rows) {
      let newStatus;
      let endReason;

      const now = new Date();
      if (
        call.ring_expires_at &&
        new Date(call.ring_expires_at) <= now &&
        ["initiated", "ringing"].includes(call.status)
      ) {
        newStatus = "missed";
        endReason = "ring_timeout";
      } else if (
        call.grace_expires_at &&
        new Date(call.grace_expires_at) <= now
      ) {
        newStatus = "failed";
        endReason = "network";
      } else if (
        call.max_ends_at &&
        new Date(call.max_ends_at) <= now
      ) {
        newStatus = "ended";
        endReason = "max_duration";
      } else {
        continue;
      }

      await client.query(
        `UPDATE calls
         SET status = $1,
             end_reason = $2,
             ended_at = now(),
             version = version + 1
         WHERE id = $3;`,
        [newStatus, endReason, call.id]
      );

      await client.query("DELETE FROM active_calls WHERE call_id = $1;", [call.id]);

      finalizedCalls.push({
        id: call.id,
        caller_id: call.caller_id,
        callee_id: call.callee_id,
        livekit_room: call.livekit_room,
        newStatus,
        endReason,
      });
    }

    // 2. Safety cleanup: purge active_calls for any calls that reached final status
    await client.query(`
      DELETE FROM active_calls
      WHERE call_id IN (
        SELECT id FROM calls
        WHERE status IN ('ended', 'canceled', 'declined', 'missed', 'busy', 'failed')
      );
    `);

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[CallSweeper] Error in sweep cycle:", err.message);
  } finally {
    client.release();
    isSweeping = false;
  }

  // 3. Post-transaction notifications and room teardown
  for (const call of finalizedCalls) {
    // Delete LiveKit room (silently ignore errors if already deleted)
    livekitService.deleteCallRoom(call.livekit_room).catch(() => {});

    // Notify participants over websocket
    try {
      if (call.newStatus === "missed") {
        callEvents.emitCallMissed({ recipientId: call.callee_id, callId: call.id });
        callEvents.emitCallEnded({
          recipientId: call.caller_id,
          callId: call.id,
          endReason: call.endReason,
        });
        sendCallCanceledPush({
          recipientId: call.callee_id,
          callId: call.id,
          reason: "ring_timeout",
        }).catch((pushErr) => console.warn("[CallSweeper] Push error:", pushErr.message));
      } else {
        callEvents.emitCallEnded({
          recipientId: call.caller_id,
          callId: call.id,
          endReason: call.endReason,
        });
        callEvents.emitCallEnded({
          recipientId: call.callee_id,
          callId: call.id,
          endReason: call.endReason,
        });
      }
    } catch (notifyErr) {
      console.warn(`[CallSweeper] Failed to notify participants for call ${call.id}:`, notifyErr.message);
    }
  }

  return finalizedCalls;
}

/**
 * Start sweeper loop running every 3 seconds
 */
function startCallSweeper() {
  if (sweeperInterval) return;
  sweeperInterval = setInterval(() => {
    sweepExpiredCalls().catch((err) => {
      console.error("[CallSweeper] Unhandled cycle error:", err);
    });
  }, 3000);
  sweeperInterval.unref();
  console.log("⏱️ Call sweeper started (interval: 3s)");
}

/**
 * Stop sweeper loop
 */
function stopCallSweeper() {
  if (sweeperInterval) {
    clearInterval(sweeperInterval);
    sweeperInterval = null;
    console.log("⏱️ Call sweeper stopped");
  }
}

module.exports = {
  sweepExpiredCalls,
  startCallSweeper,
  stopCallSweeper,
};
