const crypto = require("crypto");

const {
  queueKey,
  addToQueue,
  removeFromQueues,
  popCandidates,
  requeueUser,
  updateQueueSocket,
  updateMatchSocket,
  wasRecentlyMatched,
  rememberRecentMatch,
  createMatchAtomically,
  getActiveMatch,
  deleteMatch,
  scheduleLanguageRelaxation,
  cancelLanguageRelaxation,
} = require("./matchmakingRepository");

// ======================================================
// CONFIG
// ======================================================

const LANGUAGE_TIMEOUT_MS = 10000; // 10 seconds

const MODES = [
  "AUDIO",
  "VIDEO",
  "TEXT",
];

const GENDERS = [
  "MALE",
  "FEMALE",
  "OTHER",
];

const PREFERENCES = [
  "ALL",
  "MALE",
  "FEMALE",
  "OTHER",
];

const CANDIDATE_LIMIT = 10;

// ======================================================
// VALIDATION HELPERS
// ======================================================

function validateMode(mode) {
  const normalized =
    String(mode || "").toUpperCase();

  if (!MODES.includes(normalized)) {
    throw new Error(
      "Invalid matchmaking mode"
    );
  }

  return normalized;
}

function validateGender(gender) {
  const normalized =
    String(gender || "").toUpperCase();

  if (!GENDERS.includes(normalized)) {
    throw new Error(
      "Invalid user gender"
    );
  }

  return normalized;
}

function validatePreference(pref) {
  const normalized =
    String(pref || "ALL").toUpperCase();

  if (!PREFERENCES.includes(normalized)) {
    throw new Error(
      "Invalid preferred gender"
    );
  }

  return normalized;
}

function normalizeLanguages(input) {
  if (!input || input === "ALL") return ["ALL"];
  const list = Array.isArray(input) ? input : [input];
  const cleaned = list
    .filter((l) => typeof l === "string")
    .map((l) => l.trim().toLowerCase())
    .filter(Boolean);
  return cleaned.length ? cleaned : ["ALL"];
}

function getCommonLanguages(userA, userB) {
  const prefA = userA?.preferredLanguages || ["ALL"];
  const prefB = userB?.preferredLanguages || ["ALL"];
  const spokenA = userA?.spokenLanguages || [];
  const spokenB = userB?.spokenLanguages || [];

  const eligibleA = prefA.includes("ALL") ? spokenA : prefA;
  const eligibleB = prefB.includes("ALL") ? spokenB : prefB;

  if (
    !eligibleA.length ||
    !eligibleB.length ||
    eligibleA.includes("ALL") ||
    eligibleB.includes("ALL")
  ) {
    return ["ALL"];
  }

  const setB = new Set(eligibleB);
  return eligibleA.filter((l) => setB.has(l));
}

function getCandidateQueues(mode, userGender, preferredGender) {
  const targetGenders =
    preferredGender === "ALL" ? GENDERS : [preferredGender];
  const queues = [];

  for (const target of targetGenders) {
    // 1. Target gender candidates specifically looking for my gender
    queues.push(queueKey(mode, target, userGender));
    // 2. Target gender candidates looking for ALL
    queues.push(queueKey(mode, target, "ALL"));
  }

  return Array.from(new Set(queues));
}

// ======================================================
// START MATCHMAKING
// ======================================================

