const express = require("express");
const jwt = require("jsonwebtoken");
const authorization = require("../middlewares/auth");
const { getOnlineUsers } = require("../socket/presence");



const router = express.Router();

/**
 * ============================================================
 * GET PAGINATED ONLINE USERS
 * ============================================================
 *
 * GET /online/users
 *
 * First page:
 * GET /online/users?limit=20
 *
 * Next page:
 * GET /online/users?limit=20&cursor=123
 *
 * Response:
 *
 * {
 *   success: true,
 *   users: [...],
 *   nextCursor: 143,
 *   totalOnline: 827,
 *   hasMore: true
 * }
 */
router.get("/",authorization, async (req, res) => {
  try {
   
    /**
     * --------------------------------------------------------
     * QUERY PARAMETERS
     * --------------------------------------------------------
     */
    const { cursor, limit } = req.query;

    /**
     * Keep cursor null for first page.
     */
    const parsedCursor =
      cursor !== undefined
        ? Number(cursor)
        : null;

    /**
     * Validate cursor.
     */
    if (
      parsedCursor !== null &&
      (!Number.isFinite(parsedCursor) ||
        parsedCursor < 0)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid cursor",
      });
    }

    /**
     * --------------------------------------------------------
     * FETCH ONLINE USERS
     * --------------------------------------------------------
     */
    const result = await getOnlineUsers(
      parsedCursor,
      limit
    );

    /**
     * --------------------------------------------------------
     * RESPONSE
     * --------------------------------------------------------
     */
    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    console.error(
      "[ONLINE USERS] Error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Failed to fetch online users",
    });
  }
});

module.exports = router;