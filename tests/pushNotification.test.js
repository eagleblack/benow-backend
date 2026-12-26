const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const admin = require("../src/firebase");
const pool = require("../src/config/db");
const {
  sendCallIncomingPush,
  sendCallCanceledPush,
} = require("../src/services/pushNotificationService");

describe("Call Push Notifications", () => {
  let originalSend;
  let capturedPayloads = [];

  before(() => {
    originalSend = admin.messaging().sendEachForMulticast;
    admin.messaging().sendEachForMulticast = async (payload) => {
      capturedPayloads.push(payload);
      return { successCount: 1, failureCount: 0, responses: [{ success: true }] };
    };
  });

  after(async () => {
    admin.messaging().sendEachForMulticast = originalSend;
    await pool.end();
  });

  test("sendCallIncomingPush formats data-only high-priority push with 40s TTL", async () => {
    capturedPayloads = [];

    // Mock query response to simulate registered token
    const originalQuery = pool.query;
    pool.query = async () => ({ rowCount: 1, rows: [{ push_token: "test_token_123" }] });

    try {
      await sendCallIncomingPush({
        calleeId: "user-b-uuid",
        callId: "call-123-uuid",
        caller: { user_id: "user-a-uuid", name: "Aman Singh", profile_image: "https://avatar.png" },
        type: "video",
        expiresAt: "2026-10-12T21:40:00.000Z",
      });

      assert.equal(capturedPayloads.length, 1);
      const payload = capturedPayloads[0];
      assert.deepEqual(payload.tokens, ["test_token_123"]);
      assert.equal(payload.data.type, "CALL_INCOMING");
      assert.equal(payload.data.callId, "call-123-uuid");
      assert.equal(payload.data.callerName, "Aman Singh");
      assert.equal(payload.data.callType, "video");
      assert.equal(payload.android.priority, "high");
      assert.equal(payload.android.ttl, 40);
      assert.equal(payload.notification, undefined, "Must NOT contain notification block");
    } finally {
      pool.query = originalQuery;
    }
  });

  test("sendCallCanceledPush formats cancellation push with reason", async () => {
    capturedPayloads = [];

    const originalQuery = pool.query;
    pool.query = async () => ({ rowCount: 1, rows: [{ push_token: "test_token_456" }] });

    try {
      await sendCallCanceledPush({
        recipientId: "user-b-uuid",
        callId: "call-123-uuid",
        reason: "ring_timeout",
      });

      assert.equal(capturedPayloads.length, 1);
      const payload = capturedPayloads[0];
      assert.deepEqual(payload.tokens, ["test_token_456"]);
      assert.equal(payload.data.type, "CALL_CANCELED");
      assert.equal(payload.data.callId, "call-123-uuid");
      assert.equal(payload.data.reason, "ring_timeout");
      assert.equal(payload.android.priority, "high");
      assert.equal(payload.notification, undefined);
    } finally {
      pool.query = originalQuery;
    }
  });
});
