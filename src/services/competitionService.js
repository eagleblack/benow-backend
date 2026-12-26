// src/services/competitionService.js
const crypto = require("crypto");
const path = require("path");
const {
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { encode } = require("blurhash");
const sharp = require("sharp");

const {
  encodeCursor,
  decodeCursor,
} = require("../validators/competitionValidators");

function getPool(deps = {}) {
  return deps.pool || require("../config/db");
}

function getS3(deps = {}) {
  return deps.s3 || require("../utils/s3");
}

const BUCKET_NAME = process.env.AWS_S3_BUCKET;
const AWS_REGION = process.env.AWS_REGION || "ap-south-1";
const MEDIA_CDN_BASE_URL = (process.env.MEDIA_CDN_BASE_URL || "").replace(
  /\/+$/,
  ""
);
const SIGNED_URL_EXPIRES_SECONDS = 900; // 15 minutes (matches createPostRoutes)

class ServiceError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.name = "ServiceError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function buildMediaUrl(mediaKey) {
  if (!mediaKey) return null;
  if (MEDIA_CDN_BASE_URL) {
    return `${MEDIA_CDN_BASE_URL}/${mediaKey}`;
  }
  return `https://${BUCKET_NAME}.s3.${AWS_REGION}.amazonaws.com/${mediaKey}`;
}

function isCompetitionActive(competition, now = new Date()) {
  if (!competition) return false;
  const activeStatus =
    competition.status === "LIVE" || competition.status === "TRENDING";
  const start = new Date(competition.start_date);
  const end = new Date(competition.end_date);
  return activeStatus && start <= now && end >= now;
}

function formatCompetition(row) {
  if (!row) return null;
  const result = {
    competition_id: row.competition_id,
    title: row.title,
    category: row.category,
    description: row.description,
    background_image_url: row.background_image_url,
    winning_amount: Number(row.winning_amount || 0),
    currency: row.currency || "INR",
    start_date: row.start_date,
    end_date: row.end_date,
    status: row.status,
    participants_count: Number(row.participants_count || 0),
    votes_count: Number(row.votes_count || 0),
    finalized_at: row.finalized_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };

  if (row.is_joined !== undefined) {
    result.is_joined = Boolean(row.is_joined);
  }
  if (row.created_by !== undefined) {
    result.created_by = row.created_by;
  }
  if (row.background_media_key !== undefined) {
    result.background_media_key = row.background_media_key;
  }

  return result;
}

function formatEntryForFeed(row) {
  return {
    entry_id: row.entry_id,
    competition_id: row.competition_id,
    media_url: row.media_url,
    media_key: row.media_key,
    blurhash: row.blurhash || null,
    caption: row.caption || "",
    votes_count: Number(row.votes_count || 0),
    is_voted: Boolean(row.is_voted),
    created_at: row.created_at,
    published_at: row.published_at || null,
    user: {
      user_id: row.user_id,
      username: row.username,
      profile_image: row.profile_image,
      location: row.location || null,
    },
  };
}

function formatEntryForAdmin(row) {
  return {
    entry_id: row.entry_id,
    competition_id: row.competition_id,
    user_id: row.user_id,
    media_key: row.media_key,
    media_url: row.media_url,
    blurhash: row.blurhash || null,
    caption: row.caption || "",
    status: row.status,
    moderation_reason: row.moderation_reason || null,
    votes_count: Number(row.votes_count || 0),
    published_at: row.published_at || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    user: {
      user_id: row.user_id,
      username: row.username,
      name: row.name,
      profile_image: row.profile_image,
      location: row.location || null,
    },
  };
}

// =============================================================================
// S3 Helpers
// =============================================================================

async function uploadBannerToS3(file, s3 = getS3()) {
  const ext = path.extname(file.originalname || "").toLowerCase() || ".jpg";
  const safeExt = [".jpg", ".jpeg", ".png", ".webp"].includes(ext)
    ? ext
    : ".jpg";
  const uniqueName = `${Date.now()}-${crypto.randomUUID()}${safeExt}`;
  const mediaKey = `competitions/banners/${uniqueName}`;

  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: mediaKey,
      Body: file.buffer,
      ContentType: file.mimetype || "image/jpeg",
    })
  );

  return {
    mediaKey,
    mediaUrl: buildMediaUrl(mediaKey),
  };
}

async function deleteS3Object(mediaKey, s3 = getS3()) {
  if (!mediaKey) return;
  try {
    await s3.send(
      new DeleteObjectCommand({
        Bucket: BUCKET_NAME,
        Key: mediaKey,
      })
    );
  } catch (err) {
    console.error(`Failed to clean up S3 object [${mediaKey}]:`, err);
  }
}

async function generateEntryUploadUrl(
  mediaKey,
  contentType = "image/jpeg",
  s3 = getS3()
) {
  return getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: mediaKey,
      ContentType: contentType,
    }),
    { expiresIn: SIGNED_URL_EXPIRES_SECONDS }
  );
}

