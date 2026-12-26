const express = require("express");
const router = express.Router();
const pool = require("../config/db");
const authorization = require("../middlewares/auth");

router.get("/posts", authorization, async (req, res) => {
  const userId = req.user.userId;
   console.log("post called")
  try {
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      50
    );

    const cursor = req.query.cursor;

    let rows;

    if (!cursor) {
    const result = await pool.query(
  `
  SELECT
    p.id,
    p.post_id,
    p.local_id,
    p.user_id,

    p.media_url,
    p.media_key,
    p.blurhash,
    p.type,
    p.caption,
    p.currentactivity,
    p.latitude,
    p.longitude,
    p.location,

    p.total_likes,
    p.total_comments,

    p.status,
    p.created_at,
    p.published_at,

    u.name,
    u.username,
    u.profile_image,

    EXISTS (
      SELECT 1
      FROM post_likes pl
      WHERE pl.post_id = p.post_id
        AND pl.user_id = $1
    ) AS is_liked,

    (
      SELECT pl.reaction_type
      FROM post_likes pl
      WHERE pl.post_id = p.post_id
        AND pl.user_id = $1
      LIMIT 1
    ) AS user_reaction,

    EXISTS (
      SELECT 1
      FROM followers f
      WHERE f.follower_id = $1
        AND f.following_id = p.user_id
    ) AS is_following

  FROM posts p

  INNER JOIN users u
    ON u.user_id = p.user_id

  WHERE p.status = 'PUBLISHED'

    -- Block filtering (both directions)
    AND NOT EXISTS (
      SELECT 1
      FROM blocks b
      WHERE
        (b.blocker_id = $1 AND b.blocked_id = p.user_id)
        OR
        (b.blocker_id = p.user_id AND b.blocked_id = $1)
    )

    -- Hide posts reported by current user
    AND NOT EXISTS (
      SELECT 1
      FROM reports r
      WHERE r.post_id = p.post_id
        AND r.reporter_id = $1
    )
 -- 3. EXCLUDE ALREADY VIEWED POSTS (NEW)
  AND NOT EXISTS (
    SELECT 1 FROM post_views pv
    WHERE pv.post_id = p.post_id AND pv.viewer_id = $1
  )
  ORDER BY p.published_at DESC, p.id DESC

  LIMIT $2
  `,
  [userId, limit + 1]
);

      rows = result.rows;
    } else {
      let decoded;
/* -- 3. EXCLUDE ALREADY VIEWED POSTS (NEW)
  AND NOT EXISTS (
    SELECT 1 FROM post_views pv
    WHERE pv.post_id = p.post_id AND pv.viewer_id = $1
  ) */
      try {
        decoded = JSON.parse(
          Buffer.from(cursor, "base64url").toString("utf8")
        );
      } catch (error) {
        return res.status(400).json({
          error: "Invalid cursor"
        });
      }

     const result = await pool.query(
  `
  SELECT
    p.id,
    p.post_id,
    p.local_id,
    p.user_id,

    p.media_url,
    p.media_key,
    p.blurhash,
    p.type,
    p.caption,
    p.currentactivity,
    p.latitude,
    p.longitude,
    p.location,

    p.total_likes,
    p.total_comments,

    p.status,
    p.created_at,
    p.published_at,

    u.name,
    u.username,
    u.profile_image,

    EXISTS (
      SELECT 1
      FROM post_likes pl
      WHERE pl.post_id = p.post_id
        AND pl.user_id = $1
    ) AS is_liked,

    (
      SELECT pl.reaction_type
      FROM post_likes pl
      WHERE pl.post_id = p.post_id
        AND pl.user_id = $1
      LIMIT 1
    ) AS user_reaction,

    EXISTS (
      SELECT 1
      FROM followers f
      WHERE f.follower_id = $1
        AND f.following_id = p.user_id
    ) AS is_following

  FROM posts p

  INNER JOIN users u
    ON u.user_id = p.user_id

  WHERE p.status = 'PUBLISHED'

    -- Block filtering
    AND NOT EXISTS (
      SELECT 1
      FROM blocks b
      WHERE
        (b.blocker_id = $1 AND b.blocked_id = p.user_id)
        OR
        (b.blocker_id = p.user_id AND b.blocked_id = $1)
    )

    -- Report filtering
    AND NOT EXISTS (
      SELECT 1
      FROM reports r
      WHERE r.post_id = p.post_id
        AND r.reporter_id = $1
    )
  -- 3. EXCLUDE ALREADY VIEWED POSTS (NEW)
  AND NOT EXISTS (
    SELECT 1 FROM post_views pv
    WHERE pv.post_id = p.post_id AND pv.viewer_id = $1
  )
    -- Cursor pagination
    AND (
      p.published_at < $2
      OR (
        p.published_at = $2
        AND p.id < $3
      )
    )

  ORDER BY p.published_at DESC, p.id DESC

  LIMIT $4
  `,
  [
    userId,
    decoded.published_at,
    decoded.id,
    limit + 1
  ]
);

      rows = result.rows;
    }

    const hasMore = rows.length > limit;

    if (hasMore) {
      rows.pop();
    }

    let nextCursor = null;

    if (hasMore && rows.length > 0) {
      const lastPost = rows[rows.length - 1];

      nextCursor = Buffer.from(
        JSON.stringify({
          published_at: lastPost.published_at,
          id: lastPost.id
        })
      ).toString("base64url");
    }

    // Shape the response
    const data = rows.map((post) => ({
      id: post.id,
      post_id: post.post_id,
      local_id: post.local_id,
      user_id: post.user_id,

      user: {
        name: post.name,
        username: post.username,
        profile_image: post.profile_image
      },

      media_url: post.media_url,
      media_key: post.media_key,
      blurhash: post.blurhash,
      type: post.type,
      caption: post.caption,
      currentactivity: post.currentactivity,
      latitude: post.latitude,
      longitude: post.longitude,
      location: post.location,

      total_likes: post.total_likes,
      total_comments: post.total_comments,

      is_liked: post.is_liked,
      user_reaction: post.user_reaction || (post.is_liked ? "love" : null),
      is_following: post.is_following,

      status: post.status,
      created_at: post.created_at,
      published_at: post.published_at
    }));

    return res.json({
      data,
      pagination: {
        limit,
        hasMore,
        nextCursor
      }
    });
  } catch (error) {
    console.error("GET /posts error:", error);

    return res.status(500).json({
      error: "Failed to fetch posts"
    });
  }
});
router.get("/posts/following", authorization, async (req, res) => {
  const userId = req.user.userId;

  try {
    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      50
    );

    const cursor = req.query.cursor;

    let rows;

    if (!cursor) {
      const result = await pool.query(
        `
        SELECT
          p.id,
          p.post_id,
          p.local_id,
          p.user_id,

          p.media_url,
          p.media_key,
          p.blurhash,
          p.type,
          p.caption,
          p.currentactivity,
          p.latitude,
          p.longitude,
          p.location,

          p.total_likes,
          p.total_comments,

          p.status,
          p.created_at,
          p.published_at,

          -- Post owner
          u.name,
          u.username,
          u.profile_image,

          -- Whether authorised user liked this post
          EXISTS (
            SELECT 1
            FROM post_likes pl
            WHERE pl.post_id = p.post_id
              AND pl.user_id = $1
          ) AS is_liked,

          (
            SELECT pl.reaction_type
            FROM post_likes pl
            WHERE pl.post_id = p.post_id
              AND pl.user_id = $1
            LIMIT 1
          ) AS user_reaction

        FROM posts p

        INNER JOIN users u
          ON u.user_id = p.user_id

        INNER JOIN followers f
          ON f.following_id = p.user_id
         AND f.follower_id = $1

       WHERE p.status = 'PUBLISHED'

  -- Hide posts reported by current user
  AND NOT EXISTS (
    SELECT 1
    FROM reports r
    WHERE r.post_id = p.post_id
      AND r.reporter_id = $1
  )
  -- 3. EXCLUDE ALREADY VIEWED POSTS (NEW)
  AND NOT EXISTS (
    SELECT 1 FROM post_views pv
    WHERE pv.post_id = p.post_id AND pv.viewer_id = $1
  )
ORDER BY p.published_at DESC, p.id DESC

        LIMIT $2
        `,
        [userId, limit + 1]
      );

      rows = result.rows;
    } else {
      let decoded;

      try {
        decoded = JSON.parse(
          Buffer.from(cursor, "base64url").toString("utf8")
        );
      } catch (error) {
        return res.status(400).json({
          error: "Invalid cursor"
        });
      }

      const result = await pool.query(
        `
        SELECT
          p.id,
          p.post_id,
          p.local_id,
          p.user_id,

          p.media_url,
          p.media_key,
          p.blurhash,
          p.type,
          p.caption,
          p.currentactivity,
          p.latitude,
          p.longitude,
          p.location,

          p.total_likes,
          p.total_comments,

          p.status,
          p.created_at,
          p.published_at,

          -- Post owner
          u.name,
          u.username,
          u.profile_image,

          -- Whether authorised user liked this post
          EXISTS (
            SELECT 1
            FROM post_likes pl
            WHERE pl.post_id = p.post_id
              AND pl.user_id = $1
          ) AS is_liked,

          (
            SELECT pl.reaction_type
            FROM post_likes pl
            WHERE pl.post_id = p.post_id
              AND pl.user_id = $1
            LIMIT 1
          ) AS user_reaction

        FROM posts p

        INNER JOIN users u
          ON u.user_id = p.user_id

        INNER JOIN followers f
          ON f.following_id = p.user_id
         AND f.follower_id = $1

       WHERE p.status = 'PUBLISHED'

  AND NOT EXISTS (
    SELECT 1
    FROM reports r
    WHERE r.post_id = p.post_id
      AND r.reporter_id = $1
  )
  -- 3. EXCLUDE ALREADY VIEWED POSTS (NEW)
  AND NOT EXISTS (
    SELECT 1 FROM post_views pv
    WHERE pv.post_id = p.post_id AND pv.viewer_id = $1
  )
  AND (
    p.published_at < $2
    OR (
      p.published_at = $2
      AND p.id < $3
    )
  )
        ORDER BY p.published_at DESC, p.id DESC

        LIMIT $4
        `,
        [
          userId,
          decoded.published_at,
          decoded.id,
          limit + 1
        ]
      );

      rows = result.rows;
    }

    const hasMore = rows.length > limit;

    if (hasMore) {
      rows.pop();
    }

    let nextCursor = null;

    if (hasMore && rows.length > 0) {
      const lastPost = rows[rows.length - 1];

      nextCursor = Buffer.from(
        JSON.stringify({
          published_at: lastPost.published_at,
          id: lastPost.id
        })
      ).toString("base64url");
    }

    const data = rows.map((post) => ({
      id: post.id,
      post_id: post.post_id,
      local_id: post.local_id,
      user_id: post.user_id,

      user: {
        name: post.name,
        username: post.username,
        profile_image: post.profile_image
      },

      media_url: post.media_url,
      media_key: post.media_key,
      blurhash: post.blurhash,
      type: post.type,
      caption: post.caption,
      currentactivity: post.currentactivity,
      latitude: post.latitude,
      longitude: post.longitude,
      location: post.location,
      is_following:true,
      total_likes: post.total_likes,
      total_comments: post.total_comments,

      is_liked: post.is_liked,
      user_reaction: post.user_reaction || (post.is_liked ? "love" : null),

      status: post.status,
      created_at: post.created_at,
      published_at: post.published_at
    }));

    return res.json({
      data,
      pagination: {
        limit,
        hasMore,
        nextCursor
      }
    });
  } catch (error) {
    console.error("GET /posts error:", error);

    return res.status(500).json({
      error: "Failed to fetch posts"
    });
  }
});
router.get("/posts/nearby", authorization, async (req, res) => {
  const userId = req.user.userId;

  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    const latitude = Number(req.query.latitude);
    const longitude = Number(req.query.longitude);
    const radiusKm = Math.min(Math.max(Number(req.query.radius_km) || 5, 0.1), 50);
    const cursor = req.query.cursor;

    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 ||
      longitude < -180 || longitude > 180
    ) {
      return res.status(400).json({ error: "Valid latitude and longitude are required" });
    }

    let cursorDate = null;
    let cursorId = null;

    if (cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
        if (!decoded.published_at || decoded.id === undefined) {
          return res.status(400).json({ error: "Invalid cursor format" });
        }
        cursorDate = new Date(decoded.published_at);
        cursorId = decoded.id;
      } catch (error) {
        return res.status(400).json({ error: "Invalid cursor token" });
      }
    }

    const radiusMeters = radiusKm * 1000;
    
    // Single consolidated query with conditional cursor parameters
    const query = `
      WITH user_location AS (
        SELECT ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography AS geom
      )
      SELECT 
        p.id, p.post_id, p.local_id, p.user_id,
        p.media_url, p.media_key, p.blurhash, p.type, p.caption, p.currentactivity,
        p.latitude, p.longitude, p.location,
        p.total_likes, p.total_comments,
        p.status, p.created_at, p.published_at,

        u.name, u.username, u.profile_image,

        ST_Distance(p.location_point, loc.geom) AS distance_meters,

        EXISTS (
          SELECT 1 FROM post_likes pl 
          WHERE pl.post_id = p.post_id AND pl.user_id = $3
        ) AS is_liked,

        (
          SELECT pl.reaction_type
          FROM post_likes pl
          WHERE pl.post_id = p.post_id AND pl.user_id = $3
          LIMIT 1
        ) AS user_reaction,

        EXISTS (
          SELECT 1 FROM followers f 
          WHERE f.follower_id = $3 AND f.following_id = p.user_id
        ) AS is_following

      FROM posts p
      CROSS JOIN user_location loc
      INNER JOIN users u ON u.user_id = p.user_id

      WHERE p.status = 'PUBLISHED'
        AND p.user_id != $3
        AND p.location_point IS NOT NULL
        AND ST_DWithin(p.location_point, loc.geom, $4)
        AND NOT EXISTS (
          SELECT 1 FROM blocks b
          WHERE (b.blocker_id = $3 AND b.blocked_id = p.user_id)
             OR (b.blocker_id = p.user_id AND b.blocked_id = $3)
        )
        AND NOT EXISTS (
          SELECT 1 FROM reports r
          WHERE r.post_id = p.post_id AND r.reporter_id = $3
        )
          -- 3. EXCLUDE ALREADY VIEWED POSTS (NEW)
  AND NOT EXISTS (
    SELECT 1 FROM post_views pv
    WHERE pv.post_id = p.post_id AND pv.viewer_id = $3
  )
        AND ($5::timestamptz IS NULL OR (
          p.published_at < $5 OR (p.published_at = $5 AND p.id < $6)
        ))

      ORDER BY p.published_at DESC, p.id DESC
      LIMIT $7;
    `;

    const result = await pool.query(query, [
      latitude,
      longitude,
      userId,
      radiusMeters,
      cursorDate,
      cursorId,
      limit + 1,
    ]);

    const rows = result.rows;
    const hasMore = rows.length > limit;

    if (hasMore) {
      rows.pop();
    }

    let nextCursor = null;
    if (hasMore && rows.length > 0) {
      const lastPost = rows[rows.length - 1];
      nextCursor = Buffer.from(
        JSON.stringify({
          published_at: new Date(lastPost.published_at).toISOString(),
          id: lastPost.id,
        })
      ).toString("base64url");
    }

    const data = rows.map((post) => ({
      id: post.id,
      post_id: post.post_id,
      local_id: post.local_id,
      user_id: post.user_id,
      user: {
        name: post.name,
        username: post.username,
        profile_image: post.profile_image,
      },
      media_url: post.media_url,
      media_key: post.media_key,
      blurhash: post.blurhash,
      type: post.type,
      caption: post.caption,
      currentactivity: post.currentactivity,
      latitude: post.latitude,
      longitude: post.longitude,
      location: post.location,
      distance_meters: Math.round(Number(post.distance_meters)),
      total_likes: post.total_likes,
      total_comments: post.total_comments,
      is_liked: post.is_liked,
      user_reaction: post.user_reaction || (post.is_liked ? "love" : null),
      is_following: post.is_following,
      status: post.status,
      created_at: post.created_at,
      published_at: post.published_at,
    }));

    return res.json({
      data,
      pagination: {
        limit,
        hasMore,
        nextCursor,
      },
    });
  } catch (error) {
    console.error("GET /posts/nearby error:", error);
    return res.status(500).json({ error: "Failed to fetch nearby posts" });
  }
});
router.get("/posts/user/:userId", authorization, async (req, res) => {
  const viewerId = req.user.userId;
  const targetUserId = req.params.userId;

  try {
    // ============================================================
    // 1. Validate user ID
    // ============================================================

    if (!targetUserId) {
      return res.status(400).json({
        success: false,
        error: "userId is required",
      });
    }

    // ============================================================
    // 2. Pagination
    // ============================================================

    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      50
    );

    const cursor = req.query.cursor;

    let decodedCursor = null;

    if (cursor) {
      try {
        decodedCursor = JSON.parse(
          Buffer.from(cursor, "base64url").toString("utf8")
        );
      } catch (error) {
        return res.status(400).json({
          success: false,
          error: "Invalid cursor",
        });
      }

      if (
        !decodedCursor.published_at ||
        decodedCursor.id === undefined
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid cursor",
        });
      }
    }

    // ============================================================
    // 3. Build query
    // ============================================================

    const queryParams = [
      targetUserId, // $1
      viewerId,     // $2
    ];

    let cursorCondition = "";

    if (decodedCursor) {
      queryParams.push(
        decodedCursor.published_at, // $3
        decodedCursor.id            // $4
      );

      cursorCondition = `
        AND (
          p.published_at < $3
          OR (
            p.published_at = $3
            AND p.id < $4
          )
        )
      `;
    }

    const limitParamIndex = queryParams.length + 1;

    queryParams.push(limit + 1);

    // ============================================================
    // 4. Fetch posts
    // ============================================================
