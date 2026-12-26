const redis = require("../config/redis");

function tryParseJson(value, fallback) {
  if (!value || typeof value !== "string") return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

// ==================================================
// KEY PREFIXES & CONSTANTS
// ==================================================

const QUEUE_PREFIX = "mm:queue:";
const USER_PREFIX = "mm:user:";
const USER_MATCH_PREFIX = "mm:user-match:";
const MATCH_PREFIX = "mm:match:";
const RECENT_PREFIX = "mm:recent:";
const RELAX_QUEUE_KEY = "mm:language_relax_queue";

const QUEUE_USER_TTL = 60 * 15; // 15 minutes
const MATCH_TTL = 60 * 60 * 24; // 24 hours
const RECENT_TTL = 60 * 10; // 10 minutes
const LANGUAGE_TIMEOUT_MS = 10000; // 10 seconds
const LEASE_DURATION_MS = 15000; // 15 seconds

const MODES = ["AUDIO", "VIDEO", "TEXT"];
const GENDERS = ["MALE", "FEMALE", "OTHER"];
const PREFERENCES = ["ALL", "MALE", "FEMALE", "OTHER"];

// ==================================================
// KEY HELPERS
// ==================================================

const queueKey = (mode, gender, pref) => {
  if (!gender || !pref) {
    return `${QUEUE_PREFIX}${mode}`;
  }
  return `${QUEUE_PREFIX}${mode}:${gender}:${pref}`;
};
const queueInfoKey = (userId) => `${USER_PREFIX}${userId}:queue`;
const userMatchKey = (userId) => `${USER_MATCH_PREFIX}${userId}`;
const matchKey = (matchId) => `${MATCH_PREFIX}${matchId}`;
const recentKey = (userId) => `${RECENT_PREFIX}${userId}`;

// ==================================================
// LUA SCRIPTS DEFINITION
// ==================================================

const LUA_SCRIPTS = {
  mmAddToQueue: {
    numberOfKeys: 3,
    lua: `
      local userMatchKey = KEYS[1]
      local queueKey = KEYS[2]
      local queueInfoKey = KEYS[3]

      local uid = ARGV[1]
      local socketId = ARGV[2]
      local mode = ARGV[3]
      local userGender = ARGV[4]
      local preferredGender = ARGV[5]
      local now = ARGV[6]
      local ttl = tonumber(ARGV[7])
      local spokenLanguages = ARGV[8] or "[]"
      local preferredLanguages = ARGV[9] or '["ALL"]'

      local existingMatch = redis.call("GET", userMatchKey)
      if existingMatch then
          return 0
      end

      redis.call("ZADD", queueKey, "NX", now, uid)
      redis.call(
          "HSET", queueInfoKey,
          "userId", uid,
          "socketId", socketId,
          "mode", mode,
          "userGender", userGender,
          "preferredGender", preferredGender,
          "spokenLanguages", spokenLanguages,
          "preferredLanguages", preferredLanguages,
          "queueKey", queueKey,
          "joinedAt", now
      )
      redis.call("EXPIRE", queueInfoKey, ttl)

      return 1
    `,
  },
  mmRemoveFromQueues: {
    numberOfKeys: 4,
    lua: `
      local queueInfoKey = KEYS[1]
      local uid = ARGV[1]

      local qKey = redis.call("HGET", queueInfoKey, "queueKey")
      if qKey and qKey ~= "" then
          redis.call("ZREM", qKey, uid)
      end

      -- Clean up any legacy mode queues if passed as KEYS[2], KEYS[3], KEYS[4]
      if KEYS[2] and KEYS[2] ~= "" then redis.call("ZREM", KEYS[2], uid) end
      if KEYS[3] and KEYS[3] ~= "" then redis.call("ZREM", KEYS[3], uid) end
      if KEYS[4] and KEYS[4] ~= "" then redis.call("ZREM", KEYS[4], uid) end

      redis.call("DEL", queueInfoKey)

      return 1
    `,
  },
  mmPopAndFetch: {
    numberOfKeys: 1,
    lua: `
      local queue = KEYS[1]
      local prefix = ARGV[1]
      local count = tonumber(ARGV[2]) or 10

      if count <= 0 then return {} end

      local popped = redis.call("ZPOPMIN", queue, count)
      local result = {}

      for i = 1, #popped, 2 do
          local uid = popped[i]
          local score = popped[i + 1]
          local infoRaw = redis.call("HGETALL", prefix .. uid .. ":queue")

          if #infoRaw > 0 then
              local socketId = ""
              local mode = ""
              local userGender = ""
              local preferredGender = ""
              local qKey = ""
              local spokenLanguages = "[]"
              local preferredLanguages = '["ALL"]'
              for j = 1, #infoRaw, 2 do
                  if infoRaw[j] == "socketId" then socketId = infoRaw[j + 1] end
                  if infoRaw[j] == "mode" then mode = infoRaw[j + 1] end
                  if infoRaw[j] == "userGender" then userGender = infoRaw[j + 1] end
                  if infoRaw[j] == "preferredGender" then preferredGender = infoRaw[j + 1] end
                  if infoRaw[j] == "queueKey" then qKey = infoRaw[j + 1] end
                  if infoRaw[j] == "spokenLanguages" then spokenLanguages = infoRaw[j + 1] end
                  if infoRaw[j] == "preferredLanguages" then preferredLanguages = infoRaw[j + 1] end
              end
              table.insert(result, {uid, score, socketId, mode, userGender, preferredGender, qKey, "0", spokenLanguages, preferredLanguages})
          else
              table.insert(result, {uid, score, "", "", "", "", "", "1", "[]", '["ALL"]'})
          end
      end

      return result
    `,
  },
  mmRequeueUser: {
    numberOfKeys: 3,
    lua: `
      local userMatchKey = KEYS[1]
      local queueKey = KEYS[2]
      local queueInfoKey = KEYS[3]

      local uid = ARGV[1]
      local socketId = ARGV[2]
      local mode = ARGV[3]
      local userGender = ARGV[4]
      local preferredGender = ARGV[5]
      local joinedAt = ARGV[6]
      local ttl = tonumber(ARGV[7])
      local spokenLanguages = ARGV[8] or "[]"
      local preferredLanguages = ARGV[9] or '["ALL"]'

      local existingMatch = redis.call("GET", userMatchKey)
      if existingMatch then
          return 0
      end

      -- GHOST PREVENTION: Abort if user canceled while popped
      if redis.call("HEXISTS", queueInfoKey, "userId") == 0 then
          return 0
      end

      redis.call("ZADD", queueKey, joinedAt, uid)
      redis.call(
          "HSET", queueInfoKey,
          "userId", uid,
          "socketId", socketId,
          "mode", mode,
          "userGender", userGender,
          "preferredGender", preferredGender,
          "spokenLanguages", spokenLanguages,
          "preferredLanguages", preferredLanguages,
          "queueKey", queueKey,
          "joinedAt", joinedAt
      )
      redis.call("EXPIRE", queueInfoKey, ttl)

      return 1
    `,
  },
  mmUpdateQueueSocket: {
    numberOfKeys: 1,
    lua: `
      local queueInfoKey = KEYS[1]
      local socketId = ARGV[1]

      local exists = redis.call("HEXISTS", queueInfoKey, "userId")
      if exists == 0 then
          return 0
      end

      redis.call("HSET", queueInfoKey, "socketId", socketId)
      return 1
    `,
  },
  mmUpdateMatchSocket: {
    numberOfKeys: 2,
    lua: `
      local matchKey = KEYS[1]
      local userMatchKey = KEYS[2]

      local matchId = ARGV[1]
      local userId = ARGV[2]
      local socketId = ARGV[3]

      local current = redis.call("GET", userMatchKey)
      if current ~= matchId then
          return 0
      end

      local userA = redis.call("HGET", matchKey, "userA")
      if userA == userId then
          redis.call("HSET", matchKey, "socketA", socketId)
      else
          redis.call("HSET", matchKey, "socketB", socketId)
      end

      return 1
    `,
  },
  mmCreateMatch: {
    numberOfKeys: 7,
    lua: `
      local matchKey = KEYS[1]
      local userMatchA = KEYS[2]
      local userMatchB = KEYS[3]
      local queueA = KEYS[4]
      local queueB = KEYS[5]
      local queueInfoA = KEYS[6]
      local queueInfoB = KEYS[7]

      local matchId = ARGV[1]
      local mode = ARGV[2]
      local status = ARGV[3]
      local createdAt = ARGV[4]
      local userA = ARGV[5]
      local socketA = ARGV[6]
      local userB = ARGV[7]
      local socketB = ARGV[8]
      local matchTTL = tonumber(ARGV[9])

      local existingA = redis.call("GET", userMatchA)
      local existingB = redis.call("GET", userMatchB)

      if existingA or existingB then
          return 0
      end

      -- CANCEL PREVENTION: Abort if either user canceled while being popped
      local queuedA = redis.call("HEXISTS", queueInfoA, "userId")
      local queuedB = redis.call("HEXISTS", queueInfoB, "userId")
      if queuedA == 0 or queuedB == 0 then
          return 0
      end

      local reservedA = redis.call("SET", userMatchA, matchId, "NX", "EX", matchTTL)
      if not reservedA then
          return 0
      end

      local reservedB = redis.call("SET", userMatchB, matchId, "NX", "EX", matchTTL)
      if not reservedB then
          redis.call("DEL", userMatchA)
          return 0
      end

      redis.call(
          "HSET", matchKey,
          "matchId", matchId,
          "mode", mode,
          "status", status,
          "createdAt", createdAt,
          "userA", userA,
          "socketA", socketA,
          "userB", userB,
          "socketB", socketB
      )
      redis.call("EXPIRE", matchKey, matchTTL)

      if queueA and queueA ~= "" then
          redis.call("ZREM", queueA, userA)
      end
      local dynQueueA = redis.call("HGET", queueInfoA, "queueKey")
      if dynQueueA and dynQueueA ~= "" and dynQueueA ~= queueA then
          redis.call("ZREM", dynQueueA, userA)
      end

      if queueB and queueB ~= "" then
          redis.call("ZREM", queueB, userB)
      end
      local dynQueueB = redis.call("HGET", queueInfoB, "queueKey")
      if dynQueueB and dynQueueB ~= "" and dynQueueB ~= queueB then
          redis.call("ZREM", dynQueueB, userB)
      end

      redis.call("DEL", queueInfoA)
      redis.call("DEL", queueInfoB)

      return 1
    `,
  },
  mmDeleteMatch: {
    numberOfKeys: 3,
    lua: `
      local matchKey = KEYS[1]
      local userMatchA = KEYS[2]
      local userMatchB = KEYS[3]

      local matchId = ARGV[1]

      local currentA = redis.call("GET", userMatchA)
      local currentB = redis.call("GET", userMatchB)

      if currentA == matchId then
          redis.call("DEL", userMatchA)
      end

      if currentB == matchId then
          redis.call("DEL", userMatchB)
      end

      redis.call("DEL", matchKey)

      return 1
    `,
  },
  mmRememberRecentMatch: {
    numberOfKeys: 2,
    lua: `
      local recentA = KEYS[1]
      local recentB = KEYS[2]

      local userA = ARGV[1]
      local userB = ARGV[2]
      local expires = ARGV[3]
      local ttl = tonumber(ARGV[4])

      redis.call("ZADD", recentA, expires, userB)
      redis.call("EXPIRE", recentA, ttl)

      redis.call("ZADD", recentB, expires, userA)
      redis.call("EXPIRE", recentB, ttl)

      return 1
    `,
  },
  mmWasRecentlyMatched: {
    numberOfKeys: 1,
    lua: `
      local key = KEYS[1]
      local targetUser = ARGV[1]
      local now = tonumber(ARGV[2])

      redis.call("ZREMRANGEBYSCORE", key, 0, now)
      local score = redis.call("ZSCORE", key, targetUser)
      if not score then return 0 end

      if tonumber(score) > now then
          return 1
      end
      return 0
    `,
  },
  mmClaimExpiredRelaxTimers: {
    numberOfKeys: 1,
    lua: `
      local queueKey = KEYS[1]
      local now = tonumber(ARGV[1])
      local leaseTime = tonumber(ARGV[2])
      local limit = tonumber(ARGV[3]) or 50

      local expired = redis.call("ZRANGEBYSCORE", queueKey, 0, now, "LIMIT", 0, limit)
      local claimed = {}

      for i = 1, #expired do
          local uid = expired[i]
          redis.call("ZADD", queueKey, "XX", leaseTime, uid)
          table.insert(claimed, uid)
      end

      return claimed
    `,
  },
  mmUpdateLanguagesIfExists: {
    numberOfKeys: 1,
    lua: `
      local queueInfoKey = KEYS[1]
      local preferredLanguages = ARGV[1]

      if redis.call("HEXISTS", queueInfoKey, "userId") == 1 then
          redis.call("HSET", queueInfoKey, "preferredLanguages", preferredLanguages)
          return 1
      else
          return 0
      end
    `,
  },
};

// Register custom commands with ioredis instance
Object.entries(LUA_SCRIPTS).forEach(([name, definition]) => {
  if (typeof redis.defineCommand === "function" && !redis[name]) {
    redis.defineCommand(name, definition);
  }
});

// ==================================================
// MODULE METHODS
// ==================================================

async function addToQueue({
  userId,
  socketId,
  mode,
  userGender,
  preferredGender,
  spokenLanguages = [],
  preferredLanguages = ["ALL"],
}) {
  const uid = String(userId);
  const normalizedMode = String(mode).toUpperCase();
  const normalizedGender = String(userGender || "").toUpperCase();
  const normalizedPref = String(preferredGender || "ALL").toUpperCase();

  if (!MODES.includes(normalizedMode)) {
    throw new Error("Invalid matchmaking mode");
  }

  await removeFromQueues(uid);

  const bucket = queueKey(normalizedMode, normalizedGender, normalizedPref);
  const now = Date.now();
  const result = await redis.mmAddToQueue(
    userMatchKey(uid),
    bucket,
    queueInfoKey(uid),
    uid,
    String(socketId),
    normalizedMode,
    normalizedGender,
    normalizedPref,
    String(now),
    QUEUE_USER_TTL,
    JSON.stringify(spokenLanguages),
    JSON.stringify(preferredLanguages)
  );

  if (Number(result) !== 1) {
    throw new Error("User already has an active match");
  }

  return {
    userId: uid,
    socketId: String(socketId),
    mode: normalizedMode,
    userGender: normalizedGender,
    preferredGender: normalizedPref,
    spokenLanguages,
    preferredLanguages,
    queueKey: bucket,
    joinedAt: now,
  };
}

async function removeFromQueues(userId) {
  const uid = String(userId);

  await redis.mmRemoveFromQueues(
    queueInfoKey(uid),
    queueKey("AUDIO"),
    queueKey("VIDEO"),
    queueKey("TEXT"),
    uid
  );

  await cancelLanguageRelaxation(uid);
}

async function getQueuedUser(userId) {
  const uid = String(userId);
  const data = await redis.hgetall(queueInfoKey(uid));

  if (!data?.userId) {
    return null;
  }

  return {
    userId: data.userId,
    socketId: data.socketId,
    mode: data.mode,
    userGender: data.userGender,
    preferredGender: data.preferredGender,
    queueKey: data.queueKey,
    joinedAt: Number(data.joinedAt),
    spokenLanguages: tryParseJson(data.spokenLanguages, []),
    preferredLanguages: tryParseJson(data.preferredLanguages, ["ALL"]),
  };
}

async function popCandidates(targetQueueKey, count = 10) {
  if (!targetQueueKey) {
    return [];
  }

  const raw = await redis.mmPopAndFetch(
    targetQueueKey,
    USER_PREFIX,
    count
  );

  if (!raw?.length) {
    return [];
  }

  const parsed = raw.map(
    ([userId, score, socketId, userMode, userGender, preferredGender, qKey, stale, spokenRaw, prefRaw]) => ({
      userId,
      socketId,
      mode: userMode,
      userGender,
      preferredGender,
      queueKey: qKey || targetQueueKey,
      joinedAt: Number(score),
      stale: stale === "1",
      spokenLanguages: tryParseJson(spokenRaw, []),
      preferredLanguages: tryParseJson(prefRaw, ["ALL"]),
    })
  );

  const staleEntries = parsed.filter((item) => item.stale);
  if (staleEntries.length) {
    console.warn(
      "[MATCHMAKING] dropped stale queue entries:",
      staleEntries.map((item) => item.userId)
    );
  }

  return parsed
    .filter((item) => !item.stale)
    .map(
      ({
        userId,
        socketId,
        mode: itemMode,
        userGender,
        preferredGender,
        queueKey: itemQueueKey,
        joinedAt,
        spokenLanguages,
        preferredLanguages,
      }) => ({
        userId,
        socketId,
        mode: itemMode,
        userGender,
        preferredGender,
        queueKey: itemQueueKey,
        joinedAt,
        spokenLanguages,
        preferredLanguages,
      })
    );
}

async function requeueUser(user) {
  if (!user?.userId || !user?.mode) {
    return false;
  }

  const uid = String(user.userId);
  const mode = String(user.mode).toUpperCase();
  const userGender = String(user.userGender || "").toUpperCase();
  const preferredGender = String(user.preferredGender || "ALL").toUpperCase();
  const queue = user.queueKey || queueKey(mode, userGender, preferredGender);

  const result = await redis.mmRequeueUser(
    userMatchKey(uid),
    queue,
    queueInfoKey(uid),
    uid,
    String(user.socketId),
    mode,
    userGender,
    preferredGender,
    String(user.joinedAt),
    QUEUE_USER_TTL,
    JSON.stringify(user.spokenLanguages || []),
    JSON.stringify(user.preferredLanguages || ["ALL"])
  );

  return Number(result) === 1;
}

async function updateQueueSocket(userId, socketId) {
  const uid = String(userId);

  const result = await redis.mmUpdateQueueSocket(
    queueInfoKey(uid),
    String(socketId)
  );

  return Number(result) === 1;
}

async function updateMatchSocket(userId, matchId, socketId) {
  const uid = String(userId);

  const result = await redis.mmUpdateMatchSocket(
    matchKey(matchId),
    userMatchKey(uid),
    String(matchId),
    uid,
    String(socketId)
  );

  return Number(result) === 1;
}

async function wasRecentlyMatched(userA, userB) {
  const uidA = String(userA);
  const uidB = String(userB);

  const result = await redis.mmWasRecentlyMatched(
    recentKey(uidA),
    uidB,
    Date.now()
  );

  return Number(result) === 1;
}

async function rememberRecentMatch(userA, userB) {
  const uidA = String(userA);
  const uidB = String(userB);
  const expires = Date.now() + RECENT_TTL * 1000;

  await redis.mmRememberRecentMatch(
    recentKey(uidA),
    recentKey(uidB),
    uidA,
    uidB,
    String(expires),
    RECENT_TTL
  );

  return true;
}

async function createMatchAtomically(match, queueKeyA, queueKeyB) {
  const { matchId, mode, status, createdAt, userA, userB } = match;

  const uidA = String(userA.userId);
  const uidB = String(userB.userId);

  if (uidA === uidB) {
    return {
      created: false,
      reason: "SELF_MATCH",
    };
  }

  const qKeyA = queueKeyA || "";
  const qKeyB = queueKeyB || "";

  const result = await redis.mmCreateMatch(
    matchKey(matchId),
    userMatchKey(uidA),
    userMatchKey(uidB),
    qKeyA,
    qKeyB,
    queueInfoKey(uidA),
    queueInfoKey(uidB),
    matchId,
    mode,
    status,
    String(createdAt),
    uidA,
    String(userA.socketId),
    uidB,
    String(userB.socketId),
    MATCH_TTL
  );

  if (Number(result) !== 1) {
    return {
      created: false,
      reason: "USER_ALREADY_MATCHED",
    };
  }

  // Match was created successfully: clean up language relax timers for both participants
  await Promise.all([
    cancelLanguageRelaxation(uidA),
    cancelLanguageRelaxation(uidB),
  ]).catch((err) => {
    console.error("[MATCHMAKING] Failed to cancel language relaxation on match:", err);
  });

  return {
    created: true,
    match,
  };
}

async function getActiveMatch(userId) {
  const uid = String(userId);
  const matchId = await redis.get(userMatchKey(uid));

  if (!matchId) {
    return null;
  }

  const data = await redis.hgetall(matchKey(matchId));

  if (!data?.matchId) {
    await redis.del(userMatchKey(uid));
    return null;
  }

  return {
    matchId: data.matchId,
    mode: data.mode,
    status: data.status,
    createdAt: Number(data.createdAt),
    userA: {
      userId: data.userA,
      socketId: data.socketA,
    },
    userB: {
      userId: data.userB,
      socketId: data.socketB,
    },
  };
}

async function updateMatchStatus(matchId, status) {
  const key = matchKey(matchId);
  const exists = await redis.exists(key);

  if (!exists) {
    return false;
  }

  await redis.hset(key, "status", status);
  return true;
}

async function deleteMatch(match) {
  if (!match?.matchId) {
    return false;
  }

  const uidA = String(match.userA.userId);
  const uidB = String(match.userB.userId);

  await redis.mmDeleteMatch(
    matchKey(match.matchId),
    userMatchKey(uidA),
    userMatchKey(uidB),
    match.matchId
  );

  return true;
}

// ==================================================
// LANGUAGE RELAXATION HELPERS
// ==================================================

async function scheduleLanguageRelaxation(userId, targetRelaxAt) {
  const uid = String(userId);
  const relaxAt = targetRelaxAt || Date.now() + LANGUAGE_TIMEOUT_MS;
  await redis.zadd(RELAX_QUEUE_KEY, relaxAt, uid);
}

async function cancelLanguageRelaxation(userId) {
  if (!userId) return;
  await redis.zrem(RELAX_QUEUE_KEY, String(userId));
}

async function claimExpiredRelaxTimers(limit = 50) {
  const now = Date.now();
  const leaseTime = now + LEASE_DURATION_MS;
  return await redis.mmClaimExpiredRelaxTimers(
    RELAX_QUEUE_KEY,
    String(now),
    String(leaseTime),
    String(limit)
  );
}

async function updateQueuedUserLanguagesSafely(userId, preferredLanguages) {
  const uid = String(userId);
  const result = await redis.mmUpdateLanguagesIfExists(
    queueInfoKey(uid),
    JSON.stringify(preferredLanguages)
  );
  return Number(result) === 1;
}

module.exports = {
  tryParseJson,
  queueKey,
  addToQueue,
  removeFromQueues,
  getQueuedUser,
  popCandidates,
  requeueUser,
  updateQueueSocket,
  updateMatchSocket,
  wasRecentlyMatched,
  rememberRecentMatch,
  createMatchAtomically,
  getActiveMatch,
  updateMatchStatus,
  deleteMatch,
  scheduleLanguageRelaxation,
  cancelLanguageRelaxation,
  claimExpiredRelaxTimers,
  updateQueuedUserLanguagesSafely,
};