async function verifyUploadedMedia(mediaKey, s3 = getS3()) {
  try {
    const head = await s3.send(
      new HeadObjectCommand({
        Bucket: BUCKET_NAME,
        Key: mediaKey,
      })
    );

    if (!head.ContentLength || head.ContentLength <= 0) {
      throw new ServiceError(
        400,
        "MEDIA_EMPTY",
        "Uploaded media file is empty"
      );
    }

    return {
      contentType: head.ContentType || null,
      contentLength: head.ContentLength,
    };
  } catch (err) {
    if (err instanceof ServiceError) throw err;
    const status = err?.$metadata?.httpStatusCode;
    if (err?.name === "NotFound" || status === 404) {
      throw new ServiceError(
        400,
        "MEDIA_NOT_UPLOADED",
        "Media file has not been uploaded to storage yet"
      );
    }
    throw err;
  }
}

async function generateBlurhashFromS3(mediaKey, s3 = getS3()) {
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

// =============================================================================
// Admin Services
// =============================================================================

async function createCompetition(
  data,
  adminId,
  bannerFile = null,
  deps = {}
) {
  const pool = getPool(deps);
  const s3 = getS3(deps);

  let uploadedKey = null;
  let backgroundImageUrl = data.background_image_url;

  try {
    if (bannerFile && bannerFile.buffer) {
      const uploadRes = await uploadBannerToS3(bannerFile, s3);
      uploadedKey = uploadRes.mediaKey;
      backgroundImageUrl = uploadRes.mediaUrl;
    }

    const result = await pool.query(
      `
      INSERT INTO competitions (
        title,
        category,
        description,
        background_media_key,
        background_image_url,
        winning_amount,
        currency,
        start_date,
        end_date,
        status,
        created_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *
      `,
      [
        data.title,
        data.category,
        data.description,
        uploadedKey,
        backgroundImageUrl,
        data.winning_amount,
        data.currency,
        data.start_date,
        data.end_date,
        data.status,
        adminId || null,
      ]
    );

    return formatCompetition(result.rows[0]);
  } catch (err) {
    if (uploadedKey) {
      await deleteS3Object(uploadedKey, s3);
    }
    throw err;
  }
}

async function getCompetitionById(competitionId, deps = {}) {
  const pool = getPool(deps);
  const res = await pool.query(
    `SELECT * FROM competitions WHERE competition_id = $1 LIMIT 1`,
    [competitionId]
  );
  return res.rows[0] || null;
}

async function updateCompetition(
  competitionId,
  updates,
  bannerFile = null,
  deps = {}
) {
  const pool = getPool(deps);
  const s3 = getS3(deps);

  let uploadedKey = null;
  let oldMediaKey = null;

  try {
    if (bannerFile && bannerFile.buffer) {
      const uploadRes = await uploadBannerToS3(bannerFile, s3);
      uploadedKey = uploadRes.mediaKey;
      updates.background_media_key = uploadRes.mediaKey;
      updates.background_image_url = uploadRes.mediaUrl;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const existingRes = await client.query(
        `SELECT * FROM competitions WHERE competition_id = $1 FOR UPDATE`,
        [competitionId]
      );

      if (existingRes.rowCount === 0) {
        await client.query("ROLLBACK");
        if (uploadedKey) await deleteS3Object(uploadedKey, s3);
        throw new ServiceError(
          404,
          "COMPETITION_NOT_FOUND",
          "Competition not found"
        );
      }

      const existing = existingRes.rows[0];
      oldMediaKey = existing.background_media_key;

      // Prevent reopening or changing prize dates after finalization
      if (
        existing.finalized_at &&
        updates.status &&
        updates.status !== "ENDED"
      ) {
        await client.query("ROLLBACK");
        if (uploadedKey) await deleteS3Object(uploadedKey, s3);
        throw new ServiceError(
          409,
          "COMPETITION_ALREADY_FINALIZED",
          "Cannot change status of a finalized competition"
        );
      }

      // Re-check effective date range inside the lock
      const effectiveStart = new Date(
        updates.start_date || existing.start_date
      );
      const effectiveEnd = new Date(updates.end_date || existing.end_date);
      if (effectiveEnd <= effectiveStart) {
        await client.query("ROLLBACK");
        if (uploadedKey) await deleteS3Object(uploadedKey, s3);
        throw new ServiceError(
          400,
          "INVALID_DATE_RANGE",
          "end_date must be after start_date"
        );
      }

      const allowedColumns = [
        "title",
        "category",
        "description",
        "background_media_key",
        "background_image_url",
        "winning_amount",
        "currency",
        "start_date",
        "end_date",
        "status",
      ];

      const setClauses = [];
      const values = [];

      for (const col of allowedColumns) {
        if (updates[col] !== undefined) {
          values.push(updates[col]);
          setClauses.push(`${col} = $${values.length}`);
        }
      }

      setClauses.push(`updated_at = NOW()`);
      values.push(competitionId);

      const updateRes = await client.query(
        `
        UPDATE competitions
        SET ${setClauses.join(", ")}
        WHERE competition_id = $${values.length}
        RETURNING *
        `,
        values
      );

      await client.query("COMMIT");

      // Best-effort cleanup of replaced banner image
      if (uploadedKey && oldMediaKey && oldMediaKey !== uploadedKey) {
        deleteS3Object(oldMediaKey, s3).catch(() => {});
      }

      return formatCompetition(updateRes.rows[0]);
    } catch (dbErr) {
      await client.query("ROLLBACK").catch(() => {});
      if (uploadedKey) await deleteS3Object(uploadedKey, s3);
      throw dbErr;
    } finally {
      client.release();
    }
  } catch (err) {
    throw err;
  }
}

async function listAdminCompetitions(
  { status = null, category = null, page = 1, limit = 20, offset = 0 } = {},
  deps = {}
) {
  const pool = getPool(deps);

  const conditions = [];
  const params = [];

  if (status) {
    params.push(status.toUpperCase());
    conditions.push(`status = $${params.length}`);
  }

  if (category) {
    params.push(category.trim());
    conditions.push(`LOWER(category) = LOWER($${params.length})`);
  }

  const whereClause =
    conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const countRes = await pool.query(
    `SELECT COUNT(*)::INT AS total FROM competitions ${whereClause}`,
    params
  );

  const listParams = [...params, limit, offset];
  const listRes = await pool.query(
    `
    SELECT *
    FROM competitions
    ${whereClause}
    ORDER BY created_at DESC
    LIMIT $${listParams.length - 1}
    OFFSET $${listParams.length}
    `,
    listParams
  );

  const total = countRes.rows[0]?.total || 0;

  return {
    data: listRes.rows.map(formatCompetition),
    pagination: {
      page,
      limit,
      total,
      total_pages: Math.ceil(total / limit),
      has_more: offset + listRes.rows.length < total,
    },
  };
}

async function listAdminCompetitionEntries(
  competitionId,
  { status = null, page = 1, limit = 20, offset = 0 } = {},
  deps = {}
) {
  const pool = getPool(deps);

  const compCheck = await pool.query(
    `SELECT competition_id FROM competitions WHERE competition_id = $1 LIMIT 1`,
    [competitionId]
  );

  if (compCheck.rowCount === 0) {
    throw new ServiceError(
      404,
      "COMPETITION_NOT_FOUND",
      "Competition not found"
    );
  }

  const conditions = [`e.competition_id = $1`];
  const params = [competitionId];

  if (status) {
    params.push(status.toUpperCase());
    conditions.push(`e.status = $${params.length}`);
  }

  const whereClause = `WHERE ${conditions.join(" AND ")}`;

  const countRes = await pool.query(
    `SELECT COUNT(*)::INT AS total FROM competition_entries e ${whereClause}`,
    params
  );

  const listParams = [...params, limit, offset];
  const listRes = await pool.query(
    `
    SELECT
      e.*,
      u.username,
      u.name,
      u.profile_image,
      u.location
    FROM competition_entries e
    INNER JOIN users u ON u.user_id = e.user_id
    ${whereClause}
    ORDER BY e.votes_count DESC, e.created_at ASC
    LIMIT $${listParams.length - 1}
    OFFSET $${listParams.length}
    `,
    listParams
  );

  const total = countRes.rows[0]?.total || 0;

  return {
    data: listRes.rows.map(formatEntryForAdmin),
    pagination: {
      page,
      limit,
      total,
      total_pages: Math.ceil(total / limit),
      has_more: offset + listRes.rows.length < total,
    },
  };
}

async function moderateCompetitionEntry(
  competitionId,
  entryId,
  { status, reason = null },
  deps = {}
) {
  const pool = getPool(deps);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Consistent lock order: competitions -> competition_entries
    const compRes = await client.query(
      `
      SELECT competition_id, finalized_at, participants_count, votes_count
      FROM competitions
      WHERE competition_id = $1
      FOR UPDATE
      `,
      [competitionId]
    );

    if (compRes.rowCount === 0) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        404,
        "COMPETITION_NOT_FOUND",
        "Competition not found"
      );
    }

    if (compRes.rows[0].finalized_at) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        "COMPETITION_ALREADY_FINALIZED",
        "Cannot moderate entries of a finalized competition"
      );
    }

    const entryRes = await client.query(
      `
      SELECT *
      FROM competition_entries
      WHERE entry_id = $1
        AND competition_id = $2
      FOR UPDATE
      `,
      [entryId, competitionId]
    );

    if (entryRes.rowCount === 0) {
      await client.query("ROLLBACK");
      throw new ServiceError(404, "ENTRY_NOT_FOUND", "Entry not found");
    }

    const entry = entryRes.rows[0];
    const previousStatus = entry.status;
    const entryVotes = Number(entry.votes_count || 0);

    const updatedEntryRes = await client.query(
      `
      UPDATE competition_entries
      SET
        status = $1,
        moderation_reason = $2,
        updated_at = NOW()
      WHERE entry_id = $3
        AND competition_id = $4
      RETURNING *
      `,
      [status, reason, entryId, competitionId]
    );

    // Adjust cached competition counters when crossing PUBLISHED boundary
    let updatedComp = compRes.rows[0];
    if (previousStatus === "PUBLISHED" && status !== "PUBLISHED") {
      const compUpdate = await client.query(
        `
        UPDATE competitions
        SET
          participants_count = GREATEST(participants_count - 1, 0),
          votes_count = GREATEST(votes_count - $1, 0),
          updated_at = NOW()
        WHERE competition_id = $2
        RETURNING competition_id, participants_count, votes_count
        `,
        [entryVotes, competitionId]
      );
      updatedComp = compUpdate.rows[0];
    } else if (previousStatus !== "PUBLISHED" && status === "PUBLISHED") {
      const compUpdate = await client.query(
        `
        UPDATE competitions
        SET
          participants_count = participants_count + 1,
          votes_count = votes_count + $1,
          updated_at = NOW()
        WHERE competition_id = $2
        RETURNING competition_id, participants_count, votes_count
        `,
        [entryVotes, competitionId]
      );
      updatedComp = compUpdate.rows[0];
    }

    await client.query("COMMIT");

    return {
      entry: {
        entry_id: updatedEntryRes.rows[0].entry_id,
        competition_id: updatedEntryRes.rows[0].competition_id,
        user_id: updatedEntryRes.rows[0].user_id,
        status: updatedEntryRes.rows[0].status,
        previous_status: previousStatus,
        moderation_reason: updatedEntryRes.rows[0].moderation_reason,
        votes_count: Number(updatedEntryRes.rows[0].votes_count || 0),
        updated_at: updatedEntryRes.rows[0].updated_at,
      },
      competition_counts: {
        participants_count: Number(updatedComp.participants_count || 0),
        votes_count: Number(updatedComp.votes_count || 0),
      },
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function finalizeCompetition(
  competitionId,
  { winner_count = 3, prize_amounts = null } = {},
  deps = {}
) {
  const pool = getPool(deps);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const compRes = await client.query(
      `
      SELECT *
      FROM competitions
      WHERE competition_id = $1
      FOR UPDATE
      `,
      [competitionId]
    );

    if (compRes.rowCount === 0) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        404,
        "COMPETITION_NOT_FOUND",
        "Competition not found"
      );
    }

    const competition = compRes.rows[0];

    if (competition.finalized_at) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        "COMPETITION_ALREADY_FINALIZED",
        "Competition has already been finalized"
      );
    }

    if (competition.status === "CANCELLED") {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        "COMPETITION_CANCELLED",
        "Cannot finalize a cancelled competition"
      );
    }

    // Snapshot top published entries ordered deterministically
    const topEntriesRes = await client.query(
      `
      SELECT
        entry_id,
        user_id,
        votes_count
      FROM competition_entries
      WHERE competition_id = $1
        AND status = 'PUBLISHED'
      ORDER BY votes_count DESC, created_at ASC, entry_id ASC
      LIMIT $2
      `,
      [competitionId, winner_count]
    );

    const winners = [];
    for (let i = 0; i < topEntriesRes.rows.length; i++) {
      const entry = topEntriesRes.rows[i];
      const rank = i + 1;
      const prizeAmount = Array.isArray(prize_amounts)
        ? Number(prize_amounts[i] ?? 0)
        : rank === 1
          ? Number(competition.winning_amount || 0)
          : 0;

      const winnerInsert = await client.query(
        `
        INSERT INTO competition_winners (
          competition_id,
          entry_id,
          user_id,
          rank,
          final_votes,
          prize_amount,
          payout_status
        )
        VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
        RETURNING *
        `,
        [
          competitionId,
          entry.entry_id,
          entry.user_id,
          rank,
          entry.votes_count,
          prizeAmount,
        ]
      );

      winners.push({
        winner_id: winnerInsert.rows[0].winner_id,
        competition_id: winnerInsert.rows[0].competition_id,
        entry_id: winnerInsert.rows[0].entry_id,
        user_id: winnerInsert.rows[0].user_id,
        rank: winnerInsert.rows[0].rank,
        final_votes: Number(winnerInsert.rows[0].final_votes || 0),
        prize_amount: Number(winnerInsert.rows[0].prize_amount || 0),
        payout_status: winnerInsert.rows[0].payout_status,
        awarded_at: winnerInsert.rows[0].awarded_at,
      });
    }

    const updatedCompRes = await client.query(
      `
      UPDATE competitions
      SET
        status = 'ENDED',
        finalized_at = NOW(),
        updated_at = NOW()
      WHERE competition_id = $1
      RETURNING *
      `,
      [competitionId]
    );

    await client.query("COMMIT");

    return {
      competition: formatCompetition(updatedCompRes.rows[0]),
      winners,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// =============================================================================
// App User Services
// =============================================================================

async function listCompetitions(
  userId,
  { status = null, category = null, page = 1, limit = 20, offset = 0 } = {},
  deps = {}
) {
  const pool = getPool(deps);

  const conditions = [`c.status != 'CANCELLED'`];
  const params = [userId];

  if (status) {
    params.push(status.toUpperCase());
    conditions.push(`c.status = $${params.length}`);
  }

  if (category) {
    params.push(category.trim());
    conditions.push(`LOWER(c.category) = LOWER($${params.length})`);
  }

  const whereClause = `WHERE ${conditions.join(" AND ")}`;

  // Count query does not need userId ($1)
  const countParams = params.slice(1);
  const countConditions = conditions.map((clause) =>
    clause.replace(/\$(\d+)/g, (_, n) => `$${Number(n) - 1}`)
  );
  const countWhere = `WHERE ${countConditions.join(" AND ")}`;

  const countRes = await pool.query(
    `SELECT COUNT(*)::INT AS total FROM competitions c ${countWhere}`,
    countParams
  );

  const listParams = [...params, limit, offset];
  const listRes = await pool.query(
    `
    SELECT
      c.competition_id,
      c.title,
      c.category,
      c.description,
      c.background_image_url,
      c.winning_amount,
      c.currency,
      c.start_date,
      c.end_date,
      c.status,
      c.participants_count,
      c.votes_count,
      c.finalized_at,
      c.created_at,
      c.updated_at,
      EXISTS (
        SELECT 1
        FROM competition_entries e
        WHERE e.competition_id = c.competition_id
          AND e.user_id = $1
          AND e.status = 'PUBLISHED'
      ) AS is_joined
    FROM competitions c
    ${whereClause}
    ORDER BY
      CASE c.status
        WHEN 'TRENDING' THEN 1
        WHEN 'LIVE' THEN 2
        WHEN 'UPCOMING' THEN 3
        WHEN 'ENDED' THEN 4
        ELSE 5
      END,
      c.start_date DESC
    LIMIT $${listParams.length - 1}
    OFFSET $${listParams.length}
    `,
    listParams
  );

  const total = countRes.rows[0]?.total || 0;

  return {
    data: listRes.rows.map(formatCompetition),
    pagination: {
      page,
      limit,
      total,
      total_pages: Math.ceil(total / limit),
      has_more: offset + listRes.rows.length < total,
    },
  };
}

async function reserveCompetitionEntry(
  competitionId,
  userId,
  { caption = "", blurhash = null } = {},
  deps = {}
) {
  const pool = getPool(deps);
  const s3 = getS3(deps);
  const client = await pool.connect();

  let entryId;
  let mediaKey;
  let savedBlurhash;

  try {
    await client.query("BEGIN");

    const compRes = await client.query(
      `
      SELECT competition_id, status, start_date, end_date
      FROM competitions
      WHERE competition_id = $1
      FOR SHARE
      `,
      [competitionId]
    );

    if (compRes.rowCount === 0) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        404,
        "COMPETITION_NOT_FOUND",
        "Competition not found"
      );
    }

    if (!isCompetitionActive(compRes.rows[0])) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        "COMPETITION_NOT_ACTIVE",
        "This competition is not currently open for entries"
      );
    }

    // Check existing non-deleted entry for this user in this competition
    const existingRes = await client.query(
      `
      SELECT entry_id, media_key, status, blurhash, caption
      FROM competition_entries
      WHERE competition_id = $1
        AND user_id = $2
        AND status IN ('RESERVED', 'PUBLISHED', 'DISQUALIFIED')
      LIMIT 1
      FOR UPDATE
      `,
      [competitionId, userId]
    );

    if (existingRes.rowCount > 0) {
      const existing = existingRes.rows[0];

      if (existing.status === "PUBLISHED") {
        await client.query("ROLLBACK");
        throw new ServiceError(
          409,
          "ALREADY_JOINED",
          "You have already submitted an entry for this competition"
        );
      }

      if (existing.status === "DISQUALIFIED") {
        await client.query("ROLLBACK");
        throw new ServiceError(
          403,
          "ENTRY_DISQUALIFIED",
          "Your previous entry for this competition was disqualified"
        );
      }

      // Reuse RESERVED row and update caption/blurhash if re-supplied
      entryId = existing.entry_id;
      mediaKey = existing.media_key;
      savedBlurhash = blurhash ?? existing.blurhash;

      await client.query(
        `
        UPDATE competition_entries
        SET
          caption = $1,
          blurhash = $2,
          updated_at = NOW()
        WHERE entry_id = $3
        `,
        [caption, savedBlurhash, entryId]
      );
    } else {
      entryId = crypto.randomUUID();
      mediaKey = `competitions/${competitionId}/entries/${userId}/${entryId}.jpg`;
      savedBlurhash = blurhash;

      await client.query(
        `
        INSERT INTO competition_entries (
          entry_id,
          competition_id,
          user_id,
          media_key,
          blurhash,
          caption,
          status
        )
        VALUES ($1, $2, $3, $4, $5, $6, 'RESERVED')
        `,
        [entryId, competitionId, userId, mediaKey, savedBlurhash, caption]
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    // Handle concurrent duplicate reservation hitting partial unique index
    if (err.code === "23505") {
      throw new ServiceError(
        409,
        "ALREADY_JOINED",
        "An entry reservation already exists for this competition"
      );
    }
    throw err;
  } finally {
    client.release();
  }

  const signedUrl = await generateEntryUploadUrl(mediaKey, "image/jpeg", s3);

  return {
    entry_id: entryId,
    signed_url: signedUrl,
    media_key: mediaKey,
    blurhash: savedBlurhash,
    expires_in: SIGNED_URL_EXPIRES_SECONDS,
  };
}

