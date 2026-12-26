// src/admin/middlewares/requireSuperAdmin.js
function requireSuperAdmin(req, res, next) {
  if (!req.admin || req.admin.isAdmin !== true) {
    return res.status(401).json({
      success: false,
      message: "Admin authentication required",
      code: "TOKEN_MISSING",
    });
  }

  if (req.admin.role !== "superadmin") {
    return res.status(403).json({
      success: false,
      message: "Forbidden: Superadmin access required",
      code: "INSUFFICIENT_ROLE",
    });
  }

  next();
}

module.exports = requireSuperAdmin;
