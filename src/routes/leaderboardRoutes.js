const express = require("express");

const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");

// GET Top 10 users by total coins
router.get("/", authorization, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        u.user_id,
        u.username,
        u.name,
        u.profile_image,
        u.total_coins
      FROM users u
      ORDER BY u.total_coins DESC, u.user_id ASC
      LIMIT 10
    `);

    return res.status(200).json({
      success: true,
      leaderboard: result.rows,
    });
  } catch (error) {
    console.error("Leaderboard error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch leaderboard",
    });
  }
});

module.exports = router;