async function completeCompetitionEntry(
  competitionId,
  userId,
  { entry_id },
  deps = {}
) {
  const pool = getPool(deps);
  const s3 = getS3(deps);

  // 1. Check ownership and existing entry status before hitting S3
  const checkRes = await pool.query(
    `
    SELECT entry_id, competition_id, user_id, media_key, status, blurhash
    FROM competition_entries
    WHERE entry_id = $1
      AND competition_id = $2
      AND user_id = $3
    LIMIT 1
    `,
    [entry_id, competitionId, userId]
  );

  if (checkRes.rowCount === 0) {
    throw new ServiceError(404, "ENTRY_NOT_FOUND", "Entry not found");
  }

  const existing = checkRes.rows[0];

  const fetchCompleteEntry = async (db) => {
    const res = await db.query(
      `
      SELECT
        e.*,
        u.username,
        u.profile_image,
        u.location,
        EXISTS (
          SELECT 1
          FROM competition_votes v
          WHERE v.entry_id = e.entry_id
            AND v.voter_user_id = $2
        ) AS is_voted
      FROM competition_entries e
      INNER JOIN users u ON u.user_id = e.user_id
      WHERE e.entry_id = $1
      LIMIT 1
      `,
      [entry_id, userId]
    );
    return res.rows[0] ? formatEntryForFeed(res.rows[0]) : null;
  };

  // Idempotent return if already published
  if (existing.status === "PUBLISHED") {
    return await fetchCompleteEntry(pool);
  }

  if (existing.status !== "RESERVED") {
    throw new ServiceError(
      409,
      "INVALID_ENTRY_STATUS",
      `Cannot complete entry with status '${existing.status}'`
    );
  }

  // 2. Verify uploaded S3 object exists OUTSIDE DB transaction
  await verifyUploadedMedia(existing.media_key, s3);

  // 3. Generate blurhash OUTSIDE DB transaction (non-fatal fallback)
  let blurhash = existing.blurhash || null;
  try {
    blurhash = await generateBlurhashFromS3(existing.media_key, s3);
  } catch (blurhashError) {
    console.warn(
      "Failed to generate competition entry blurhash, continuing without it:",
      blurhashError
    );
  }

  const mediaUrl = buildMediaUrl(existing.media_key);

  // 4. Atomically publish entry & increment participants_count
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const compRes = await client.query(
      `
      SELECT competition_id, status, start_date, end_date
      FROM competitions
      WHERE competition_id = $1
      FOR UPDATE
      `,
      [competitionId]
    );

    if (compRes.rowCount === 0) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        404,
        "COMPETITION_NOT_FOUND",
        "Competition not found"
      );
    }

    const lockRes = await client.query(
      `
      SELECT status
      FROM competition_entries
      WHERE entry_id = $1
        AND competition_id = $2
        AND user_id = $3
      FOR UPDATE
      `,
      [entry_id, competitionId, userId]
    );

    if (lockRes.rowCount === 0) {
      await client.query("ROLLBACK");
      throw new ServiceError(404, "ENTRY_NOT_FOUND", "Entry not found");
    }

    // Another concurrent request already published this entry
    if (lockRes.rows[0].status === "PUBLISHED") {
      const completed = await fetchCompleteEntry(client);
      await client.query("COMMIT");
      return completed;
    }

    if (lockRes.rows[0].status !== "RESERVED") {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        "INVALID_ENTRY_STATUS",
        `Cannot complete entry with status '${lockRes.rows[0].status}'`
      );
    }

    if (!isCompetitionActive(compRes.rows[0])) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        "COMPETITION_NOT_ACTIVE",
        "This competition is no longer accepting entries"
      );
    }

    await client.query(
      `
      UPDATE competition_entries
      SET
        media_url = $1,
        blurhash = $2,
        status = 'PUBLISHED',
        published_at = NOW(),
        updated_at = NOW()
      WHERE entry_id = $3
        AND competition_id = $4
        AND user_id = $5
      `,
      [mediaUrl, blurhash, entry_id, competitionId, userId]
    );

    await client.query(
      `
      UPDATE competitions
      SET
        participants_count = participants_count + 1,
        updated_at = NOW()
      WHERE competition_id = $1
      `,
      [competitionId]
    );

    const completed = await fetchCompleteEntry(client);
    await client.query("COMMIT");
    return completed;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function listCompetitionEntries(
  competitionId,
  userId,
  { limit = 20, cursor = null } = {},
  deps = {}
) {
  const pool = getPool(deps);

  const compCheck = await pool.query(
    `SELECT competition_id FROM competitions WHERE competition_id = $1 LIMIT 1`,
    [competitionId]
  );

  if (compCheck.rowCount === 0) {
    throw new ServiceError(
      404,
      "COMPETITION_NOT_FOUND",
      "Competition not found"
    );
  }

  let cursorClause = "";
  const params = [competitionId, userId];

  if (cursor) {
    const decoded = decodeCursor(cursor);
    if (
      !decoded ||
      decoded.votes_count === undefined ||
      !decoded.created_at ||
      !decoded.entry_id
    ) {
      throw new ServiceError(400, "INVALID_CURSOR", "Invalid cursor token");
    }

    params.push(
      Number(decoded.votes_count),
      decoded.created_at,
      decoded.entry_id
    );
    cursorClause = `
      AND (
        e.votes_count < $3
        OR (e.votes_count = $3 AND e.created_at > $4)
        OR (e.votes_count = $3 AND e.created_at = $4 AND e.entry_id > $5)
      )
    `;
  }

  params.push(limit + 1);
  const res = await pool.query(
    `
    SELECT
      e.entry_id,
      e.competition_id,
      e.user_id,
      e.media_key,
      e.media_url,
      e.blurhash,
      e.caption,
      e.votes_count,
      e.created_at,
      e.published_at,
      u.username,
      u.profile_image,
      u.location,
      EXISTS (
        SELECT 1
        FROM competition_votes v
        WHERE v.entry_id = e.entry_id
          AND v.voter_user_id = $2
      ) AS is_voted
    FROM competition_entries e
    INNER JOIN users u ON u.user_id = e.user_id
    WHERE e.competition_id = $1
      AND e.status = 'PUBLISHED'
      ${cursorClause}
    ORDER BY e.votes_count DESC, e.created_at ASC, e.entry_id ASC
    LIMIT $${params.length}
    `,
    params
  );

  const rows = res.rows;
  const hasMore = rows.length > limit;
  if (hasMore) {
    rows.pop();
  }

  let nextCursor = null;
  if (hasMore && rows.length > 0) {
    const last = rows[rows.length - 1];
    nextCursor = encodeCursor({
      votes_count: Number(last.votes_count || 0),
      created_at: new Date(last.created_at).toISOString(),
      entry_id: last.entry_id,
    });
  }

  return {
    data: rows.map(formatEntryForFeed),
    pagination: {
      limit,
      has_more: hasMore,
      next_cursor: nextCursor,
    },
  };
}

