require("dotenv").config();

const app = require("./app");
const http = require("http");
const pool = require("./config/db");
const { initSocket, stopPresenceSweeper } = require("./socket/socket.js");
const { startCallSweeper, stopCallSweeper } = require("./services/callSweeper");
const { startLanguageSweeper, stopLanguageSweeper } = require("./services/languageSweeper");

const server = http.createServer(app);

const PORT = process.env.PORT || 5000;

const startServer = async () => {
  try {
    // Initialize Redis + Socket.IO first
    const io = await initSocket(server);

    // Start background sweepers
    startCallSweeper();
    startLanguageSweeper(io);

    // Start HTTP server only after Socket.IO is ready
    server.listen(PORT, () => {
      console.log(
        `🚀 Server running on http://localhost:${PORT}`
      );
    });
  } catch (error) {
    console.error(
      "❌ Failed to initialize server:",
      error
    );

    process.exit(1);
  }
};

startServer();

// Coordinated graceful shutdown
const gracefulShutdown = async (signal) => {
  console.log(`\n🛑 Received ${signal}. Starting graceful shutdown...`);

  try {
    stopCallSweeper();
    stopPresenceSweeper();
    stopLanguageSweeper();
  } catch (err) {
    console.error("Error stopping sweepers:", err);
  }

  server.close(async () => {
    console.log("🔒 HTTP server closed.");

    try {
      await pool.end();
      console.log("📦 PostgreSQL pool closed.");
    } catch (err) {
      console.error("Error closing database pool:", err);
    }

    console.log("👋 Process terminated gracefully.");
    process.exit(0);
  });

  setTimeout(() => {
    console.error("⚠️ Forced shutdown due to timeout.");
    process.exit(1);
  }, 10000).unref();
};

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM")); 