// src/app.js
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
require("dotenv").config();
const path = require("path");
const authRoutes = require("./routes/authRoutes");
const editProfileRoutes = require("./routes/editProfileRoute");
const locationRoutes = require("./routes/locationRoutes");
const craetePostRoutes = require("./routes/createPostRoutes");
const onlineRoutes = require("./routes/onlineRoutes");
const postRoutes = require("./routes/postRoutes");
const userProfileRoutes = require("./routes/userProfile");
const chatRoutes = require("./routes/chatRoutes");
const conversationsRoute = require("./routes/conversationsRoute");
const userRoutes = require("./routes/userRoute");
const postFunctionRoutes = require("./routes/postFunctionRoutes");
const commentRoutes = require("./routes/commentRoutes");
const leaderboardRoutes = require("./routes/leaderboardRoutes");
const unreadRoutes = require("./routes/unreadRoutes");
const verificationRoutes = require("./routes/verificationRoutes");
const productRoutes = require("./routes/productRoutes");
const coinRoutes = require("./routes/coinRoutes");
const callRoutes = require("./routes/callRoutes");
const livekitWebhookRoute = require("./routes/livekitWebhookRoute");
const kycRoutes = require("./routes/kycRoutes");
const searchRoute = require("./routes/searchRoute");
const competitionRoutes = require("./routes/competitionRoutes");
const adminRoutes = require("./admin/routes");

const redis = require("./config/redis");

const app = express();
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(
  cors({
    origin: true,
    credentials: true,
  })
);
app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf.toString();
    },
  })
);
app.use(express.urlencoded({ extended: true }));

app.use("/auth", authRoutes);
app.use("/editprofile", editProfileRoutes);
app.use("/location", locationRoutes);
app.use("/posts", craetePostRoutes);
app.use("/onlineusers", onlineRoutes);
app.use("/getPosts", postRoutes);
app.use("/userProfile", userProfileRoutes);
app.use("/chat", chatRoutes);
app.use("/conversations", conversationsRoute);
app.use("/search", searchRoute);
app.use("/searchRoute", searchRoute);
app.use("/users/search", searchRoute);
app.use("/users", userRoutes);
app.use("/post-functions", postFunctionRoutes);
app.use("/comments", commentRoutes);
app.use("/leaderboard", leaderboardRoutes);
app.use("/unread", unreadRoutes);
app.use("/verification", verificationRoutes);
app.use("/products", productRoutes);
app.use("/coins", coinRoutes);
app.use("/calls", callRoutes);
app.use("/livekit", livekitWebhookRoute);
app.use("/kyc", kycRoutes);
app.use("/competitions", competitionRoutes);
app.use("/api/admin", adminRoutes);

// basic health check
app.get("/", (req, res) => res.send("Benow backend is up"));

// 404 handler for undefined routes
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "Endpoint not found",
  });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error("Unhandled Application Error:", err);
  const status = err.status || err.statusCode || 500;
  res.status(status).json({
    success: false,
    message: err.message || "Internal server error",
  });
});

module.exports = app;
