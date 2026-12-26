// sockets/chatSocket.js

const initChatSocket = (chatNamespace) => {
  chatNamespace.on("connection", (socket) => {
   const { userId } = socket;
    console.log(`[CHAT] 💬 Socket connected: user=${userId}, socket=${socket.id}`);
    socket.join(`user:${userId}`);

    // Join active chat room
    socket.on("join_conversation", (conversationId) => {
      socket.join(`conversation:${conversationId}`);
    });

    socket.on("leave_conversation", (conversationId) => {
      socket.leave(`conversation:${conversationId}`);
    });

    socket.on("disconnect", () => {
      // Cleaned up automatically by Socket.IO
    });
  });
};

module.exports = { initChatSocket };