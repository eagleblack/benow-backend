const {
  startMatch,
  cancelMatchmaking,
  endMatch,
  getActiveMatch,
  syncSocket,
} = require("../matchmaking/matchmakingService");
const {
  createParticipantToken,
} = require("../services/livekitService");
const redis = require("../config/redis");
const pool = require("../config/db");
// ======================================================
// CONFIG
// ======================================================
const { randomUUID } = require("crypto");
// How long to wait after a disconnect before treating an
// active match as truly over. Gives mobile clients time to
// reconnect (wifi/cell handoff, app backgrounding, etc.)
// and re-sync onto the match without losing it.
const DISCONNECT_GRACE_MS = 12000;

/**
 * Resolves a partner user's profile across cluster nodes.
 * Checks local in-memory socket first; falls back to Redis cached profile.
 */
async function getPartnerProfile(userId, localSocket) {
  if (localSocket?.username) {
    return {
      username: localSocket.username,
      profilePicture: localSocket.profilePicture || null,
    };
  }

  try {
    const cached = await redis.hgetall(`online:profile:${userId}`);
    if (cached && cached.username) {
      return {
        username: cached.username,
        profilePicture: cached.profilePicture || null,
      };
    }
  } catch (err) {
    console.error(`[MATCHMAKING] Failed to load cached profile for user ${userId}:`, err);
  }

  // 3. Database Fallback (guarantees profile resolution across all cluster nodes)
  try {
    const dbRes = await pool.query(
      "SELECT username, profile_image FROM users WHERE user_id = $1",
      [userId]
    );
    if (dbRes.rows[0]) {
      return {
        username: dbRes.rows[0].username,
        profilePicture: dbRes.rows[0].profile_image || null,
      };
    }
  } catch (dbErr) {
    console.error(`[MATCHMAKING] Failed to query DB profile for user ${userId}:`, dbErr);
  }

  return {
    username: localSocket?.username || null,
    profilePicture: localSocket?.profilePicture || null,
  };
}

/**
 * Shared notification helper that sends identical match:found payloads
 * to both users across cluster nodes.
 */
async function notifyMatchParticipants(matchmakingNamespace, match) {
  const { userA, userB, mode, matchId, matchedLanguage } = match;

  let livekitA = null;
  let livekitB = null;

  if (mode === "AUDIO" || mode === "VIDEO") {
    [livekitA, livekitB] = await Promise.all([
      createParticipantToken(matchId, userA.userId),
      createParticipantToken(matchId, userB.userId),
    ]);
  }

  const socketA = matchmakingNamespace.sockets.get(userA.socketId);
  const socketB = matchmakingNamespace.sockets.get(userB.socketId);

  const [profileA, profileB] = await Promise.all([
    getPartnerProfile(userA.userId, socketA),
    getPartnerProfile(userB.userId, socketB),
  ]);

  const payloadA = {
    matchId,
    mode,
    partnerId: userB.userId,
    partnerUsername: profileB.username,
    partnerProfilePicture: profileB.profilePicture,
    matchedLanguage: matchedLanguage || "ALL",
  };

  const payloadB = {
    matchId,
    mode,
    partnerId: userA.userId,
    partnerUsername: profileA.username,
    partnerProfilePicture: profileA.profilePicture,
    matchedLanguage: matchedLanguage || "ALL",
  };

  if (livekitA) {
    payloadA.livekit = livekitA;
  }
  if (livekitB) {
    payloadB.livekit = livekitB;
  }

  matchmakingNamespace.to(userA.socketId).emit("match:found", payloadA);
  matchmakingNamespace.to(userB.socketId).emit("match:found", payloadB);
}

// ======================================================
// INITIALIZE MATCHMAKING SOCKET
// ======================================================

