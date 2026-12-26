    const { Server } = require("socket.io");

    const verifySocketToken = require("../middlewares/socketAuth");

    const {
    addSocket,
    removeSocket,
    } = require("./presence");
    const {
    initMatchmakingSocket,
    } = require("./matchmakingSocket");
    let io = null;

    const initSocket = (server) => {
    io = new Server(server, {
    cors: {
    origin: "*",
    },
    });

    // ==========================================
    // NORMAL SOCKET AUTHENTICATION
    // ==========================================

    io.use((socket, next) => {
    const {
    accessToken,
    deviceId,
    } = socket.handshake.auth || {};

    if (!deviceId) {
    const err = new Error(
    "Authentication required"
    );

    err.data = {
    code: "NO_DEVICE",
    };

    return next(err);
    }

    try {
    const payload = verifySocketToken(accessToken);

    socket.userId = payload.userId;
    socket.username = payload.username;
    socket.profilePicture = payload.profilePicture;
    socket.deviceId = deviceId;

    next();
    } catch (err) {
    const error = new Error(
    "Unauthorized"
    );

    error.data = {
    code: err.code,
    message: err.message,
    };

    next(error);
    }
    });

    // ==========================================
    // NORMAL SOCKET
    // ==========================================

    io.on("connection", async (socket) => {
    const {
    userId, 
    deviceId,
    username,
    profilePicture,

    } = socket;

    console.log(
    `Socket connected: user=${userId}, device=${deviceId}, socket=${socket.id}`
    );

    try {
    const {
    previousSocketId,
    becameOnline,
    totalOnline,
    sequence,
    user
    } = await addSocket(
    userId,
    deviceId,
    socket.id,
    username,
    profilePicture,

    );
    if (becameOnline) {
    io.emit("online:count", {
    totalOnline,
    latestSequence: sequence,
    user,
    userId
    });
    }
    if (
    previousSocketId &&
    previousSocketId !== socket.id
    ) {
    const oldSocket =
    io.sockets.sockets.get(
    previousSocketId
    );

    if (oldSocket) {
    oldSocket.disconnect(true);
    }
    }

    socket.on(
    "disconnect",
    async (reason) => {
    console.log(
    `Socket disconnected: user=${userId}, device=${deviceId}, socket=${socket.id}, reason=${reason}`
    );

    try {
    const result= await removeSocket(
    userId,
    deviceId,
    socket.id,
    userId,
    );
    if (result && result.online === false) {
    io.emit("online:count", {
    totalOnline: result.totalOnline,
    userId,
    });
    }
    } catch (error) {
    console.error(
    "Failed to remove socket from presence:",
    error
    );
    }
    }
    );
    } catch (error) {
    console.error(
    `Failed to register socket for user ${userId}:`,
    error
    );

    socket.disconnect(true);
    }
    });

    // ==========================================
    // MATCHMAKING NAMESPACE
    // ==========================================

    const matchmakingNamespace =
    io.of("/matchmaking");

    // Matchmaking authentication
    matchmakingNamespace.use(
    (socket, next) => {
    const {
    accessToken,
    deviceId,
    } = socket.handshake.auth || {};

    if (!deviceId) {
    const err = new Error(
    "Authentication required"
    );

    err.data = {
    code: "NO_DEVICE",
    };

    return next(err);
    }

    try {
    const payload =
    verifySocketToken(
    accessToken
    );

    socket.userId = payload.userId;
    socket.deviceId = deviceId;
    socket.username = payload.username;
    socket.profilePicture = payload.profilePicture;
    console.log(payload.username,payload.profilePicture)
    next();
    } catch (err) {
    const error = new Error(
    "Unauthorized"
    );

    error.data = {
    code: err.code,
    message: err.message,
    };

    next(error);
    }
    }
    );

    initMatchmakingSocket(matchmakingNamespace);

    console.log(
    "Socket.IO initialized"
    );

    return io;
    };

    const getIO = () => {
    if (!io) {
    throw new Error(
    "Socket.IO has not been initialized"
    );
    }

    return io;
    };

    module.exports = {
    initSocket,
    getIO,
    };