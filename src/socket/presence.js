const redis = require("../config/redis");

const SOCKET_PREFIX = "online:user:";
const PROFILE_PREFIX = "online:profile:";

const ONLINE_USERS_KEY = "online:users";
const ONLINE_SEQUENCE_KEY = "online:user:sequence";
const ONLINE_HEARTBEATS_KEY = "online:heartbeats";
const HEARTBEAT_EXPIRATION_MS = 60 * 1000; // 60 seconds of inactivity = ghost

/**
 * Redis key:
 *
 * online:user:{userId}
 *
 * Hash:
 * device-1 => socket-A
 * device-2 => socket-B
 */
function getUserSocketKey(userId) {
  return `${SOCKET_PREFIX}${userId}`;
}

/**
 * Redis key:
 *
 * online:profile:{userId}
 *
 * Hash:
 * username       => John
 * profilePicture => https://...
 */
function getUserProfileKey(userId) {
  return `${PROFILE_PREFIX}${userId}`;
}

/**
 * ============================================================
 * ADD SOCKET
 * ============================================================
 *
 * Adds/replaces a socket for a device.
 *
 * If this is the user's FIRST connected device:
 *
 * 1. Add user to online:users
 * 2. Give them a unique sequence number
 *
 * Multiple devices do NOT create multiple entries
 * in online:users.
 */
async function addSocket(
  userId,
  deviceId,
  socketId,
  username,
  profilePicture,
  gender
) {
  console.log(userId,deviceId,socketId)
  if (!userId || !deviceId || !socketId) {
    throw new Error(
      "userId, deviceId and socketId are required"
    );
  }

  const socketKey = getUserSocketKey(userId);
  const profileKey = getUserProfileKey(userId);

  /**
   * Check how many devices were connected BEFORE
   * this socket was added.
   */
  const previousDeviceCount = await redis.hlen(socketKey);

  /**
   * Previous socket for this device.
   */
  const previousSocketId = await redis.hget(
    socketKey,
    deviceId
  );

  /**
   * Replace/add latest socket.
   */
  await redis.hset(
    socketKey,
    deviceId,
    socketId
  );

  /**
   * Store profile information in Redis.
   *
   * This allows Galaxy pagination to return
   * username/profile picture without querying DB
   * for every user.
   */
  await redis.hset(profileKey, {
    username: username || "",
    profilePicture: profilePicture || "",
    gender: gender || "",
  });

  /**
   * Record initial heartbeat timestamp.
   */
  await redis.zadd(ONLINE_HEARTBEATS_KEY, Date.now(), String(userId));
    let sequence;
  /**
   * User was completely offline before this connection.
   *
   * Only now do we add them to the global online pool.
   */
  if (previousDeviceCount === 0) {
    /**
     * Generate a unique increasing position.
     *
     * Example:
     *
     * 1001 -> userA
     * 1002 -> userB
     * 1003 -> userC
     */
     sequence = await redis.incr(
      ONLINE_SEQUENCE_KEY
    );

    await redis.zadd(
      ONLINE_USERS_KEY,
      sequence,
      userId
    );
    // TOTAL ONLINE USERS
const totalOnline = await redis.zcard(
    ONLINE_USERS_KEY
  );
  console.log(
    `[ONLINE] User ${userId} came online | Total online: ${totalOnline}`
  );
    console.log(
      `[ONLINE] User ${userId} joined online pool at sequence ${sequence}`
    );
  }

  const socketCount = await redis.hlen(socketKey);

  console.log(
    `User ${userId} is online with ${socketCount} device(s)`
  );
  const totalOnline = await redis.zcard(ONLINE_USERS_KEY);

  return {
    isOnline: true,
    previousSocketId,
    socketCount,
    becameOnline: previousDeviceCount === 0,
    totalOnline,
    sequence,
     user: {
    userId,
    username: username || null,
    profilePicture: profilePicture || null,
    gender: gender || null,
    sequence,
  },
  };
}

/**
 * ============================================================
 * REMOVE SOCKET
 * ============================================================
 *
 * Remove a socket only if it is still the current
 * socket for that device.
 */
