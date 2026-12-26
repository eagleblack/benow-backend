const express = require("express");
const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");
router.get("/:userId/profile", authorization, async (req, res) => {
  const viewerId = req.user.userId;
  const profileUserId = req.params.userId;

  try {
    const result = await pool.query(
      `
      SELECT 
        u.user_id,
        u.username,
        u.name,
        u.bio,
        u.gender,
        u.profile_image,
        u.interests,
        u.languages,
        u.location,
        u.zodiac,
        u.created_on,
        u.is_verified,
        u.profile_visits,
        u.total_following,
        u.total_followers,
        u.total_posts,

        (
          u.user_id = $1
        ) AS is_self,

        EXISTS (
          SELECT 1
          FROM followers f
          WHERE f.follower_id = $1
            AND f.following_id = u.user_id
        ) AS is_following,

        EXISTS (
          SELECT 1
          FROM blocks b
          WHERE b.blocker_id = $1
            AND b.blocked_id = u.user_id
        ) AS is_blocked

      FROM users u
      WHERE u.user_id = $2
      LIMIT 1
      `,
      [viewerId, profileUserId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: "User not found",
      });
    }

    return res.json({
      user: result.rows[0],
    });
  } catch (error) {
    console.error("Get user profile error:", error);

    return res.status(500).json({
      error: "Failed to fetch user profile",
    });
  }
});

router.post("/:userId/visit", authorization, async (req, res) => {
  const viewerId = req.user.userId;
  const profileUserId = req.params.userId;

  try {
    // Don't count viewing your own profile as a visit
    if (viewerId === profileUserId) {
      return res.json({
        success: true,
        counted: false,
      });
    }

    const result = await pool.query(
      `
      UPDATE users
      SET profile_visits = profile_visits + 1,
          updated_on = NOW()
      WHERE user_id = $1
      RETURNING profile_visits
      `,
      [profileUserId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: "User not found",
      });
    }

    return res.json({
      success: true,
      counted: true,
      profile_visits: result.rows[0].profile_visits,
    });
  } catch (error) {
    console.error("Increment profile visit error:", error);

    return res.status(500).json({
      error: "Failed to record profile visit",
    });
  }
});


router.get("/me", authorization, async (req, res) => {
  const userId = req.user.userId;

  try {
    const result = await pool.query(
      `
      SELECT
        u.user_id,
        u.username,
        u.name,
        u.bio,
        u.profile_image,
        u.interests,
        u.languages,
        u.location,
        u.zodiac,
        u.created_on,
        u.is_verified,
        u.profile_visits,
        u.total_following,
        u.total_followers,
        u.total_posts,
        u.total_coins,

        true AS is_self

      FROM users u
      WHERE u.user_id = $1
      LIMIT 1
      `,
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    return res.json({
      success: true,
      user: result.rows[0],
    });

  } catch (error) {
    console.error("Get my profile error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch profile",
    });
  }
});



module.exports = router;