async function startMatch({
  userId,
  socketId,
  mode,
  userGender,
  preferredGender = "ALL",
  spokenLanguages = [],
  preferredLanguages = "ALL",
}) {
  const uid = String(userId);

  const normalizedMode =
    validateMode(mode);
  const normalizedGender =
    validateGender(userGender);
  const normalizedPref =
    validatePreference(preferredGender);
  const normalizedSpoken =
    normalizeLanguages(spokenLanguages);
  const normalizedPrefLangs =
    normalizeLanguages(preferredLanguages);

  // ==================================================
  // 0. ALREADY MATCHED?
  // ==================================================
  //
  // If the caller (e.g. after a reconnect, or a double
  // "start" click) already has an active match, hand it
  // back instead of throwing. The socket layer treats
  // this the same as a freshly-created match.
  // ==================================================

  const existingMatch =
    await getActiveMatchForUser(uid);

  if (existingMatch) {
    return {
      status: "MATCHED",
      match: existingMatch,
    };
  }

  // ==================================================
  // 1. ADD USER TO QUEUE
  // ==================================================

  const user = await addToQueue({
    userId: uid,
    socketId,
    mode: normalizedMode,
    userGender: normalizedGender,
    preferredGender: normalizedPref,
    spokenLanguages: normalizedSpoken,
    preferredLanguages: normalizedPrefLangs,
  });

  // ==================================================
  // 2. POP CANDIDATES FROM COMPATIBLE QUEUES
  // ==================================================

  const candidateQueues = getCandidateQueues(
    normalizedMode,
    normalizedGender,
    normalizedPref
  );

  let candidates = [];
  for (const qKey of candidateQueues) {
    const popped = await popCandidates(qKey, CANDIDATE_LIMIT);
    if (popped?.length) {
      candidates.push(...popped);
      if (candidates.length >= CANDIDATE_LIMIT) {
        break;
      }
    }
  }

  // ==================================================
  // 3. NO CANDIDATES
  // ==================================================

  if (!candidates?.length) {
    const requeued = await requeueUser(user);
    if (requeued && !normalizedPrefLangs.includes("ALL")) {
      await scheduleLanguageRelaxation(uid, user.joinedAt + LANGUAGE_TIMEOUT_MS);
    }

    return {
      status: "WAITING",
      user,
    };
  }

  // ==================================================
  // 4. REMOVE SELF
  // ==================================================

  const validCandidates =
    candidates.filter((candidate) => {
      if (!candidate) {
        return false;
      }

      return (
        String(candidate.userId) !== uid
      );
    });

  // Only ourselves was found.
  if (!validCandidates.length) {
    const requeued = await requeueUser(user);
    if (requeued && !normalizedPrefLangs.includes("ALL")) {
      await scheduleLanguageRelaxation(uid, user.joinedAt + LANGUAGE_TIMEOUT_MS);
    }

    return {
      status: "WAITING",
      user,
    };
  }

  // ==================================================
  // 4.1 LANGUAGE FILTER (MUTUAL CHECK)
  // ==================================================

  const compatibleCandidates = [];
  for (const candidate of validCandidates) {
    const common = getCommonLanguages(
      { spokenLanguages: normalizedSpoken, preferredLanguages: normalizedPrefLangs },
      { spokenLanguages: candidate.spokenLanguages, preferredLanguages: candidate.preferredLanguages }
    );
    if (common.length > 0) {
      candidate.matchedLanguage = common[0];
      compatibleCandidates.push(candidate);
    }
  }

  if (!compatibleCandidates.length) {
    // Requeue all popped candidates
    const requeuePromises = candidates
      .filter((candidate) => candidate && String(candidate.userId) !== uid)
      .map((candidate) => requeueUser(candidate));
    if (requeuePromises.length) {
      await Promise.all(requeuePromises);
    }

    const requeued = await requeueUser(user);
    if (requeued && !normalizedPrefLangs.includes("ALL")) {
      await scheduleLanguageRelaxation(uid, user.joinedAt + LANGUAGE_TIMEOUT_MS);
    }

    return {
      status: "WAITING",
      user,
    };
  }

  // ==================================================
  // 5. CHECK RECENT PARTNERS
  // ==================================================
  //
  // We prefer:
  //
  //   1. Someone we have NOT recently matched
  //   2. A recent partner only as fallback
  //
  // ==================================================

  const recentCheckResults =
    await Promise.all(
      compatibleCandidates.map(
        (candidate) =>
          wasRecentlyMatched(
            uid,
            candidate.userId
          )
      )
    );

  const freshCandidates = [];
  const recentCandidates = [];

  for (
    let i = 0;
    i < compatibleCandidates.length;
    i++
  ) {
    const candidate =
      compatibleCandidates[i];

    if (recentCheckResults[i]) {
      recentCandidates.push(
        candidate
      );
    } else {
      freshCandidates.push(
        candidate
      );
    }
  }

  // ==================================================
  // 6. CANDIDATE ORDER
  // ==================================================
  //
  // Fresh candidates are always tried first.
  //
  // If every fresh candidate is taken concurrently,
  // we eventually try recent candidates as fallback.
  //
  // ==================================================

  const candidatesToTry = [
    ...freshCandidates,
    ...recentCandidates,
  ];

  let selectedCandidate = null;
  let matched = null;

  // ==================================================
  // 7. ATOMICALLY TRY CANDIDATES
  // ==================================================
  //
  // The previous checks are only hints.
  //
  // createMatchAtomically() is the final authority.
  //
  // Another worker may have matched the candidate
  // between popCandidates() and this point.
  //
  // ==================================================

  for (
    const candidate of candidatesToTry
  ) {
    const match = {
      matchId:
        crypto.randomUUID(),

      mode: normalizedMode,

      status: "MATCHED",

      createdAt: Date.now(),

      matchedLanguage:
        candidate.matchedLanguage || "ALL",

      userA: {
        userId:
          String(candidate.userId),

        socketId:
          candidate.socketId,
      },

      userB: {
        userId: uid,

        socketId,
      },
    };

    const userAQueue =
      candidate.queueKey ||
      queueKey(
        normalizedMode,
        candidate.userGender,
        candidate.preferredGender
      );
    const userBQueue =
      user.queueKey ||
      queueKey(
        normalizedMode,
        normalizedGender,
        normalizedPref
      );

    const result =
      await createMatchAtomically(
        match,
        userAQueue,
        userBQueue
      );

    if (result?.created) {
      selectedCandidate =
        candidate;

      matched = match;

      break;
    }

    // Candidate was taken by another worker.
    // Try the next candidate.
  }

  // ==================================================
  // 8. REQUEUE UNUSED CANDIDATES
  // ==================================================
  //
  // We popped these users from Redis.
  //
  // Everyone except:
  //
  // - ourselves
  // - successfully matched candidate
  //
  // must go back into the queue.
  //
  // ==================================================

  const requeuePromises = [];

  for (
    const candidate of candidates
  ) {
    if (!candidate) {
      continue;
    }

    const candidateId =
      String(candidate.userId);

    // Never queue ourselves here.
    if (candidateId === uid) {
      continue;
    }

    // Don't requeue the candidate we matched.
    if (
      selectedCandidate &&
      candidateId ===
        String(
          selectedCandidate.userId
        )
    ) {
      continue;
    }

    requeuePromises.push(
      requeueUser(candidate)
    );
  }

  if (requeuePromises.length) {
    await Promise.all(
      requeuePromises
    );
  }

  // ==================================================
  // 9. NO MATCH
  // ==================================================

  if (!matched) {
    const requeued = await requeueUser(user);
    if (requeued && !normalizedPrefLangs.includes("ALL")) {
      await scheduleLanguageRelaxation(uid, user.joinedAt + LANGUAGE_TIMEOUT_MS);
    }

    return {
      status: "WAITING",
      user,
    };
  }

  // ==================================================
  // 10. REMEMBER RECENT MATCH
  // ==================================================

  await rememberRecentMatch(
    selectedCandidate.userId,
    uid
  );

  // ==================================================
  // 11. MATCH FOUND
  // ==================================================

  return {
    status: "MATCHED",
    match: matched,
  };
}