const result = await pool.query(
  `
  SELECT 
    p.id, 
    p.post_id, 
    p.local_id, 
    p.user_id, 

    p.media_url, 
    p.media_key, 
    p.blurhash, 
    p.type, 
    p.caption, 
    p.currentactivity, 

    p.latitude, 
    p.longitude, 
    p.location, 

    p.total_likes, 
    p.total_comments, 

    p.status, 
    p.created_at, 
    p.published_at, 

    -- Post owner
    u.name, 
    u.username, 
    u.profile_image, 

    -- Whether viewer liked this post
    EXISTS ( 
      SELECT 1 
      FROM post_likes pl 
      WHERE pl.post_id = p.post_id 
        AND pl.user_id = $2 
    ) AS is_liked, 

    (
      SELECT pl.reaction_type
      FROM post_likes pl
      WHERE pl.post_id = p.post_id
        AND pl.user_id = $2
      LIMIT 1
    ) AS user_reaction, 

    -- Whether viewer follows post owner
    EXISTS ( 
      SELECT 1 
      FROM followers f 
      WHERE f.follower_id = $2 
        AND f.following_id = p.user_id 
    ) AS is_following 

  FROM posts p 

  INNER JOIN users u 
    ON u.user_id = p.user_id 

  WHERE p.user_id = $1 

    -- Only published posts
    AND p.status = 'PUBLISHED'

    -- Exclude posts reported by the viewer
    AND NOT EXISTS (
      SELECT 1
      FROM reports r
      WHERE r.post_id = p.post_id
        AND r.reporter_id = $2
    )

    ${cursorCondition}

  ORDER BY 
    p.published_at DESC, 
    p.id DESC 

  LIMIT $${limitParamIndex}
  `,
  queryParams
);
    let rows = result.rows;

    // ============================================================
    // 5. Determine whether another page exists
    // ============================================================

    const hasMore = rows.length > limit;

    if (hasMore) {
      rows.pop();
    }

    // ============================================================
    // 6. Generate next cursor
    // ============================================================

    let nextCursor = null;

    if (hasMore && rows.length > 0) {
      const lastPost = rows[rows.length - 1];

      nextCursor = Buffer.from(
        JSON.stringify({
          published_at: lastPost.published_at,
          id: lastPost.id,
        })
      ).toString("base64url");
    }

    // ============================================================
    // 7. Format response
    // ============================================================

    const data = rows.map((post) => ({
      id: post.id,
      post_id: post.post_id,
      local_id: post.local_id,
      user_id: post.user_id,

      user: {
        name: post.name,
        username: post.username,
        profile_image: post.profile_image,
      },

      media_url: post.media_url,
      media_key: post.media_key,
      blurhash: post.blurhash,

      type: post.type,
      caption: post.caption,
      currentactivity: post.currentactivity,

      latitude: post.latitude,
      longitude: post.longitude,
      location: post.location,

      total_likes: post.total_likes,
      total_comments: post.total_comments,

      is_liked: post.is_liked,
      user_reaction: post.user_reaction || (post.is_liked ? "love" : null),
      is_following: post.is_following,

      status: post.status,
      created_at: post.created_at,
      published_at: post.published_at,
    }));

    // ============================================================
    // 8. Response
    // ============================================================

    return res.json({
      success: true,

      data,

      pagination: {
        limit,
        hasMore,
        nextCursor,
      },
    });
  } catch (error) {
    console.error("GET /posts/user/:userId error:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to fetch user posts",
    });
  }
});
router.get("/posts/me", authorization, async (req, res) => {
  const userId = req.user.userId;

  try {
    // ============================================================
    // 1. Pagination
    // ============================================================

    const limit = Math.min(
      Math.max(parseInt(req.query.limit, 10) || 20, 1),
      50
    );

    const cursor = req.query.cursor;

    let decodedCursor = null;

    if (cursor) {
      try {
        decodedCursor = JSON.parse(
          Buffer.from(cursor, "base64url").toString("utf8")
        );
      } catch (error) {
        return res.status(400).json({
          success: false,
          error: "Invalid cursor",
        });
      }

      if (
        !decodedCursor.published_at ||
        decodedCursor.id === undefined
      ) {
        return res.status(400).json({
          success: false,
          error: "Invalid cursor",
        });
      }
    }

    // ============================================================
    // 2. Build query parameters
    // ============================================================

    const queryParams = [
      userId, // $1
    ];

    let cursorCondition = "";

    if (decodedCursor) {
      queryParams.push(
        decodedCursor.published_at, // $2
        decodedCursor.id            // $3
      );

      cursorCondition = `
        AND (
          p.published_at < $2
          OR (
            p.published_at = $2
            AND p.id < $3
          )
        )
      `;
    }

    const limitParamIndex = queryParams.length + 1;

    queryParams.push(limit + 1);

    // ============================================================
    // 3. Fetch user's posts
    // ============================================================

    const result = await pool.query(
      `
      SELECT
        p.id,
        p.post_id,
        p.local_id,
        p.user_id,

        p.media_url,
        p.media_key,
        p.blurhash,
        p.type,
        p.caption,
        p.currentactivity,

        p.latitude,
        p.longitude,
        p.location,

        p.total_likes,
        p.total_comments,

        p.status,
        p.created_at,
        p.published_at,

        -- User profile
        u.name,
        u.username,
        u.profile_image,

        -- Whether current user liked this post
        EXISTS (
          SELECT 1
          FROM post_likes pl
          WHERE pl.post_id = p.post_id
            AND pl.user_id = $1
        ) AS is_liked,

        (
          SELECT pl.reaction_type
          FROM post_likes pl
          WHERE pl.post_id = p.post_id
            AND pl.user_id = $1
          LIMIT 1
        ) AS user_reaction,

        -- Whether current user follows the post owner
        EXISTS (
          SELECT 1
          FROM followers f
          WHERE f.follower_id = $1
            AND f.following_id = p.user_id
        ) AS is_following

      FROM posts p

      INNER JOIN users u
        ON u.user_id = p.user_id

      WHERE p.user_id = $1

        -- Only published posts
        AND p.status = 'PUBLISHED'

        ${cursorCondition}

      ORDER BY
        p.published_at DESC,
        p.id DESC

      LIMIT $${limitParamIndex}
      `,
      queryParams
    );

    let rows = result.rows;

    // ============================================================
    // 4. Determine whether there are more posts
    // ============================================================

    const hasMore = rows.length > limit;

    if (hasMore) {
      rows.pop();
    }

    // ============================================================
    // 5. Generate next cursor
    // ============================================================

    let nextCursor = null;

    if (hasMore && rows.length > 0) {
      const lastPost = rows[rows.length - 1];

      nextCursor = Buffer.from(
        JSON.stringify({
          published_at: lastPost.published_at,
          id: lastPost.id,
        })
      ).toString("base64url");
    }

    // ============================================================
    // 6. Format posts
    // ============================================================

    const data = rows.map((post) => ({
      id: post.id,
      post_id: post.post_id,
      local_id: post.local_id,
      user_id: post.user_id,

      user: {
        name: post.name,
        username: post.username,
        profile_image: post.profile_image,
      },

      media_url: post.media_url,
      media_key: post.media_key,
      blurhash: post.blurhash,

      type: post.type,
      caption: post.caption,
      currentactivity: post.currentactivity,

      latitude: post.latitude,
      longitude: post.longitude,
      location: post.location,

      total_likes: post.total_likes,
      total_comments: post.total_comments,

      is_liked: post.is_liked,
      user_reaction: post.user_reaction || (post.is_liked ? "love" : null),
      is_following: post.is_following,

      status: post.status,
      created_at: post.created_at,
      published_at: post.published_at,
    }));

    // ============================================================
    // 7. Response
    // ============================================================

    return res.json({
      success: true,

      data,

      pagination: {
        limit,
        hasMore,
        nextCursor,
      },
    });
  } catch (error) {
    console.error("GET /posts/me error:", error);

    return res.status(500).json({
      success: false,
      error: "Failed to fetch your posts",
    });
  }
});

module.exports = router;