async function removeSocket(
  userId,
  deviceId,
  socketId
) {
  if (!userId || !deviceId || !socketId) {
    return;
  }

  const socketKey = getUserSocketKey(userId);
  const profileKey = getUserProfileKey(userId);

  /**
   * What socket is currently registered for
   * this device?
   */
  const currentSocketId = await redis.hget(
    socketKey,
    deviceId
  );

  /**
   * Device has already reconnected with another socket.
   *
   * IMPORTANT:
   *
   * Do not remove the new socket.
   */
 if (currentSocketId !== socketId) {
  const socketCount = await redis.hlen(socketKey);
  const totalOnline = await redis.zcard(ONLINE_USERS_KEY);

  return {
    isOnline: true,
    socketCount,
    totalOnline,
  };
}

  /**
   * Remove this device.
   */
  await redis.hdel(
    socketKey,
    deviceId
  );

  const socketCount = await redis.hlen(
    socketKey
  );

  /**
   * ==========================================================
   * USER COMPLETELY OFFLINE
   * ==========================================================
   *
   * No devices remain.
   */
  if (socketCount === 0) {
    /**
     * Remove socket hash.
     */
    await redis.del(socketKey);

    /**
     * Remove user from global online pool.
     */
    await redis.zrem(
      ONLINE_USERS_KEY,
      userId
    );

    /**
     * Remove cached profile.
     *
     * It will be recreated next time the user connects.
     */
    await redis.del(profileKey);

    /**
     * Remove from heartbeats.
     */
    await redis.zrem(ONLINE_HEARTBEATS_KEY, String(userId));

    console.log(
      `User ${userId} is now offline`
    );


 const totalOnline = await redis.zcard(ONLINE_USERS_KEY);

    return {
      isOnline: false,
      socketCount: 0,
      totalOnline,
      userId,

    };
  }

  /**
   * User still has another device connected.
   */
  await redis.zadd(ONLINE_HEARTBEATS_KEY, Date.now(), String(userId));

  console.log(
    `User ${userId} remains online with ${socketCount} device(s)`
  );
 const totalOnline = await redis.zcard(ONLINE_USERS_KEY);

  return {
    isOnline: true,
    socketCount,
    totalOnline,

  };
}

/**
 * ============================================================
 * IS USER ONLINE
 * ============================================================
 */
async function isUserOnline(userId) {
  if (!userId) return false;

  const count = await redis.hlen(
    getUserSocketKey(userId)
  );

  return count > 0;
}

/**
 * ============================================================
 * SOCKET COUNT
 * ============================================================
 */
async function getSocketCount(userId) {
  if (!userId) return 0;

  return redis.hlen(
    getUserSocketKey(userId)
  );
}

/**
 * ============================================================
 * ALL ACTIVE SOCKET IDS
 * ============================================================
 */
async function getUserSockets(userId) {
  if (!userId) return [];

  return redis.hvals(
    getUserSocketKey(userId)
  );
}

/**
 * ============================================================
 * GET SOCKET FOR DEVICE
 * ============================================================
 */
async function getDeviceSocket(
  userId,
  deviceId
) {
  if (!userId || !deviceId) {
    return null;
  }

  return redis.hget(
    getUserSocketKey(userId),
    deviceId
  );
}

/**
 * ============================================================
 * TOTAL ONLINE USERS
 * ============================================================
 *
 * ZCARD is very fast.
 *
 * Example:
 *
 * 4,827 users online
 */
async function getTotalOnlineUsers() {
  return redis.zcard(
    ONLINE_USERS_KEY
  );
}

/**
 * ============================================================
 * GET ONLINE USERS
 * ============================================================
 *
 * First request:
 *
 * getOnlineUsers(null, 100)
 *
 * Next request:
 *
 * getOnlineUsers(cursor, 100)
 *
 * Cursor is the sequence number of the
 * last user returned.
 */
