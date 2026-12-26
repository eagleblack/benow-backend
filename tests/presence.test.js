const { describe, it, before, after } = require("node:test");
const assert = require("node:assert");
const redis = require("../src/config/redis");
const {
  addSocket,
  removeSocket,
  touchHeartbeats,
  sweepGhostUsers,
  isUserOnline,
} = require("../src/socket/presence");

describe("Presence & Sweeper Tests", () => {
  const testUserId = "test-user-999";
  const testDeviceId = "device-abc";
  const testSocketId = "socket-123";

  after(async () => {
    // Cleanup test keys
    await redis.del(`online:user:${testUserId}`);
    await redis.del(`online:profile:${testUserId}`);
    await redis.zrem("online:users", testUserId);
    await redis.zrem("online:heartbeats", testUserId);
    await redis.disconnect();
  });

  it("addSocket registers user and records initial heartbeat", async () => {
    const res = await addSocket(testUserId, testDeviceId, testSocketId, "TestUser", "avatar.jpg");
    assert.strictEqual(res.isOnline, true);

    const hbScore = await redis.zscore("online:heartbeats", testUserId);
    assert.ok(hbScore !== null, "Heartbeat timestamp should be recorded");

    const online = await isUserOnline(testUserId);
    assert.strictEqual(online, true);
  });

  it("touchHeartbeats updates heartbeat timestamp", async () => {
    const oldScore = await redis.zscore("online:heartbeats", testUserId);
    // Wait 10ms
    await new Promise((r) => setTimeout(r, 15));
    await touchHeartbeats([testUserId]);
    const newScore = await redis.zscore("online:heartbeats", testUserId);
    assert.ok(Number(newScore) >= Number(oldScore), "Score should be renewed");
  });

  it("sweepGhostUsers leaves active users intact", async () => {
    const res = await sweepGhostUsers();
    const online = await isUserOnline(testUserId);
    assert.strictEqual(online, true, "Active user should not be swept");
  });

  it("sweepGhostUsers purges expired users (>60s stale)", async () => {
    // Manually backdate the test user's heartbeat to 2 minutes ago
    const twoMinutesAgo = Date.now() - 120000;
    await redis.zadd("online:heartbeats", twoMinutesAgo, testUserId);

    const res = await sweepGhostUsers();
    assert.ok(res.sweptCount >= 1, "Should sweep at least 1 ghost user");
    assert.ok(res.sweptUserIds.includes(testUserId), "Should include test user in swept list");

    const online = await isUserOnline(testUserId);
    assert.strictEqual(online, false, "Test user should now be offline");
  });

  it("removeSocket removes user cleanly and deletes heartbeat", async () => {
    // Re-add user
    await addSocket(testUserId, testDeviceId, testSocketId, "TestUser", "avatar.jpg");
    const removeRes = await removeSocket(testUserId, testDeviceId, testSocketId);
    assert.strictEqual(removeRes.isOnline, false);

    const hbScore = await redis.zscore("online:heartbeats", testUserId);
    assert.strictEqual(hbScore, null, "Heartbeat should be deleted on disconnect");
  });
});
