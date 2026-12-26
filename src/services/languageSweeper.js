const {
  claimExpiredRelaxTimers,
  getQueuedUser,
  updateQueuedUserLanguagesSafely,
  cancelLanguageRelaxation,
} = require("../matchmaking/matchmakingRepository");
const { attemptMatchForWaitingUser } = require("../matchmaking/matchmakingService");
const { notifyMatchParticipants } = require("../socket/matchmakingSocket");

let sweeperInterval = null;
let isSweeping = false;

/**
 * Sweeps users whose language relaxation timer (10s) has elapsed.
 * Atomically claims them using a 15-second visibility lease so no
 * two cluster nodes can process the same user.
 */
async function sweepExpiredLanguages(io) {
  if (isSweeping) return;
  isSweeping = true;

  try {
    const claimedUserIds = await claimExpiredRelaxTimers(50);
    if (!claimedUserIds || !claimedUserIds.length) {
      isSweeping = false;
      return;
    }

    const mmNamespace = io?.of?.("/matchmaking") || io;

    for (const userId of claimedUserIds) {
      try {
        // 1. Guard: check if user is still in the queue
        const queuedUser = await getQueuedUser(userId);
        if (!queuedUser) {
          await cancelLanguageRelaxation(userId);
          continue;
        }

        // 2. Safe write: update only if user queue record exists (prevents ghost hashes on cancel)
        const updated = await updateQueuedUserLanguagesSafely(userId, ["ALL"]);
        if (!updated) {
          await cancelLanguageRelaxation(userId);
          continue;
        }
        queuedUser.preferredLanguages = ["ALL"];

        // 3. Notify mobile client across cluster via Redis adapter
        if (queuedUser.socketId && mmNamespace) {
          mmNamespace.to(queuedUser.socketId).emit("match:expanded", {
            reason: "LANGUAGE_TIMEOUT",
            message: "Widening search to any language...",
          });
        }

        // 4. Search-only match attempt (Never re-queues, preserves original joinedAt)
        const result = await attemptMatchForWaitingUser(queuedUser);

        if (result?.status === "MATCHED" && result.match && mmNamespace) {
          await notifyMatchParticipants(mmNamespace, result.match);
        }

        // Processing finished: remove user from relax timer queue
        await cancelLanguageRelaxation(userId);
      } catch (userErr) {
        console.error(`[LanguageSweeper] Error processing user ${userId}:`, userErr);
        // If an unexpected error occurs, the 15-second lease will expire
        // and another healthy node will retry automatically.
      }
    }
  } catch (err) {
    console.error("[LanguageSweeper] Cycle error:", err);
  } finally {
    isSweeping = false;
  }
}

/**
 * Start language relaxation sweeper loop running every 1.5 seconds
 */
function startLanguageSweeper(io) {
  if (sweeperInterval) return;
  sweeperInterval = setInterval(() => {
    sweepExpiredLanguages(io).catch((err) => {
      console.error("[LanguageSweeper] Unhandled cycle error:", err);
    });
  }, 1500);
  sweeperInterval.unref();
  console.log("⏱️ Language relaxation sweeper started (interval: 1.5s)");
}

/**
 * Stop language relaxation sweeper loop
 */
function stopLanguageSweeper() {
  if (sweeperInterval) {
    clearInterval(sweeperInterval);
    sweeperInterval = null;
    console.log("⏱️ Language relaxation sweeper stopped");
  }
}

module.exports = {
  sweepExpiredLanguages,
  startLanguageSweeper,
  stopLanguageSweeper,
};