async function getOnlineUsers(
  cursor = null,
  limit = 100
) {
  /**
   * Never allow the client to request
   * an unreasonable amount.
   */
  limit = Math.min(
    Math.max(Number(limit) || 100, 1),
    100
  );

  let entries;

  /**
   * ==========================================================
   * FIRST PAGE
   * ==========================================================
   */
  if (cursor === null || cursor === undefined) {
    entries = await redis.zrange(
      ONLINE_USERS_KEY,
      0,
      limit - 1,
      "WITHSCORES"
    );
  }

  /**
   * ==========================================================
   * NEXT PAGE
   * ==========================================================
   *
   * Get scores STRICTLY greater than cursor.
   *
   * The "(" is important.
   *
   * (100
   *
   * means:
   *
   * > 100
   */
  else {
    entries = await redis.zrangebyscore(
      ONLINE_USERS_KEY,
      `(${cursor}`,
      "+inf",
      "LIMIT",
      0,
      limit,
      "WITHSCORES"
    );
  }

  /**
   * Convert:
   *
   * [
   *   "userA",
   *   "100",
   *   "userB",
   *   "101"
   * ]
   *
   * into:
   *
   * [
   *   {
   *     userId: "userA",
   *     sequence: 100
   *   }
   * ]
   */
  const onlineEntries = [];

  for (
    let i = 0;
    i < entries.length;
    i += 2
  ) {
    onlineEntries.push({
      userId: entries[i],
      sequence: Number(entries[i + 1]),
    });
  }

  /**
   * ==========================================================
   * FETCH PROFILE DATA IN ONE PIPELINE
   * ==========================================================
   */
  const pipeline = redis.pipeline();

  for (const entry of onlineEntries) {
    pipeline.hgetall(
      getUserProfileKey(entry.userId)
    );
  }

  const profileResults =
    onlineEntries.length > 0
      ? await pipeline.exec()
      : [];

  /**
   * Build final users.
   */
  const users = onlineEntries.map(
    (entry, index) => {
      const profile =
        profileResults[index][1] || {};

      return {
        userId: entry.userId,

        username:
          profile.username || null,

        profilePicture:
          profile.profilePicture || null,

        gender:
          profile.gender || null,

        /**
         * This is the cursor position.
         */
        sequence: entry.sequence,
      };
    }
  );

  /**
   * Cursor for next request.
   */
  const nextCursor =
    users.length > 0
      ? users[users.length - 1].sequence
      : null;

  /**
   * Total online users.
   */
  const totalOnline =
    await redis.zcard(
      ONLINE_USERS_KEY
    );
const latestSequence = await redis.get(
  ONLINE_SEQUENCE_KEY
);
  return {
    users,
    nextCursor,
    totalOnline:totalOnline==0?1:totalOnline,

    /**
     * Useful for frontend.
     */
    latestSequence: latestSequence
    ? Number(latestSequence)
    : 0,

    hasMore:
      users.length === limit,
  };
}

/**
 * ============================================================
 * TOUCH HEARTBEATS (BATCH)
 * ============================================================
 * Renews active user timestamps in a single Redis pipeline.
 */
async function touchHeartbeats(userIds) {
  if (!userIds || userIds.length === 0) return;

  const now = Date.now();
  const pipeline = redis.pipeline();
  for (const userId of userIds) {
    if (userId) {
      pipeline.zadd(ONLINE_HEARTBEATS_KEY, now, String(userId));
    }
  }
  await pipeline.exec();
}

/**
 * ============================================================
 * SWEEP GHOST USERS
 * ============================================================
 * Removes users who have had no active connection / heartbeat
 * for more than HEARTBEAT_EXPIRATION_MS.
 * Also cleans legacy ghost users who have no heartbeat record.
 */
async function sweepGhostUsers() {
  const staleThreshold = Date.now() - HEARTBEAT_EXPIRATION_MS;

  // 1. Users whose heartbeat has expired (>60s)
  const deadUserIds = await redis.zrangebyscore(
    ONLINE_HEARTBEATS_KEY,
    "-inf",
    staleThreshold
  );

  // 2. Also check for any legacy ghost users in online:users with no heartbeat key
  const allOnline = await redis.zrange(ONLINE_USERS_KEY, 0, -1);
  const toRemove = new Set(deadUserIds);

  if (allOnline.length > 0) {
    const hbPipeline = redis.pipeline();
    for (const uid of allOnline) {
      hbPipeline.zscore(ONLINE_HEARTBEATS_KEY, uid);
    }
    const scores = await hbPipeline.exec();
    allOnline.forEach((uid, idx) => {
      // If score is null/undefined, this user has no heartbeat record -> stale ghost
      if (scores[idx] && scores[idx][1] === null) {
        toRemove.add(uid);
      }
    });
  }

  if (toRemove.size === 0) {
    const totalOnline = await redis.zcard(ONLINE_USERS_KEY);
    return { sweptCount: 0, totalOnline };
  }

  const pipeline = redis.pipeline();
  for (const uid of toRemove) {
    pipeline.zrem(ONLINE_USERS_KEY, uid);
    pipeline.zrem(ONLINE_HEARTBEATS_KEY, uid);
    pipeline.del(getUserSocketKey(uid));
    pipeline.del(getUserProfileKey(uid));
  }
  await pipeline.exec();

  const totalOnline = await redis.zcard(ONLINE_USERS_KEY);
  console.log(
    `[PRESENCE SWEEPER] Swept ${toRemove.size} ghost user(s). Total online: ${totalOnline}`
  );

  return {
    sweptCount: toRemove.size,
    sweptUserIds: Array.from(toRemove),
    totalOnline,
  };
}

module.exports = {
  addSocket,
  removeSocket,

  touchHeartbeats,
  sweepGhostUsers,

  isUserOnline,
  getSocketCount,
  getUserSockets,
  getDeviceSocket,

  getTotalOnlineUsers,
  getOnlineUsers,
};