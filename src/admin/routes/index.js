// src/admin/routes/index.js
const express = require("express");
const router = express.Router();

// Auto-initialize DB schema if needed
require("../models/adminSchema");

const adminAuth = require("../middlewares/adminAuth");
const requireSuperAdmin = require("../middlewares/requireSuperAdmin");
const authRoutes = require("./authRoutes");
const creatorRoutes = require("./creatorRoutes");
const dashboardRoutes = require("./dashboardRoutes");
const transactionRoutes = require("./transactionRoutes");
const userRoutes = require("./userRoutes");
const productRoutes = require("./productRoutes");
const withdrawalRoutes = require("./withdrawalRoutes");
const subBrokerRoutes = require("./subBrokerRoutes");
const competitionRoutes = require("./competitionRoutes");

// 1. Admin Authentication Routes (Public: login, refresh, logout)
router.use("/auth", authRoutes);

// 2. Protected Admin Operations (Requires Admin JWT)
router.use("/dashboard", adminAuth, dashboardRoutes);
router.use("/creators", adminAuth, creatorRoutes);
router.use("/transactions", adminAuth, transactionRoutes);
router.use("/users", adminAuth, userRoutes);
router.use("/products", adminAuth, productRoutes);
router.use("/withdrawals", adminAuth, withdrawalRoutes);
router.use("/sub-brokers", adminAuth, subBrokerRoutes);
router.use("/competitions", adminAuth, requireSuperAdmin, competitionRoutes);

module.exports = router;
