// src/admin/utils/tokenHelper.js
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const pool = require("../../config/db");

const ACCESS_TOKEN_EXPIRY = "15m";
const REFRESH_TOKEN_EXPIRY_DAYS = 7;

function getJwtSecret() {
  const secret = process.env.ADMIN_JWT_SECRET;
  if (!secret) {
    throw new Error("ADMIN_JWT_SECRET is not configured in .env");
  }
  return secret;
}

function getRefreshSecret() {
  return process.env.ADMIN_REFRESH_SECRET || getJwtSecret();
}

/**
 * Generate a short-lived Admin Access Token (15 minutes)
 */
function generateAdminAccessToken(admin) {
  return jwt.sign(
    {
      id: admin.id,
      adminId: admin.admin_id,
      email: admin.email,
      name: admin.name,
      role: admin.role,
      isAdmin: true,
    },
    getJwtSecret(),
    { expiresIn: ACCESS_TOKEN_EXPIRY }
  );
}

/**
 * Generate a long-lived Admin Refresh Token (7 days) and persist in PostgreSQL
 */
async function generateAdminRefreshToken(admin, { userAgent = "", ipAddress = "" } = {}) {
  const tokenId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000);

  const refreshToken = jwt.sign(
    {
      tokenId,
      adminId: admin.id,
      isAdmin: true,
    },
    getRefreshSecret(),
    { expiresIn: `${REFRESH_TOKEN_EXPIRY_DAYS}d` }
  );

  // Hash the token for secure storage
  const tokenHash = crypto.createHash("sha256").update(refreshToken).digest("hex");

  await pool.query(
    `INSERT INTO admin_refresh_tokens (admin_id, token_id, token_hash, user_agent, ip_address, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [admin.id, tokenId, tokenHash, userAgent, ipAddress, expiresAt]
  );

  return { refreshToken, tokenId, expiresAt };
}

/**
 * Validate refresh token against PostgreSQL
 */
async function validateAdminRefreshToken(token) {
  if (!token) return null;

  try {
    const decoded = jwt.verify(token, getRefreshSecret());
    if (!decoded.tokenId || !decoded.adminId || !decoded.isAdmin) {
      return null;
    }

    const result = await pool.query(
      `SELECT 
         a.id,
         a.admin_id,
         a.name,
         a.email,
         a.role,
         a.avatar_url,
         a.is_active,
         rt.token_id,
         rt.expires_at,
         rt.revoked_at
       FROM admin_refresh_tokens rt
       JOIN admins a ON a.id = rt.admin_id
       WHERE rt.token_id = $1 
         AND rt.admin_id = $2
         AND rt.revoked_at IS NULL
         AND rt.expires_at > NOW()
         AND a.is_active = TRUE
       LIMIT 1`,
      [decoded.tokenId, decoded.adminId]
    );

    if (result.rows.length === 0) {
      return null;
    }

    return result.rows[0];
  } catch (err) {
    return null;
  }
}

/**
 * Revoke a single refresh token (on logout or rotation)
 */
async function revokeAdminRefreshToken(tokenId, replacedByTokenId = null) {
  await pool.query(
    `UPDATE admin_refresh_tokens
     SET revoked_at = NOW(), replaced_by_token_id = $2
     WHERE token_id = $1 AND revoked_at IS NULL`,
    [tokenId, replacedByTokenId]
  );
}

/**
 * Revoke all active sessions for an admin (e.g. password reset or account suspension)
 */
async function revokeAllAdminSessions(adminId) {
  await pool.query(
    `UPDATE admin_refresh_tokens
     SET revoked_at = NOW()
     WHERE admin_id = $1 AND revoked_at IS NULL`,
    [adminId]
  );
}

module.exports = {
  generateAdminAccessToken,
  generateAdminRefreshToken,
  validateAdminRefreshToken,
  revokeAdminRefreshToken,
  revokeAllAdminSessions,
};