// ======================================================
// ATTEMPT MATCH FOR WAITING USER (SEARCH-ONLY)
// ======================================================

async function attemptMatchForWaitingUser(queuedUser) {
  if (!queuedUser?.userId) {
    return { status: "WAITING" };
  }

  const uid = String(queuedUser.userId);

  const existingMatch = await getActiveMatchForUser(uid);
  if (existingMatch) {
    return {
      status: "MATCHED",
      match: existingMatch,
    };
  }

  const candidateQueues = getCandidateQueues(
    queuedUser.mode,
    queuedUser.userGender,
    queuedUser.preferredGender
  );

  let candidates = [];
  for (const qKey of candidateQueues) {
    const popped = await popCandidates(qKey, CANDIDATE_LIMIT);
    if (popped?.length) {
      candidates.push(...popped);
      if (candidates.length >= CANDIDATE_LIMIT) {
        break;
      }
    }
  }

  const validCandidates = candidates.filter(
    (candidate) => candidate && String(candidate.userId) !== uid
  );

  let selectedCandidate = null;
  let matched = null;

  if (validCandidates.length) {
    // 1. Mutual language filter: waiting user is relaxed to ["ALL"],
    // but candidate's preference is strictly enforced!
    const compatibleCandidates = [];
    for (const candidate of validCandidates) {
      const common = getCommonLanguages(
        { spokenLanguages: queuedUser.spokenLanguages, preferredLanguages: ["ALL"] },
        { spokenLanguages: candidate.spokenLanguages, preferredLanguages: candidate.preferredLanguages }
      );
      if (common.length > 0) {
        candidate.matchedLanguage = common[0];
        compatibleCandidates.push(candidate);
      }
    }

    if (compatibleCandidates.length) {
      // 2. Check recent partners
      const recentCheckResults = await Promise.all(
        compatibleCandidates.map((candidate) =>
          wasRecentlyMatched(uid, candidate.userId)
        )
      );

      const freshCandidates = [];
      const recentCandidates = [];
      for (let i = 0; i < compatibleCandidates.length; i++) {
        if (recentCheckResults[i]) {
          recentCandidates.push(compatibleCandidates[i]);
        } else {
          freshCandidates.push(compatibleCandidates[i]);
        }
      }

      const candidatesToTry = [...freshCandidates, ...recentCandidates];

      for (const candidate of candidatesToTry) {
        const match = {
          matchId: crypto.randomUUID(),
          mode: queuedUser.mode,
          status: "MATCHED",
          createdAt: Date.now(),
          matchedLanguage: candidate.matchedLanguage || "ALL",
          userA: {
            userId: String(candidate.userId),
            socketId: candidate.socketId,
          },
          userB: {
            userId: uid,
            socketId: queuedUser.socketId,
          },
        };

        const userAQueue =
          candidate.queueKey ||
          queueKey(queuedUser.mode, candidate.userGender, candidate.preferredGender);
        const userBQueue =
          queuedUser.queueKey ||
          queueKey(queuedUser.mode, queuedUser.userGender, queuedUser.preferredGender);

        const result = await createMatchAtomically(match, userAQueue, userBQueue);

        if (result?.created) {
          selectedCandidate = candidate;
          matched = match;
          break;
        }
      }
    }
  }

  // 3. Requeue ALL popped candidates EXCEPT the one who was successfully matched.
  // If the waiting user herself was popped from her own queue and wasn't matched,
  // she MUST go back with her original joinedAt!
  const requeuePromises = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const candidateId = String(candidate.userId);

    if (selectedCandidate && candidateId === String(selectedCandidate.userId)) {
      continue;
    }

    if (matched && candidateId === uid) {
      continue;
    }

    requeuePromises.push(requeueUser(candidate));
  }

  if (requeuePromises.length) {
    await Promise.all(requeuePromises);
  }

  if (!matched) {
    return {
      status: "WAITING",
    };
  }

  await rememberRecentMatch(selectedCandidate.userId, uid);

  return {
    status: "MATCHED",
    match: matched,
  };
}

