// src/admin/middlewares/adminAuth.js
const jwt = require("jsonwebtoken");

function adminAuth(req, res, next) {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];

  if (!token) {
    return res.status(401).json({
      success: false,
      message: "Admin authorization token required",
      code: "TOKEN_MISSING",
    });
  }

  const secret = process.env.ADMIN_JWT_SECRET;
  if (!secret) {
    console.error("ADMIN_JWT_SECRET is missing from environment variables.");
    return res.status(500).json({
      success: false,
      message: "Server configuration error",
    });
  }

  try {
    const decoded = jwt.verify(token, secret);

    if (!decoded.isAdmin) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: Not an admin",
        code: "FORBIDDEN",
      });
    }

    req.admin = decoded;
    next();
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        message: "Admin token expired",
        code: "TOKEN_EXPIRED",
      });
    }

    return res.status(401).json({
      success: false,
      message: "Invalid admin token",
      code: "TOKEN_INVALID",
    });
  }
}

module.exports = adminAuth;
