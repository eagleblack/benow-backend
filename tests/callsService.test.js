const { test, describe, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const pool = require("../src/config/db");
const callsService = require("../src/services/callsService");
const livekitService = require("../src/services/livekitService");

describe("Calls Service & State Machine Tests", () => {
  let userA, userB, userC;
  let originalCreateRoom, originalDeleteRoom;

  before(async () => {
    // Stub LiveKit network calls to keep tests fast, isolated, and offline-compatible
    originalCreateRoom = livekitService.createCallRoom;
    originalDeleteRoom = livekitService.deleteCallRoom;

    livekitService.createCallRoom = async (room) => ({ name: room });
    livekitService.deleteCallRoom = async () => {};

    // Generate unique test users
    userA = crypto.randomUUID();
    userB = crypto.randomUUID();
    userC = crypto.randomUUID();

    const timestamp = Date.now();
    await pool.query(
      `INSERT INTO users (user_id, phone_number, username) VALUES 
       ($1, $2, $3),
       ($4, $5, $6),
       ($7, $8, $9)`,
      [
        userA, `+1999${timestamp}1`, `test_caller_${timestamp}`,
        userB, `+1999${timestamp}2`, `test_callee_${timestamp}`,
        userC, `+1999${timestamp}3`, `test_third_${timestamp}`,
      ]
    );
  });

  after(async () => {
    // Restore stubs
    livekitService.createCallRoom = originalCreateRoom;
    livekitService.deleteCallRoom = originalDeleteRoom;

    // Cleanup test data
    await pool.query("DELETE FROM active_calls WHERE user_id IN ($1, $2, $3)", [userA, userB, userC]);
    await pool.query("DELETE FROM calls WHERE caller_id IN ($1, $2, $3) OR callee_id IN ($1, $2, $3)", [userA, userB, userC]);
    await pool.query("DELETE FROM blocks WHERE blocker_id IN ($1, $2, $3) OR blocked_id IN ($1, $2, $3)", [userA, userB, userC]);
    await pool.query("DELETE FROM users WHERE user_id IN ($1, $2, $3)", [userA, userB, userC]);
    await pool.end();
    try {
      const redis = require("../src/config/redis");
      redis.disconnect();
    } catch {}
  });

  beforeEach(async () => {
    // Clean up calls and blocks before each test run
    await pool.query("DELETE FROM active_calls WHERE user_id IN ($1, $2, $3)", [userA, userB, userC]);
    await pool.query("DELETE FROM calls WHERE caller_id IN ($1, $2, $3) OR callee_id IN ($1, $2, $3)", [userA, userB, userC]);
    await pool.query("DELETE FROM blocks WHERE blocker_id IN ($1, $2, $3) OR blocked_id IN ($1, $2, $3)", [userA, userB, userC]);
  });

  test("Block rule: caller blocked callee -> returns CALLER_BLOCKED_CALLEE (403) and no rows created", async () => {
    await pool.query("INSERT INTO blocks (block_id, blocker_id, blocked_id) VALUES ($1, $2, $3)", [
      crypto.randomUUID(), userA, userB
    ]);

    await assert.rejects(
      async () => {
        await callsService.createCall({
          callerId: userA,
          calleeId: userB,
          type: "video",
          idempotencyKey: `idem-${Date.now()}`,
        });
      },
      (err) => {
        assert.equal(err.status, 403);
        assert.equal(err.code, "CALLER_BLOCKED_CALLEE");
        return true;
      }
    );

    // Verify 0 rows created
    const callsRes = await pool.query("SELECT * FROM calls WHERE caller_id = $1", [userA]);
    const activeRes = await pool.query("SELECT * FROM active_calls WHERE user_id IN ($1, $2)", [userA, userB]);
    assert.equal(callsRes.rows.length, 0);
    assert.equal(activeRes.rows.length, 0);
  });

  test("Block rule: callee blocked caller -> returns CALL_UNAVAILABLE (403) and no rows created", async () => {
    await pool.query("INSERT INTO blocks (block_id, blocker_id, blocked_id) VALUES ($1, $2, $3)", [
      crypto.randomUUID(), userB, userA
    ]);

    await assert.rejects(
      async () => {
        await callsService.createCall({
          callerId: userA,
          calleeId: userB,
          type: "audio",
          idempotencyKey: `idem-${Date.now()}`,
        });
      },
      (err) => {
        assert.equal(err.status, 403);
        assert.equal(err.code, "CALL_UNAVAILABLE");
        assert(!err.message.toLowerCase().includes("blocked"), "Must never leak block status");
        return true;
      }
    );

    const callsRes = await pool.query("SELECT * FROM calls WHERE caller_id = $1", [userA]);
    const activeRes = await pool.query("SELECT * FROM active_calls WHERE user_id IN ($1, $2)", [userA, userB]);
    assert.equal(callsRes.rows.length, 0);
    assert.equal(activeRes.rows.length, 0);
  });

  test("Block rule: non-existent callee -> returns CALL_UNAVAILABLE (403)", async () => {
    const nonExistent = crypto.randomUUID();
    await assert.rejects(
      async () => {
        await callsService.createCall({
          callerId: userA,
          calleeId: nonExistent,
          type: "audio",
          idempotencyKey: `idem-${Date.now()}`,
        });
      },
      (err) => {
        assert.equal(err.status, 403);
        assert.equal(err.code, "CALL_UNAVAILABLE");
        return true;
      }
    );
  });

  test("Create call: successfully inserts calls row, active_calls for both, and returns caller token", async () => {
    const key = `idem-${Date.now()}`;
    const result = await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "video",
      idempotencyKey: key,
    });

    assert.ok(result.call.id);
    assert.equal(result.call.caller_id, userA);
    assert.equal(result.call.callee_id, userB);
    assert.equal(result.call.status, "initiated");
    assert.ok(result.token, "Caller must receive a token");
    assert.equal(result.isExisting, false);

    // Verify 2 active_calls rows exist
    const activeRes = await pool.query("SELECT * FROM active_calls WHERE call_id = $1", [result.call.id]);
    assert.equal(activeRes.rows.length, 2);
  });

  test("Idempotency: duplicate request with same key returns existing call", async () => {
    const key = `idem-duplicate-${Date.now()}`;
    const first = await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "audio",
      idempotencyKey: key,
    });

    const second = await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "audio",
      idempotencyKey: key,
    });

    assert.equal(second.call.id, first.call.id);
    assert.equal(second.isExisting, true);
    assert.ok(second.token);
  });

  test("Busy detection: returns BUSY (486) when callee or caller is already in active_calls", async () => {
    const key1 = `idem-busy-1-${Date.now()}`;
    await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "audio",
      idempotencyKey: key1,
    });

    // userC now tries to call userB (who is busy)
    const key2 = `idem-busy-2-${Date.now()}`;
    await assert.rejects(
      async () => {
        await callsService.createCall({
          callerId: userC,
          calleeId: userB,
          type: "audio",
          idempotencyKey: key2,
        });
      },
      (err) => {
        assert.equal(err.status, 486);
        assert.equal(err.code, "BUSY");
        return true;
      }
    );

    // Verify no leaked call from userC
    const userCCalls = await pool.query("SELECT * FROM calls WHERE caller_id = $1", [userC]);
    assert.equal(userCCalls.rows.length, 0);
  });

  test("Accept vs Cancel race condition: only one wins, loser receives 409 Conflict", async () => {
    const key = `idem-race-${Date.now()}`;
    const { call } = await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "video",
      idempotencyKey: key,
    });

    // Fire accept (callee) and cancel (caller) concurrently
    const [acceptResult, cancelResult] = await Promise.allSettled([
      callsService.acceptCall(call.id, userB),
      callsService.cancelCall(call.id, userA),
    ]);

    const oneFulfilled = (acceptResult.status === "fulfilled" && cancelResult.status === "rejected") ||
                         (cancelResult.status === "fulfilled" && acceptResult.status === "rejected");
    assert.ok(oneFulfilled, "Exactly one must succeed and the other must reject");

    const rejected = acceptResult.status === "rejected" ? acceptResult.reason : cancelResult.reason;
    assert.equal(rejected.status, 409);
  });

  test("Cleanup of active_calls on final status: decline call cleans active_calls", async () => {
    const key = `idem-decline-${Date.now()}`;
    const { call } = await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "audio",
      idempotencyKey: key,
    });

    await callsService.declineCall(call.id, userB);

    const activeRes = await pool.query("SELECT * FROM active_calls WHERE call_id = $1", [call.id]);
    assert.equal(activeRes.rows.length, 0, "active_calls rows must be deleted on decline");

    const callCheck = await pool.query("SELECT * FROM calls WHERE id = $1", [call.id]);
    assert.equal(callCheck.rows[0].status, "declined");
  });

  test("Cleanup of active_calls on final status: end call cleans active_calls", async () => {
    const key = `idem-end-${Date.now()}`;
    const { call } = await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "video",
      idempotencyKey: key,
    });

    // Accept first
    await callsService.acceptCall(call.id, userB);

    // End call
    await callsService.endCall(call.id, userA);

    const activeRes = await pool.query("SELECT * FROM active_calls WHERE call_id = $1", [call.id]);
    assert.equal(activeRes.rows.length, 0, "active_calls rows must be deleted on end");

    const callCheck = await pool.query("SELECT * FROM calls WHERE id = $1", [call.id]);
    assert.equal(callCheck.rows[0].status, "ended");
  });

  test("Sweeper: ring timeout transitions call to missed and purges active_calls", async () => {
    const callSweeper = require("../src/services/callSweeper");
    const key = `idem-timeout-${Date.now()}`;
    const { call } = await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "audio",
      idempotencyKey: key,
    });

    // Backdate ring_expires_at to simulate expiration
    await pool.query("UPDATE calls SET ring_expires_at = now() - interval '5 seconds' WHERE id = $1", [call.id]);

    const finalized = await callSweeper.sweepExpiredCalls();
    const swept = finalized.find((c) => c.id === call.id);
    assert.ok(swept, "Expired call should be captured by sweeper");
    assert.equal(swept.newStatus, "missed");
    assert.equal(swept.endReason, "ring_timeout");

    // Verify DB state
    const callDb = await pool.query("SELECT * FROM calls WHERE id = $1", [call.id]);
    assert.equal(callDb.rows[0].status, "missed");
    assert.equal(callDb.rows[0].end_reason, "ring_timeout");

    const activeRes = await pool.query("SELECT * FROM active_calls WHERE call_id = $1", [call.id]);
    assert.equal(activeRes.rows.length, 0, "active_calls must be deleted after ring timeout");
  });

  test("Sweeper: grace period timeout transitions connected call to failed", async () => {
    const callSweeper = require("../src/services/callSweeper");
    const key = `idem-grace-${Date.now()}`;
    const { call } = await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "video",
      idempotencyKey: key,
    });

    await callsService.acceptCall(call.id, userB);

    // Simulate connected call with expired grace period
    await pool.query(
      "UPDATE calls SET status = 'connected', grace_expires_at = now() - interval '5 seconds' WHERE id = $1",
      [call.id]
    );

    const finalized = await callSweeper.sweepExpiredCalls();
    const swept = finalized.find((c) => c.id === call.id);
    assert.ok(swept, "Call with expired grace period should be captured by sweeper");
    assert.equal(swept.newStatus, "failed");
    assert.equal(swept.endReason, "network");

    const activeRes = await pool.query("SELECT * FROM active_calls WHERE call_id = $1", [call.id]);
    assert.equal(activeRes.rows.length, 0);
  });

  test("Active call query: returns active call when in progress, null when finalized", async () => {
    const key = `idem-active-${Date.now()}`;
    const { call } = await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "audio",
      idempotencyKey: key,
    });

    const active = await callsService.getActiveCall(userA);
    assert.ok(active);
    assert.equal(active.id, call.id);

    // Cancel call
    await callsService.cancelCall(call.id, userA);

    const activeAfter = await callsService.getActiveCall(userA);
    assert.equal(activeAfter, null);
  });

  test("Call history query: returns calls enriched with direction, duration_seconds, and other_user info", async () => {
    const key = `idem-history-${Date.now()}`;
    const { call } = await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "video",
      idempotencyKey: key,
    });

    await callsService.acceptCall(call.id, userB);
    await callsService.endCall(call.id, userA);

    // Fetch history for userA (caller => outgoing)
    const historyA = await callsService.getCallHistory(userA, { limit: 10 });
    assert.ok(Array.isArray(historyA.calls));
    assert.ok(historyA.pagination);
    const callA = historyA.calls.find((c) => c.id === call.id);
    assert.ok(callA, "Call should appear in userA's history");
    assert.equal(callA.direction, "outgoing");
    assert.equal(typeof callA.duration_seconds, "number");
    assert.ok(callA.other_user, "other_user should be populated");
    assert.equal(callA.other_user.user_id, userB);

    // Fetch history for userB (callee => incoming)
    const historyB = await callsService.getCallHistory(userB, { limit: 10 });
    const callB = historyB.calls.find((c) => c.id === call.id);
    assert.ok(callB, "Call should appear in userB's history");
    assert.equal(callB.direction, "incoming");
    assert.ok(callB.other_user);
    assert.equal(callB.other_user.user_id, userA);
  });

  test("Call history pagination: supports limit, hasMore, and cursor progression", async () => {
    // Create two distinct calls
    const key1 = `idem-pag-1-${Date.now()}`;
    const key2 = `idem-pag-2-${Date.now()}`;

    const { call: call1 } = await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "audio",
      idempotencyKey: key1,
    });
    await callsService.cancelCall(call1.id, userA);

    const { call: call2 } = await callsService.createCall({
      callerId: userA,
      calleeId: userB,
      type: "video",
      idempotencyKey: key2,
    });
    await callsService.cancelCall(call2.id, userA);

    // Request limit: 1 (should return call2 with hasMore: true and nextCursor)
    const page1 = await callsService.getCallHistory(userA, { limit: 1 });
    assert.equal(page1.calls.length, 1);
    assert.equal(page1.pagination.hasMore, true);
    assert.ok(page1.pagination.nextCursor);

    // Request page 2 using cursor
    const page2 = await callsService.getCallHistory(userA, {
      limit: 1,
      cursor: page1.pagination.nextCursor,
    });
    assert.equal(page2.calls.length, 1);
    assert.notEqual(page2.calls[0].id, page1.calls[0].id);
  });
});