function initMatchmakingSocket(
  matchmakingNamespace
) {
  matchmakingNamespace.on(
    "connection",
    async (socket) => {
      const userId =
        socket.userId;

      console.log(
        "[MATCHMAKING] connected:",
        socket.id,
        "user:",
        userId
      );

      // ==================================================
      // SYNC ON CONNECT / RECONNECT
      // ==================================================
      //
      // The client's socket.id changes on every reconnect.
      // Refresh whatever the server has on file for this
      // user (queued search or active match) and, if there
      // is an active match, resend match:found so the
      // client doesn't have to guess it still exists.
      // ==================================================

      if (userId) {
        try {
          const sync =
            await syncSocket(
              userId,
              socket.id
            );

          if (
            sync.status === "MATCHED"
          ) {
         
            const match =
              sync.match;

            const partnerId =
              String(
                match.userA.userId
              ) === String(userId)
                ? match.userB.userId
                : match.userA.userId;
                const partnerSocket = matchmakingNamespace.sockets.get(
  String(match.userA.userId) === String(userId)
    ? match.userB.socketId
    : match.userA.socketId
);
  const partnerProfile = await getPartnerProfile(partnerId, partnerSocket);
  const payload = {
  matchId: match.matchId,
  mode: match.mode,
  partnerId,
  partnerUsername: partnerProfile.username,
  partnerProfilePicture: partnerProfile.profilePicture,
  matchedLanguage: match.matchedLanguage || "ALL",
};

if (
  match.mode === "AUDIO" ||
  match.mode === "VIDEO"
) {
  payload.livekit = await createParticipantToken(
    match.matchId,
    userId
  );
}

socket.emit("match:found", payload);
          
          } else if (
            sync.status === "WAITING"
          ) {
            socket.emit(
              "match:waiting",
              {}
            );
          }
        } catch (error) {
          console.error(
            "[MATCHMAKING] sync error:",
            error
          );
        }
      }

      // ==================================================
      // START SEARCH
      // ==================================================

      socket.on(
        "match:start",
        async ({ mode, preferredGender = "ALL", preferredLanguages = "ALL" } = {}, ack) => {
          try {
            if (!userId) {
              const errPayload = {
                code: "UNAUTHENTICATED",
                message: "Authentication required",
              };
              ack?.({ success: false, ...errPayload });
              socket.emit("match:error", errPayload);
              return;
            }

            // ------------------------------------------
            // Resolve user gender (token or DB fallback)
            // ------------------------------------------
            let userGender = socket.gender;
            if (!userGender) {
              try {
                const dbRes = await pool.query(
                  "SELECT gender FROM users WHERE user_id = $1",
                  [userId]
                );
                if (dbRes.rows[0]?.gender) {
                  userGender = String(dbRes.rows[0].gender).toUpperCase();
                  socket.gender = userGender;
                }
              } catch (dbErr) {
                console.error("[MATCHMAKING] Failed to fetch user gender from DB:", dbErr);
              }
            }

            if (!userGender) {
              const errPayload = {
                code: "GENDER_REQUIRED",
                message: "User gender is required for matchmaking",
              };
              ack?.({ success: false, ...errPayload });
              socket.emit("match:error", errPayload);
              return;
            }

            // ------------------------------------------
            // Resolve user languages (token or DB fallback)
            // ------------------------------------------
            let spokenLanguages = socket.languages;
            if (!spokenLanguages || spokenLanguages.length === 0) {
              try {
                const dbRes = await pool.query(
                  "SELECT languages FROM users WHERE user_id = $1",
                  [userId]
                );
                if (dbRes.rows[0]?.languages) {
                  spokenLanguages = dbRes.rows[0].languages;
                  socket.languages = spokenLanguages;
                }
              } catch (dbErr) {
                console.error("[MATCHMAKING] Failed to fetch user languages from DB:", dbErr);
              }
            }

            // ------------------------------------------
            // Start matchmaking
            // ------------------------------------------

            console.log("[SERVER] match:start", {
              userId,
              userGender,
              spokenLanguages: spokenLanguages || [],
              mode,
              preferredGender,
              preferredLanguages,
              socketId: socket.id,
            });

            const result =
              await startMatch({
                userId,
                socketId:
                  socket.id,
                mode,
                userGender,
                preferredGender,
                spokenLanguages: spokenLanguages || [],
                preferredLanguages,
              });

            // ------------------------------------------
            // Waiting
            // ------------------------------------------

            if (
              result.status ===
              "WAITING"
            ) {
              ack?.({
                success: true,
                status: "WAITING",
                mode: result.user.mode,
              });

              socket.emit(
                "match:waiting",
                {
                  mode:
                    result.user.mode,
                }
              );

              return;
            }

            // ------------------------------------------
            // Match found
            // ------------------------------------------

            if (
              result.status !==
              "MATCHED"
            ) {
              return;
            }

            const match =
              result.match;

            if (!match) {
              console.error(
                "[MATCHMAKING] MATCHED without match"
              );

              const errPayload = {
                code: "INVALID_MATCH_RESULT",
                message: "Match creation failed",
              };
              ack?.({ success: false, ...errPayload });
              socket.emit("match:error", errPayload);

              return;
            }

            ack?.({
              success: true,
              status: "MATCHED",
              matchId: match.matchId,
            });

            await notifyMatchParticipants(matchmakingNamespace, match);

          } catch (error) {
            console.error(
              "[MATCHMAKING] start error:",
              error
            );

            ack?.({
              success: false,
              code: "MATCH_START_FAILED",
              message:
                error?.message ||
                "Unable to start matchmaking",
            });

            socket.emit(
              "match:error",
              {
                code:
                  "MATCH_START_FAILED",

                message:
                  error?.message ||
                  "Unable to start matchmaking",
              }
            );
          }
        }
      );

      // ==================================================
      // CANCEL SEARCH
      // ==================================================

      socket.on(
        "match:cancel",
        async () => {
          console.log("Cnaceling match ")
          try {
            if (!userId) {
              return;
            }

            await cancelMatchmaking(
              userId
            );

            socket.emit(
              "match:cancelled"
            );
          } catch (error) {
            console.error(
              "[MATCHMAKING] cancel error:",
              error
            );

            socket.emit(
              "match:error",
              {
                code:
                  "MATCH_CANCEL_FAILED",

                message:
                  "Unable to cancel matchmaking",
              }
            );
          }
        }
      );

      // ==================================================
      // END MATCH
      // ==================================================

      socket.on(
        "match:end",
        async ({
          reason = "ENDED",
        } = {}) => {
          console.log("match ended" )
          try {
            if (!userId) {
              return;
            }

            const match =
              await endMatch(
                userId,
                reason
              );

            if (!match) {
              return;
            }

            const currentUserId =
              String(userId);

            const otherUser =
              String(
                match.userA.userId
              ) === currentUserId
                ? match.userB
                : match.userA;

            // ------------------------------------------
            // Notify partner
            // ------------------------------------------

            matchmakingNamespace
              .to(otherUser.socketId)
              .emit(
                "match:ended",
                {
                  matchId:
                    match.matchId,

                  reason,
                }
              );

            // ------------------------------------------
            // Notify current user
            // ------------------------------------------

            socket.emit(
              "match:ended",
              {
                matchId:
                  match.matchId,

                reason,
              }
            );
          } catch (error) {
            console.error(
              "[MATCHMAKING] end error:",
              error
            );
          }
        }
      );

      // ==================================================
      // DISCONNECT
      // ==================================================

      socket.on(
        "disconnect",
        async (reason) => {
          console.log(
            "[MATCHMAKING] disconnected:",
            socket.id,
            "user:",
            userId,
            "reason:",
            reason
          );

          try {
            if (!userId) {
              return;
            }

            // ------------------------------------------
            // IMPORTANT:
            //
            // Before cleaning up, verify that this socket
            // is still the socket stored in the active
            // match.
            // ------------------------------------------

            const activeMatch =
              await getActiveMatch(
                userId
              );

            if (activeMatch) {
              const isCurrentSocket =
                activeMatch.userA.socketId ===
                  socket.id ||
                activeMatch.userB.socketId ===
                  socket.id;

              // ----------------------------------------
              // If this socket isn't part of the active
              // match, don't end the match. (Most likely
              // this is a stale/duplicate socket and a
              // newer one already synced onto the match.)
              // ----------------------------------------

              if (!isCurrentSocket) {
                console.log(
                  "[MATCHMAKING] stale socket disconnected; ignoring match cleanup:",
                  socket.id
                );

                return;
              }

              // ----------------------------------------
              // Grace period: don't end the match the
              // instant the socket drops. Mobile clients
              // regularly blip (backgrounding, cell/wifi
              // handoff) and reconnect within seconds. If
              // they reconnect and sync back onto this
              // same match before the timer fires, we
              // leave the match alone.
              // ----------------------------------------

              const matchIdAtDisconnect =
                activeMatch.matchId;

              setTimeout(async () => {
                try {
                  const stillActive =
                    await getActiveMatch(
                      userId
                    );

                  if (
                    !stillActive ||
                    stillActive.matchId !==
                      matchIdAtDisconnect
                  ) {
                    // Match already ended, or replaced by
                    // a newer one - nothing to clean up.
                    return;
                  }

                  const stillSameSocket =
                    stillActive.userA
                      .socketId ===
                      socket.id ||
                    stillActive.userB
                      .socketId ===
                      socket.id;

                  if (!stillSameSocket) {
                    // A reconnect already synced a new
                    // socketId onto this match - the user
                    // is back, don't end it.
                    return;
                  }

                  await cancelMatchmaking(
                    userId
                  );

                  const endedMatch =
                    await endMatch(
                      userId,
                      "SOCKET_DISCONNECTED"
                    );

                  if (!endedMatch) {
                    return;
                  }

                  const currentUserId =
                    String(userId);

                  const otherUser =
                    String(
                      endedMatch.userA
                        .userId
                    ) === currentUserId
                      ? endedMatch.userB
                      : endedMatch.userA;

                  matchmakingNamespace
                    .to(
                      otherUser.socketId
                    )
                    .emit(
                      "match:ended",
                      {
                        matchId:
                          endedMatch.matchId,

                        reason:
                          "PARTNER_DISCONNECTED",
                      }
                    );
                } catch (error) {
                  console.error(
                    "[MATCHMAKING] disconnect grace-period error:",
                    error
                  );
                }
              }, DISCONNECT_GRACE_MS);

              return;
            }

            // ------------------------------------------
            // Not in an active match - just remove from
            // the waiting queue immediately, no grace
            // period needed.
            // ------------------------------------------

            await cancelMatchmaking(
              userId
            );
          } catch (error) {
            console.error(
              "[MATCHMAKING] disconnect error:",
              error
            );
          }
        }
      );

      //ONE TO ONE CHAT 
  socket.on("chat:send", async ({ matchId, text }, ack) => {
  try {
    if (!userId || !matchId || !text?.trim()) {
      ack?.({
        success: false,
        error: "INVALID_MESSAGE",
      });

      return;
    }

    const cleanText = text.trim();

    // Basic server-side protection
    if (cleanText.length > 2000) {
      ack?.({
        success: false,
        error: "MESSAGE_TOO_LONG",
      });

      return;
    }

    const match = await getActiveMatch(userId);

    if (!match || match.matchId !== matchId) {
      ack?.({
        success: false,
        error: "MATCH_NOT_ACTIVE",
      });

      return;
    }

    const isUserA =
      String(match.userA.userId) === String(userId);

    const otherUser = isUserA
      ? match.userB
      : match.userA;

    if (!otherUser?.socketId) {
      ack?.({
        success: false,
        error: "PARTNER_DISCONNECTED",
      });

      return;
    }

    const message = {
      id: randomUUID(),
      matchId,
      senderId: String(userId),
      text: cleanText,
      createdAt: Date.now(),
    };

    // Sender
    socket.emit("chat:message", message);

    // Receiver
    matchmakingNamespace
      .to(otherUser.socketId)
      .emit("chat:message", message);

    ack?.({
      success: true,
      messageId: message.id,
    });

  } catch (err) {
    console.error(
      "[CHAT] chat:send error:",
      err
    );

    ack?.({
      success: false,
      error: "INTERNAL_ERROR",
    });
  }
});
socket.on(
  "chat:typing",
  async ({ matchId, typing }) => {
    try {
      if (!userId || !matchId) {
        return;
      }

      const match = await getActiveMatch(userId);

      if (
        !match ||
        match.matchId !== matchId
      ) {
        return;
      }

      const otherUser =
        String(match.userA.userId) ===
        String(userId)
          ? match.userB
          : match.userA;

      if (!otherUser?.socketId) {
        return;
      }

      matchmakingNamespace
        .to(otherUser.socketId)
        .emit("chat:typing", {
          matchId,
          userId: String(userId),
          typing: Boolean(typing),
        });

    } catch (err) {
      console.error(
        "[CHAT] typing error:",
        err
      );
    }
  }
);
    }
  );
}

module.exports = {
  initMatchmakingSocket,
  notifyMatchParticipants,
  getPartnerProfile,
};
