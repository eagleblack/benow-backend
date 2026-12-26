const express = require("express");
const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");

/**
 * ============================================================
 * SEARCH USERS BY USERNAME
 * Supports:
 *   GET  /search?username=...
 *   GET  /search/users?username=...
 *   GET  /search/:username
 *   GET  /search/users/:username
 *   POST /search { username: "..." }
 *   POST /search/users { username: "..." }
 *
 * Checks two-way block relationship:
 *   - User is blocked by searcher -> excluded
 *   - Searcher is blocked by user -> excluded
 * ============================================================
 */
async function searchUsersHandler(req, res) {
  try {
    const currentUserId = req.user?.userId || req.user?.id;

    if (!currentUserId) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
        message: "Unauthorized",
      });
    }

    const rawTerm =
      req.query.username ||
      req.query.q ||
      req.query.query ||
      req.query.search ||
      req.params.username ||
      req.body?.username ||
      req.body?.query ||
      req.body?.search ||
      "";

    const term = typeof rawTerm === "string" ? rawTerm.trim() : "";
    const searchTerm = term.startsWith("@") ? term.slice(1).trim() : term;

    if (!searchTerm) {
      return res.status(400).json({
        success: false,
        error: "Username is required",
        message: "Username is required",
        users: [],
      });
    }

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const offset =
      req.query.offset !== undefined
        ? Math.max(parseInt(req.query.offset, 10) || 0, 0)
        : (page - 1) * limit;

    const includeSelf =
      req.query.includeSelf === "true" ||
      req.query.include_self === "true" ||
      req.body?.includeSelf === true ||
      req.body?.include_self === true;

    // Escape special LIKE wildcard characters
    const escapedTerm = searchTerm.replace(/[%_\\]/g, "\\$&");
    const likePattern = `%${escapedTerm}%`;
    const prefixPattern = `${escapedTerm}%`;
    const exactTerm = searchTerm.toLowerCase();

    const selfFilter = includeSelf ? "" : "AND u.user_id != $1";

    const query = `
      SELECT
        u.user_id,
        u.username,
        u.name,
        u.bio,
        u.profile_image,
        u.is_verified,
        u.total_followers,
        u.total_following,
        u.total_posts,
        u.created_on,
        (u.user_id = $1) AS is_self,
        EXISTS (
          SELECT 1 FROM followers f
          WHERE f.follower_id = $1 AND f.following_id = u.user_id
        ) AS is_following
      FROM users u
      WHERE u.username IS NOT NULL
        ${selfFilter}
        AND u.username ILIKE $2
        AND NOT EXISTS (
          SELECT 1 FROM blocks b
          WHERE (b.blocker_id = $1 AND b.blocked_id = u.user_id)
             OR (b.blocker_id = u.user_id AND b.blocked_id = $1)
        )
      ORDER BY
        CASE
          WHEN LOWER(u.username) = $3 THEN 1
          WHEN u.username ILIKE $4 THEN 2
          ELSE 3
        END,
        u.total_followers DESC,
        u.username ASC
      LIMIT $5 OFFSET $6
    `;

    const values = [
      currentUserId,
      likePattern,
      exactTerm,
      prefixPattern,
      limit + 1,
      offset,
    ];

    const result = await pool.query(query, values);

    const hasMore = result.rows.length > limit;
    const rawUsers = hasMore ? result.rows.slice(0, limit) : result.rows;

    const users = rawUsers.map((user) => ({
      ...user,
      id: user.user_id,
    }));

    return res.status(200).json({
      success: true,
      users,
      total: users.length,
      hasMore,
      page,
      limit,
    });
  } catch (error) {
    console.error("Search users error:", error);

    if (error.code === "22P02") {
      return res.status(400).json({
        success: false,
        error: "Invalid user ID",
        message: "Invalid user ID",
      });
    }

    return res.status(500).json({
      success: false,
      error: "Failed to search users",
      message: "Failed to search users",
    });
  }
}

// Route bindings
router.get("/", authorization, searchUsersHandler);
router.get("/users", authorization, searchUsersHandler);
router.post("/", authorization, searchUsersHandler);
router.post("/users", authorization, searchUsersHandler);
router.get("/:username", authorization, (req, res, next) => {
  if (req.params.username === "users") return next();
  return searchUsersHandler(req, res, next);
});
router.get("/users/:username", authorization, searchUsersHandler);

module.exports = router;
