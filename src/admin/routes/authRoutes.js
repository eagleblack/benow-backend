// src/admin/routes/authRoutes.js
const express = require("express");
const router = express.Router();
const pool = require("../../config/db");
const { verifyPassword } = require("../utils/passwordHelper");
const {
  generateAdminAccessToken,
  generateAdminRefreshToken,
  validateAdminRefreshToken,
  revokeAdminRefreshToken,
} = require("../utils/tokenHelper");
const adminAuth = require("../middlewares/adminAuth");

// Helper to parse cookies from header without requiring cookie-parser package
function getCookie(req, name) {
  if (req.cookies && req.cookies[name]) {
    return req.cookies[name];
  }
  const rawCookie = req.headers.cookie;
  if (!rawCookie) return null;
  const match = rawCookie.match(new RegExp(`(^|;\\s*)${name}=([^;]*)`));
  return match ? decodeURIComponent(match[2]) : null;
}

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "Lax",
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
  path: "/api/admin/auth",
};

/**
 * POST /api/admin/auth/login
 * Body: { email, password }
 */
router.post("/login", async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({
      success: false,
      message: "Admin email and password are required",
    });
  }

  try {
    const result = await pool.query(
      `SELECT * FROM admins WHERE email = $1 LIMIT 1`,
      [email.toLowerCase().trim()]
    );

    const admin = result.rows[0];

    if (!admin) {
      return res.status(401).json({
        success: false,
        message: "Invalid credentials",
      });
    }

    if (!admin.is_active) {
      return res.status(403).json({
        success: false,
        message: "This admin account has been deactivated",
      });
    }

    const isValidPassword = await verifyPassword(password, admin.password_hash);
    if (!isValidPassword) {
      return res.status(401).json({
        success: false,
        message: "Invalid credentials",
      });
    }

    // Extract device/client info for session tracking
    const userAgent = req.headers["user-agent"] || "";
    const ipAddress = req.ip || req.headers["x-forwarded-for"] || req.connection?.remoteAddress || "";

    // Generate tokens
    const accessToken = generateAdminAccessToken(admin);
    const { refreshToken, expiresAt } = await generateAdminRefreshToken(admin, {
      userAgent,
      ipAddress,
    });

    // Update last login timestamp
    await pool.query("UPDATE admins SET last_login_at = NOW() WHERE id = $1", [admin.id]);

    // Set secure httpOnly cookie
    res.cookie("admin_refresh_token", refreshToken, COOKIE_OPTIONS);

    return res.json({
      success: true,
      message: "Login successful",
      accessToken,
      refreshToken, // Also returned in body for non-browser/Postman clients
      expiresAt,
      admin: {
        id: admin.id,
        adminId: admin.admin_id,
        name: admin.name,
        email: admin.email,
        role: admin.role,
        avatarUrl: admin.avatar_url,
        lastLogin: admin.last_login_at,
      },
    });
  } catch (err) {
    console.error("Admin login error:", err);
    return res.status(500).json({
      success: false,
      message: "Internal server error during admin login",
    });
  }
});

/**
 * POST /api/admin/auth/refresh
 * Refreshes an expired access token using the refresh token
 */
router.post("/refresh", async (req, res) => {
  const token = getCookie(req, "admin_refresh_token") || req.body?.refreshToken;

  if (!token) {
    return res.status(401).json({
      success: false,
      message: "Refresh token is missing",
      code: "NO_REFRESH_TOKEN",
    });
  }

  try {
    const session = await validateAdminRefreshToken(token);

    if (!session) {
      res.clearCookie("admin_refresh_token", { path: "/api/admin/auth" });
      return res.status(401).json({
        success: false,
        message: "Session expired or revoked. Please log in again.",
        code: "SESSION_EXPIRED",
      });
    }

    const admin = {
      id: session.id,
      admin_id: session.admin_id,
      email: session.email,
      name: session.name,
      role: session.role,
    };

    // Issue a fresh access token
    const newAccessToken = generateAdminAccessToken(admin);

    return res.json({
      success: true,
      accessToken: newAccessToken,
      admin: {
        id: session.id,
        adminId: session.admin_id,
        name: session.name,
        email: session.email,
        role: session.role,
      },
    });
  } catch (err) {
    console.error("Admin token refresh error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to refresh token",
    });
  }
});

/**
 * POST /api/admin/auth/logout
 * Revokes the current session and clears cookies
 */
router.post("/logout", async (req, res) => {
  const token = getCookie(req, "admin_refresh_token") || req.body?.refreshToken;

  if (token) {
    try {
      const jwt = require("jsonwebtoken");
      const decoded = jwt.decode(token);
      if (decoded && decoded.tokenId) {
        await revokeAdminRefreshToken(decoded.tokenId);
      }
    } catch (_) {}
  }

  res.clearCookie("admin_refresh_token", { path: "/api/admin/auth" });
  return res.json({
    success: true,
    message: "Admin logged out successfully",
  });
});

/**
 * GET /api/admin/auth/me
 * Returns current authenticated admin profile
 */
router.get("/me", adminAuth, async (req, res) => {
  try {
    const adminIdentifier = req.admin.adminId || req.admin.id;
    const result = await pool.query(
      `SELECT id, admin_id, name, email, role, avatar_url, last_login_at, created_at 
       FROM admins 
       WHERE (admin_id = $1 OR id::text = $1) AND is_active = TRUE 
       LIMIT 1`,
      [String(adminIdentifier)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Admin not found or deactivated",
      });
    }

    return res.json({
      success: true,
      admin: result.rows[0],
    });
  } catch (err) {
    console.error("Fetch admin profile error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch admin profile",
    });
  }
});

module.exports = router;
