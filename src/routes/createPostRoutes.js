const express = require("express");
const { PutObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

const router = express.Router();

const pool = require("../config/db");
const authorization = require("../middlewares/auth");
const s3 = require("../utils/s3");

const BUCKET_NAME = process.env.AWS_S3_BUCKET;
const AWS_REGION = process.env.AWS_REGION;
const { GetObjectCommand } = require("@aws-sdk/client-s3");
const { encode } = require("blurhash");
const sharp = require("sharp");

async function generateBlurhashFromS3(mediaKey) {
  const object = await s3.send(
    new GetObjectCommand({
      Bucket: BUCKET_NAME,
      Key: mediaKey,
    })
  );

  const chunks = [];
  for await (const chunk of object.Body) {
    chunks.push(chunk);
  }

  const imageBuffer = Buffer.concat(chunks);

  const { data, info } = await sharp(imageBuffer)
    .resize(32, 32, { fit: "inside" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  return encode(
    new Uint8ClampedArray(data),
    info.width,
    info.height,
    4,
    3
  );
}
router.post("/reserve", authorization, async (req, res) => {
  const client = await pool.connect();

  try {
    const {
      local_id,
      type,
      caption = "",
      currentActivity = "",
      latitude = null,
      longitude = null,
      location = null,
      blurhash = null,
    } = req.body;

    if (!local_id || !type) {
      return res.status(400).json({
        success: false,
        message: "local_id and type are required",
      });
    }

    const userId = req.user.userId;

    await client.query("BEGIN");

    // Check for existing reservation
    const existing = await client.query(
      `
      SELECT post_id, media_key, status, blurhash
      FROM posts
      WHERE user_id = $1
        AND local_id = $2
      LIMIT 1
      `,
      [userId, local_id]
    );

    let postId;
    let mediaKey;
    let savedBlurhash;

    if (existing.rows.length > 0) {
      postId = existing.rows[0].post_id;
      mediaKey = existing.rows[0].media_key;
      savedBlurhash = existing.rows[0].blurhash;

      if (existing.rows[0].status === "PUBLISHED") {
        await client.query("ROLLBACK");
        return res.status(409).json({
          success: false,
          message: "Post already published",
        });
      }
    } else {
      const uuid = await client.query(
        `SELECT gen_random_uuid() AS id`
      );

      postId = uuid.rows[0].id;
      mediaKey = `posts/${userId}/${postId}.jpg`;
      savedBlurhash = blurhash;

     await client.query(
  `
  INSERT INTO posts (
    post_id,
    local_id,
    user_id,
    media_key,
    type,
    caption,
    currentactivity,
    latitude,
    longitude,
    location,
    location_point,
    blurhash,
    status
  )
  VALUES (
    $1,
    $2,
    $3,
    $4,
    $5,
    $6,
    $7,
    $8::double precision,
    $9::double precision,
    $10,

    CASE
      WHEN $9::double precision IS NOT NULL
           AND $8::double precision IS NOT NULL
      THEN ST_SetSRID(
        ST_MakePoint(
          $9::double precision,
          $8::double precision
        ),
        4326
      )::geography
      ELSE NULL
    END,

    $11,
    'PENDING_UPLOAD'
  )
  `,
  [
    postId,
    local_id,
    userId,
    mediaKey,
    type,
    caption,
    currentActivity,
    latitude,
    longitude,
    location,
    blurhash,
  ]
);
    }

    await client.query("COMMIT");

    // Always generate a fresh signed URL
    const signedUrl = await getSignedUrl(
      s3,
      new PutObjectCommand({
        Bucket: BUCKET_NAME,
        Key: mediaKey,
        ContentType: "image/jpeg",
      }),
      { expiresIn: 900 }
    );

    return res.json({
      success: true,
      post_id: postId,
      signed_url: signedUrl,
      blurhash: savedBlurhash,
    });

  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Reserve post error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to reserve post",
    });
  } finally {
    client.release();
  }
});


router.post("/complete", authorization, async (req, res) => {
  const { post_id } = req.body;
  const userId = req.user.userId;

  if (!post_id) {
    return res.status(400).json({
      success: false,
      message: "post_id is required",
    });
  }

  try {
    // --------------------------------------------------
    // 1. Verify ownership and get media information
    // --------------------------------------------------

    const checkResult = await pool.query(
      `
      SELECT
        media_key,
        status,
        blurhash
      FROM posts
      WHERE post_id = $1
        AND user_id = $2
      LIMIT 1
      `,
      [post_id, userId]
    );

    if (checkResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Post not found",
      });
    }

    const {
      media_key,
      status,
      blurhash: existingBlurhash,
    } = checkResult.rows[0];

    const mediaUrl =
      `https://${BUCKET_NAME}.s3.${AWS_REGION}.amazonaws.com/${media_key}`;

    // --------------------------------------------------
    // Helper to get the complete feed post
    // --------------------------------------------------
const getCompletePost = async (db) => {
  const result = await db.query(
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

      json_build_object(
        'user_id', u.user_id,
        'name', u.name,
        'username', u.username,
        'profile_image', u.profile_image
      ) AS user

    FROM posts p

    INNER JOIN users u
      ON u.user_id = p.user_id

    WHERE p.post_id = $1
      AND p.user_id = $2

    LIMIT 1
    `,
    [post_id, userId]
  );

  return result.rows[0] ?? null;
};

    // --------------------------------------------------
    // 2. Already published
    // --------------------------------------------------

    if (status === "PUBLISHED") {
      const completedPost =
        await getCompletePost(pool);

      return res.json({
        success: true,
        post: completedPost,
      });
    }

    // --------------------------------------------------
    // 3. Generate blurhash OUTSIDE transaction
    // --------------------------------------------------

   let blurhash = existingBlurhash || null;
try {
  blurhash = await generateBlurhashFromS3(media_key);
} catch (blurhashError) {
  console.warn("Failed to generate blurhash, continuing without it:", blurhashError);
}

    // --------------------------------------------------
    // 4. Atomic DB transaction
    // --------------------------------------------------

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      // Lock the correct user's post
      const lockResult = await client.query(
        `
        SELECT status
        FROM posts
        WHERE post_id = $1
          AND user_id = $2
        FOR UPDATE
        `,
        [post_id, userId]
      );

      if (lockResult.rows.length === 0) {
        await client.query("ROLLBACK");

        return res.status(404).json({
          success: false,
          message: "Post not found",
        });
      }

      // Another request published it while we
      // were generating the blurhash.
      if (
        lockResult.rows[0].status === "PUBLISHED"
      ) {
        const completedPost =
          await getCompletePost(client);

        await client.query("COMMIT");

        return res.json({
          success: true,
          post: completedPost,
        });
      }

      // ------------------------------------------------
      // Publish post
      // ------------------------------------------------

      await client.query(
        `
        UPDATE posts
        SET
          media_url = $1,
          blurhash = $2,
          status = 'PUBLISHED',
          published_at = NOW()
        WHERE post_id = $3
          AND user_id = $4
        `,
        [
          mediaUrl,
          blurhash,
          post_id,
          userId,
        ]
      );

      // ------------------------------------------------
      // Increment user's post count
      // ------------------------------------------------

      await client.query(
        `
        UPDATE users
        SET total_posts =
          COALESCE(total_posts, 0) + 1
        WHERE user_id = $1
        `,
        [userId]
      );

      // ------------------------------------------------
      // Get final server-authoritative post
      // ------------------------------------------------

      const completedPost =
        await getCompletePost(client);

      if (!completedPost) {
        throw new Error(
          "Failed to fetch completed post"
        );
      }

      await client.query("COMMIT");

      return res.json({
        success: true,
        post: completedPost,
      });

    } catch (dbError) {
      await client.query(
        "ROLLBACK"
      ).catch(() => {});

      throw dbError;

    } finally {
      client.release();
    }

  } catch (error) {
    console.log(
      "Complete post error:",
      error
    );

    return res.status(500).json({
      success: false,
      message: "Failed to publish post",
    });
  }
});
router.delete("/", authorization, async (req, res) => {
  let client;

  try {
    const { postId } = req.body;
    const userId = req.user.userId;

    // ---------------------------------------------
    // Validation
    // ---------------------------------------------

    if (!postId) {
      return res.status(400).json({
        success: false,
        message: "postId is required",
      });
    }

    client = await pool.connect();

    await client.query("BEGIN");

    // ---------------------------------------------
    // Delete and return deleted post
    // ---------------------------------------------

    const deletedResult = await client.query(
      `
      DELETE FROM posts
      WHERE user_id = $1
        AND (post_id = $2 OR local_id = $2)
      RETURNING
        id,
        post_id,
        local_id,
        status
      `,
      [userId, postId]
    );

    if (deletedResult.rowCount === 0) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Post not found",
      });
    }

    const post = deletedResult.rows[0];

    // ---------------------------------------------
    // Update post count only for published posts
    // ---------------------------------------------

    if (post.status === "PUBLISHED") {
      await client.query(
        `
        UPDATE users
        SET total_posts = GREATEST(total_posts - 1, 0)
        WHERE user_id = $1
        `,
        [userId]
      );
    }

    await client.query("COMMIT");

    return res.status(200).json({
      success: true,
      message: "Post deleted successfully",
      post_id: post.post_id,
      local_id: post.local_id,
    });

  } catch (error) {
    if (client) {
      await client.query("ROLLBACK").catch(() => {});
    }

    console.error("Delete post error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to delete post",
    });

  } finally {
    client?.release();
  }
});

module.exports = router;