// ======================================================
// CANCEL MATCHMAKING
// ======================================================

async function cancelMatchmaking(
  userId
) {
  if (!userId) {
    return false;
  }

  const uid = String(userId);

  await removeFromQueues(uid);

  return true;
}

// ======================================================
// END MATCH
// ======================================================

async function endMatch(
  userId,
  reason = "ENDED"
) {
  if (!userId) {
    return null;
  }

  const uid = String(userId);

  // ----------------------------------------------
  // Get current active match
  // ----------------------------------------------

  const match =
    await getActiveMatch(uid);

  if (!match) {
    return null;
  }

  // ----------------------------------------------
  // Update returned object
  // ----------------------------------------------

  match.status = "ENDED";

  match.endReason = reason;

  match.endedAt = Date.now();

  // ----------------------------------------------
  // Remove active match
  // ----------------------------------------------

  await deleteMatch(match);

  return match;
}

// ======================================================
// GET ACTIVE MATCH
// ======================================================

async function getActiveMatchForUser(
  userId
) {
  if (!userId) {
    return null;
  }

  return getActiveMatch(
    String(userId)
  );
}

// ======================================================
// SYNC SOCKET (called on connect/reconnect)
// ======================================================
//
// A user's socket.id changes on every reconnect. Queue
// entries and match records store socketId at the point
// they were written, so after a reconnect those stored
// ids point at a dead socket until something refreshes
// them. This should be called once per connection, right
// after the userId is known.
//
// Returns one of:
//   { status: "MATCHED", match }  - socket updated on an active match
//   { status: "WAITING" }         - socket updated on a queued search
//   { status: "IDLE" }            - user has no match and isn't queued
//
// ======================================================

async function syncSocket(
  userId,
  socketId
) {
  if (!userId) {
    return { status: "IDLE" };
  }

  const uid = String(userId);

  const activeMatch =
    await getActiveMatchForUser(uid);

  if (activeMatch) {
    await updateMatchSocket(
      uid,
      activeMatch.matchId,
      socketId
    );

    return {
      status: "MATCHED",
      match: activeMatch,
    };
  }

  const wasWaiting =
    await updateQueueSocket(
      uid,
      socketId
    );

  if (wasWaiting) {
    return { status: "WAITING" };
  }

  return { status: "IDLE" };
}

// ======================================================
// EXPORTS
// ======================================================

module.exports = {
  startMatch,
  attemptMatchForWaitingUser,
  normalizeLanguages,
  getCommonLanguages,
  cancelMatchmaking,
  endMatch,
  getActiveMatch:
   getActiveMatchForUser,
  syncSocket,
};
