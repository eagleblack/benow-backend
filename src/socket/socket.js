const { Server } = require("socket.io");
const { createAdapter } = require("@socket.io/redis-adapter");
const { createClient } = require("redis");
const pool = require("../config/db");

const verifySocketToken = require("../middlewares/socketAuth");
const {
  addSocket,
  removeSocket,
  touchHeartbeats,
  sweepGhostUsers,
} = require("./presence");
const { initMatchmakingSocket } = require("./matchmakingSocket");
const { initChatSocket } = require("./chatSocket");

let io = null;

// Reusable Auth Middleware across namespaces
const socketAuthMiddleware = (socket, next) => {
  const { accessToken, deviceId } = socket.handshake.auth || {};

  if (!deviceId) {
    const err = new Error("Authentication required");
    err.data = { code: "NO_DEVICE" };
    return next(err);
  }

  try {
    const payload = verifySocketToken(accessToken);
    socket.userId = payload.userId;
    socket.username = payload.username;
    socket.profilePicture = payload.profilePicture;
    socket.gender = payload.gender ? String(payload.gender).toUpperCase() : null;
    socket.languages = Array.isArray(payload.languages) ? payload.languages : [];
    socket.deviceId = deviceId;
    next();
  } catch (err) {
    const error = new Error("Unauthorized");
    error.data = {
      code: err.code,
      message: err.message,
    };
    next(error);
  }
};

const initSocket = async (server) => {
  // 1. Setup Redis pub/sub clients
  const pubClient = createClient({
    url: process.env.REDIS_URL || "redis://localhost:6379",
  });
  const subClient = pubClient.duplicate();

  pubClient.on("error", (err) => console.error("Redis PubClient Error:", err));
  subClient.on("error", (err) => console.error("Redis SubClient Error:", err));

  // Connect both Redis clients
  await Promise.all([pubClient.connect(), subClient.connect()]);
  console.log("Redis Pub/Sub connected for Socket.IO adapter");

  // 2. Initialize Socket.IO with Redis adapter
  io = new Server(server, {
    cors: {
      origin: "*",
    },
    adapter: createAdapter(pubClient, subClient),
  });

  // ==========================================
  // DEFAULT NAMESPACE (/) - Presence & Global
  // ==========================================
  io.use(socketAuthMiddleware);

  io.on("connection", async (socket) => {
    const { userId, deviceId, username, profilePicture } = socket;

    console.log(
      `Socket connected: user=${userId}, device=${deviceId}, socket=${socket.id}`
    );

    // Join personal user room so real-time notifications reach all devices
    socket.join(`user:${userId}`);

    // Auto-heal: if token didn't contain gender, check DB once
    let userGender = socket.gender;
    if (!userGender && userId) {
      try {
        const dbRes = await pool.query(
          "SELECT gender FROM users WHERE user_id = $1",
          [userId]
        );
        if (dbRes.rows[0]?.gender) {
          userGender = String(dbRes.rows[0].gender).toUpperCase();
          socket.gender = userGender;
        }
      } catch (err) {
        console.error("Failed to fetch gender fallback for presence:", err);
      }
    }

    try {
      const {
        previousSocketId,
        becameOnline,
        totalOnline,
        sequence,
        user,
      } = await addSocket(
        userId,
        deviceId,
        socket.id,
        username,
        profilePicture,
        userGender
      );

      if (becameOnline) {
        // Broadcasts across ALL servers via Redis adapter automatically
        io.emit("online:count", {
          totalOnline,
          latestSequence: sequence,
          user,
          userId,
          isOnline: true
        });
      }

      // Disconnect duplicate socket across ANY cluster node
      if (previousSocketId && previousSocketId !== socket.id) {
        io.in(previousSocketId).disconnectSockets(true);
      }

      socket.on("disconnect", async (reason) => {
        console.log(
          `Socket disconnected: user=${userId}, device=${deviceId}, socket=${socket.id}, reason=${reason}`
        );

        try {
          const result = await removeSocket(
            userId,
            deviceId,
            socket.id,
            
          );

          if (result && result.isOnline === false) {
            io.emit("online:count", {
              totalOnline: result.totalOnline,
              userId,
              isOnline: false
            });
          }
        } catch (error) {
          console.error("Failed to remove socket from presence:", error);
        }
      });
    } catch (error) {
      console.error(`Failed to register socket for user ${userId}:`, error);
      socket.disconnect(true);
    }
  });

  // ==========================================
  // MATCHMAKING NAMESPACE (/matchmaking)
  // ==========================================
  const matchmakingNamespace = io.of("/matchmaking");
  matchmakingNamespace.use(socketAuthMiddleware);
  initMatchmakingSocket(matchmakingNamespace);

  // ==========================================
  // CHAT NAMESPACE (/chat)
  // ==========================================
  const chatNamespace = io.of("/chat");
  chatNamespace.use(socketAuthMiddleware);
  initChatSocket(chatNamespace);

  console.log("Socket.IO initialized with Redis adapter on namespaces: [/ , /matchmaking, /chat]");

  // ==========================================
  // PRESENCE SWEEPER & HEARTBEAT TIMER
  // ==========================================
  // Run initial sweep 2s after boot to clean up leftover ghost users from server crashes
  setTimeout(async () => {
    try {
      const result = await sweepGhostUsers();
      if (result && result.sweptCount > 0) {
        io.emit("online:count", {
          totalOnline: result.totalOnline,
          isOnline: false,
        });
      }
    } catch (err) {
      console.error("Initial presence sweep error:", err);
    }
  }, 2000);

  // Periodic heartbeat renewal and ghost sweep every 30 seconds
  presenceInterval = setInterval(async () => {
    try {
      // 1. Gather all userIds currently connected to THIS Node instance
      const connectedUserIds = new Set();
      for (const [, sock] of io.sockets.sockets) {
        if (sock.userId) {
          connectedUserIds.add(String(sock.userId));
        }
      }

      // 2. Batch refresh their heartbeats in Redis (1 roundtrip)
      if (connectedUserIds.size > 0) {
        await touchHeartbeats(Array.from(connectedUserIds));
      }

      // 3. Sweep any ghost users whose connection dropped ungracefully
      const result = await sweepGhostUsers();
      if (result && result.sweptCount > 0) {
        io.emit("online:count", {
          totalOnline: result.totalOnline,
          isOnline: false,
        });
      }
    } catch (err) {
      console.error("Periodic presence sweeper error:", err);
    }
  }, 30000);

  return io;
};

let presenceInterval = null;

const stopPresenceSweeper = () => {
  if (presenceInterval) {
    clearInterval(presenceInterval);
    presenceInterval = null;
  }
};

const getIO = () => {
  if (!io) {
    throw new Error("Socket.IO has not been initialized");
  }
  return io;
};

module.exports = {
  initSocket,
  getIO,
  stopPresenceSweeper,
};