async function castVote(competitionId, entryId, userId, deps = {}) {
  const pool = getPool(deps);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Lock competition -> entry in consistent order
    const compRes = await client.query(
      `
      SELECT competition_id, status, start_date, end_date
      FROM competitions
      WHERE competition_id = $1
      FOR UPDATE
      `,
      [competitionId]
    );

    if (compRes.rowCount === 0) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        404,
        "COMPETITION_NOT_FOUND",
        "Competition not found"
      );
    }

    if (!isCompetitionActive(compRes.rows[0])) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        "COMPETITION_NOT_ACTIVE",
        "Voting is closed for this competition"
      );
    }

    const entryRes = await client.query(
      `
      SELECT entry_id, status, votes_count
      FROM competition_entries
      WHERE entry_id = $1
        AND competition_id = $2
      FOR UPDATE
      `,
      [entryId, competitionId]
    );

    if (entryRes.rowCount === 0) {
      await client.query("ROLLBACK");
      throw new ServiceError(404, "ENTRY_NOT_FOUND", "Entry not found");
    }

    if (entryRes.rows[0].status !== "PUBLISHED") {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        "ENTRY_NOT_VOTABLE",
        "Only published entries can receive votes"
      );
    }

    // Idempotent insert
    const insertRes = await client.query(
      `
      INSERT INTO competition_votes (competition_id, entry_id, voter_user_id)
      VALUES ($1, $2, $3)
      ON CONFLICT (entry_id, voter_user_id) DO NOTHING
      RETURNING vote_id
      `,
      [competitionId, entryId, userId]
    );

    let votesCount = Number(entryRes.rows[0].votes_count || 0);

    if (insertRes.rowCount > 0) {
      const updatedEntry = await client.query(
        `
        UPDATE competition_entries
        SET votes_count = votes_count + 1, updated_at = NOW()
        WHERE entry_id = $1
        RETURNING votes_count
        `,
        [entryId]
      );
      votesCount = Number(updatedEntry.rows[0].votes_count || 0);

      await client.query(
        `
        UPDATE competitions
        SET votes_count = votes_count + 1, updated_at = NOW()
        WHERE competition_id = $1
        `,
        [competitionId]
      );
    }

    await client.query("COMMIT");

    return {
      entry_id: entryId,
      is_voted: true,
      votes_count: votesCount,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function removeVote(competitionId, entryId, userId, deps = {}) {
  const pool = getPool(deps);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const compRes = await client.query(
      `
      SELECT competition_id, status, start_date, end_date
      FROM competitions
      WHERE competition_id = $1
      FOR UPDATE
      `,
      [competitionId]
    );

    if (compRes.rowCount === 0) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        404,
        "COMPETITION_NOT_FOUND",
        "Competition not found"
      );
    }

    if (!isCompetitionActive(compRes.rows[0])) {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        "COMPETITION_NOT_ACTIVE",
        "Voting is closed for this competition"
      );
    }

    const entryRes = await client.query(
      `
      SELECT entry_id, status, votes_count
      FROM competition_entries
      WHERE entry_id = $1
        AND competition_id = $2
      FOR UPDATE
      `,
      [entryId, competitionId]
    );

    if (entryRes.rowCount === 0) {
      await client.query("ROLLBACK");
      throw new ServiceError(404, "ENTRY_NOT_FOUND", "Entry not found");
    }

    if (entryRes.rows[0].status !== "PUBLISHED") {
      await client.query("ROLLBACK");
      throw new ServiceError(
        409,
        "ENTRY_NOT_VOTABLE",
        "Only published entries can have votes removed"
      );
    }

    const deleteRes = await client.query(
      `
      DELETE FROM competition_votes
      WHERE competition_id = $1
        AND entry_id = $2
        AND voter_user_id = $3
      RETURNING vote_id
      `,
      [competitionId, entryId, userId]
    );

    let votesCount = Number(entryRes.rows[0].votes_count || 0);

    if (deleteRes.rowCount > 0) {
      const updatedEntry = await client.query(
        `
        UPDATE competition_entries
        SET votes_count = GREATEST(votes_count - 1, 0), updated_at = NOW()
        WHERE entry_id = $1
        RETURNING votes_count
        `,
        [entryId]
      );
      votesCount = Number(updatedEntry.rows[0].votes_count || 0);

      await client.query(
        `
        UPDATE competitions
        SET votes_count = GREATEST(votes_count - 1, 0), updated_at = NOW()
        WHERE competition_id = $1
        `,
        [competitionId]
      );
    }

    await client.query("COMMIT");

    return {
      entry_id: entryId,
      is_voted: false,
      votes_count: votesCount,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function getCompetitionRanking(
  competitionId,
  userId,
  { limit = 20, page = 1, offset = 0 } = {},
  deps = {}
) {
  const pool = getPool(deps);

  const compRes = await pool.query(
    `
    SELECT competition_id, title, status, participants_count, votes_count, finalized_at
    FROM competitions
    WHERE competition_id = $1
    LIMIT 1
    `,
    [competitionId]
  );

  if (compRes.rowCount === 0) {
    throw new ServiceError(
      404,
      "COMPETITION_NOT_FOUND",
      "Competition not found"
    );
  }

  const [rankingsRes, myEntryRes, totalRes] = await Promise.all([
    pool.query(
      `
      WITH ranked AS (
        SELECT
          ROW_NUMBER() OVER (ORDER BY e.votes_count DESC, e.created_at ASC, e.entry_id ASC)::INT AS rank,
          e.entry_id,
          e.user_id,
          e.media_url,
          e.blurhash,
          e.caption,
          e.votes_count,
          e.created_at,
          u.username,
          u.profile_image
        FROM competition_entries e
        INNER JOIN users u ON u.user_id = e.user_id
        WHERE e.competition_id = $1
          AND e.status = 'PUBLISHED'
      )
      SELECT *
      FROM ranked
      ORDER BY rank ASC
      LIMIT $2
      OFFSET $3
      `,
      [competitionId, limit, offset]
    ),
    pool.query(
      `
      WITH ranked AS (
        SELECT
          ROW_NUMBER() OVER (ORDER BY e.votes_count DESC, e.created_at ASC, e.entry_id ASC)::INT AS rank,
          e.entry_id,
          e.user_id,
          e.media_url,
          e.blurhash,
          e.caption,
          e.votes_count,
          e.created_at,
          u.username,
          u.profile_image
        FROM competition_entries e
        INNER JOIN users u ON u.user_id = e.user_id
        WHERE e.competition_id = $1
          AND e.status = 'PUBLISHED'
      )
      SELECT *
      FROM ranked
      WHERE user_id = $2
      LIMIT 1
      `,
      [competitionId, userId]
    ),
    pool.query(
      `
      SELECT COUNT(*)::INT AS total
      FROM competition_entries
      WHERE competition_id = $1
        AND status = 'PUBLISHED'
      `,
      [competitionId]
    ),
  ]);

  const formatRankedRow = (row) => ({
    rank: Number(row.rank),
    entry_id: row.entry_id,
    media_url: row.media_url,
    blurhash: row.blurhash || null,
    caption: row.caption || "",
    votes_count: Number(row.votes_count || 0),
    created_at: row.created_at,
    user: {
      user_id: row.user_id,
      username: row.username,
      profile_image: row.profile_image,
    },
  });

  const total = totalRes.rows[0]?.total || 0;

  return {
    competition: compRes.rows[0],
    rankings: rankingsRes.rows.map(formatRankedRow),
    my_entry: myEntryRes.rows[0] ? formatRankedRow(myEntryRes.rows[0]) : null,
    pagination: {
      page,
      limit,
      total,
      total_pages: Math.ceil(total / limit),
      has_more: offset + rankingsRes.rows.length < total,
    },
  };
}

module.exports = {
  ServiceError,
  isCompetitionActive,
  buildMediaUrl,
  formatCompetition,
  createCompetition,
  getCompetitionById,
  updateCompetition,
  listAdminCompetitions,
  listAdminCompetitionEntries,
  moderateCompetitionEntry,
  finalizeCompetition,
  listCompetitions,
  reserveCompetitionEntry,
  completeCompetitionEntry,
  listCompetitionEntries,
  castVote,
  removeVote,
  getCompetitionRanking,
};
