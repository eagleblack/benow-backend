// src/validators/competitionValidators.js

const COMPETITION_STATUSES = [
  "UPCOMING",
  "LIVE",
  "TRENDING",
  "ENDED",
  "CANCELLED",
];

const ENTRY_STATUSES = ["RESERVED", "PUBLISHED", "DISQUALIFIED", "DELETED"];
const MODERATABLE_ENTRY_STATUSES = ["PUBLISHED", "DISQUALIFIED", "DELETED"];
const PAYOUT_STATUSES = ["PENDING", "CREDITED", "FAILED"];

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_CAPTION_LENGTH = 500;
const MAX_TITLE_LENGTH = 150;
const MAX_CATEGORY_LENGTH = 60;
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_REASON_LENGTH = 500;

function isValidUuid(value) {
  return typeof value === "string" && UUID_REGEX.test(value.trim());
}

function parseDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseNumber(value) {
  if (value === undefined || value === null || value === "") return NaN;
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
}

function isValidHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function validateCreateCompetition(body = {}, { hasFile = false } = {}) {
  const errors = [];

  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (!title) {
    errors.push("title is required");
  } else if (title.length > MAX_TITLE_LENGTH) {
    errors.push(`title must be at most ${MAX_TITLE_LENGTH} characters`);
  }

  const category =
    typeof body.category === "string" ? body.category.trim() : "";
  if (!category) {
    errors.push("category is required");
  } else if (category.length > MAX_CATEGORY_LENGTH) {
    errors.push(`category must be at most ${MAX_CATEGORY_LENGTH} characters`);
  }

  const description =
    body.description !== undefined && body.description !== null
      ? String(body.description).trim()
      : null;
  if (description && description.length > MAX_DESCRIPTION_LENGTH) {
    errors.push(
      `description must be at most ${MAX_DESCRIPTION_LENGTH} characters`
    );
  }

  const winningAmount = parseNumber(body.winning_amount);
  if (Number.isNaN(winningAmount) || winningAmount < 0) {
    errors.push("winning_amount must be a number greater than or equal to 0");
  }

  const currency = body.currency
    ? String(body.currency).trim().toUpperCase()
    : "INR";
  if (currency.length > 10) {
    errors.push("currency must be at most 10 characters");
  }

  const startDate = parseDate(body.start_date);
  const endDate = parseDate(body.end_date);
  if (!startDate) {
    errors.push("start_date must be a valid ISO timestamp");
  }
  if (!endDate) {
    errors.push("end_date must be a valid ISO timestamp");
  }
  if (startDate && endDate && endDate <= startDate) {
    errors.push("end_date must be after start_date");
  }

  const status = body.status
    ? String(body.status).trim().toUpperCase()
    : "UPCOMING";
  if (!COMPETITION_STATUSES.includes(status)) {
    errors.push(`status must be one of: ${COMPETITION_STATUSES.join(", ")}`);
  }

  const backgroundImageUrl =
    typeof body.background_image_url === "string" &&
    body.background_image_url.trim()
      ? body.background_image_url.trim()
      : null;

  if (!hasFile) {
    if (!backgroundImageUrl) {
      errors.push(
        "Banner image file (multipart field 'background_image') is required"
      );
    } else if (!isValidHttpUrl(backgroundImageUrl)) {
      errors.push("background_image_url must be a valid http/https URL");
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      title,
      category,
      description: description || null,
      winning_amount: winningAmount,
      currency,
      start_date: startDate.toISOString(),
      end_date: endDate.toISOString(),
      status,
      background_image_url: backgroundImageUrl,
    },
  };
}

function validateUpdateCompetition(
  body = {},
  existing = {},
  { hasFile = false } = {}
) {
  const errors = [];
  const updates = {};

  if (body.title !== undefined) {
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) {
      errors.push("title cannot be empty");
    } else if (title.length > MAX_TITLE_LENGTH) {
      errors.push(`title must be at most ${MAX_TITLE_LENGTH} characters`);
    } else {
      updates.title = title;
    }
  }

  if (body.category !== undefined) {
    const category =
      typeof body.category === "string" ? body.category.trim() : "";
    if (!category) {
      errors.push("category cannot be empty");
    } else if (category.length > MAX_CATEGORY_LENGTH) {
      errors.push(`category must be at most ${MAX_CATEGORY_LENGTH} characters`);
    } else {
      updates.category = category;
    }
  }

  if (body.description !== undefined) {
    const description =
      body.description === null ? null : String(body.description).trim();
    if (description && description.length > MAX_DESCRIPTION_LENGTH) {
      errors.push(
        `description must be at most ${MAX_DESCRIPTION_LENGTH} characters`
      );
    } else {
      updates.description = description || null;
    }
  }

  if (body.winning_amount !== undefined) {
    const winningAmount = parseNumber(body.winning_amount);
    if (Number.isNaN(winningAmount) || winningAmount < 0) {
      errors.push("winning_amount must be a number greater than or equal to 0");
    } else {
      updates.winning_amount = winningAmount;
    }
  }

  if (body.currency !== undefined) {
    const currency = String(body.currency).trim().toUpperCase();
    if (!currency || currency.length > 10) {
      errors.push("currency must be between 1 and 10 characters");
    } else {
      updates.currency = currency;
    }
  }

  if (body.status !== undefined) {
    const status = String(body.status).trim().toUpperCase();
    if (!COMPETITION_STATUSES.includes(status)) {
      errors.push(`status must be one of: ${COMPETITION_STATUSES.join(", ")}`);
    } else {
      updates.status = status;
    }
  }

  let effectiveStart = parseDate(existing.start_date);
  let effectiveEnd = parseDate(existing.end_date);

  if (body.start_date !== undefined) {
    const parsed = parseDate(body.start_date);
    if (!parsed) {
      errors.push("start_date must be a valid ISO timestamp");
    } else {
      effectiveStart = parsed;
      updates.start_date = parsed.toISOString();
    }
  }

  if (body.end_date !== undefined) {
    const parsed = parseDate(body.end_date);
    if (!parsed) {
      errors.push("end_date must be a valid ISO timestamp");
    } else {
      effectiveEnd = parsed;
      updates.end_date = parsed.toISOString();
    }
  }

  if (effectiveStart && effectiveEnd && effectiveEnd <= effectiveStart) {
    errors.push("end_date must be after start_date");
  }

  if (!hasFile && body.background_image_url !== undefined) {
    const url =
      typeof body.background_image_url === "string"
        ? body.background_image_url.trim()
        : "";
    if (!isValidHttpUrl(url)) {
      errors.push("background_image_url must be a valid http/https URL");
    } else {
      updates.background_image_url = url;
    }
  }

  if (!hasFile && Object.keys(updates).length === 0 && errors.length === 0) {
    errors.push("At least one field or banner image must be provided to update");
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return { valid: true, value: updates };
}

function validateReserveEntry(body = {}) {
  const errors = [];

  const type =
    body.type !== undefined ? String(body.type).trim().toLowerCase() : "image";
  if (type !== "image") {
    errors.push("type must be 'image'");
  }

  const caption =
    body.caption !== undefined && body.caption !== null
      ? String(body.caption).trim()
      : "";
  if (caption.length > MAX_CAPTION_LENGTH) {
    errors.push(`caption must be at most ${MAX_CAPTION_LENGTH} characters`);
  }

  const blurhash =
    typeof body.blurhash === "string" && body.blurhash.trim()
      ? body.blurhash.trim()
      : null;

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      type,
      caption,
      blurhash,
    },
  };
}

function validateCompleteEntry(body = {}) {
  const errors = [];
  const entryId =
    typeof body.entry_id === "string" ? body.entry_id.trim() : "";

  if (!entryId || !isValidUuid(entryId)) {
    errors.push("entry_id must be a valid UUID");
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return { valid: true, value: { entry_id: entryId } };
}

function validateModerateEntry(body = {}) {
  const errors = [];
  const status =
    typeof body.status === "string" ? body.status.trim().toUpperCase() : "";

  if (!MODERATABLE_ENTRY_STATUSES.includes(status)) {
    errors.push(
      `status must be one of: ${MODERATABLE_ENTRY_STATUSES.join(", ")}`
    );
  }

  const rawReason = body.reason ?? body.moderation_reason;
  const reason =
    rawReason !== undefined && rawReason !== null
      ? String(rawReason).trim()
      : null;

  if (reason && reason.length > MAX_REASON_LENGTH) {
    errors.push(`reason must be at most ${MAX_REASON_LENGTH} characters`);
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      status,
      reason: reason || null,
    },
  };
}

function validateFinalizeCompetition(body = {}) {
  const errors = [];

  const rawCount = body.winner_count ?? body.limit ?? 3;
  const winnerCount = parseInt(rawCount, 10);
  if (
    Number.isNaN(winnerCount) ||
    !Number.isInteger(winnerCount) ||
    winnerCount < 1 ||
    winnerCount > 100
  ) {
    errors.push("winner_count must be an integer between 1 and 100");
  }

  let prizeAmounts = null;
  if (body.prize_amounts !== undefined) {
    if (!Array.isArray(body.prize_amounts)) {
      errors.push("prize_amounts must be an array of non-negative numbers");
    } else {
      prizeAmounts = body.prize_amounts.map((val) => parseNumber(val));
      if (prizeAmounts.some((num) => Number.isNaN(num) || num < 0)) {
        errors.push("All values in prize_amounts must be numbers >= 0");
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      winner_count: winnerCount,
      prize_amounts: prizeAmounts,
    },
  };
}

function parsePagination(query = {}, { defaultLimit = 20, maxLimit = 50 } = {}) {
  const limit = Math.min(
    Math.max(parseInt(query.limit, 10) || defaultLimit, 1),
    maxLimit
  );
  const page = Math.max(parseInt(query.page, 10) || 1, 1);
  const offset = (page - 1) * limit;
  return { limit, page, offset };
}

function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload)).toString("base64url");
}

function decodeCursor(cursor) {
  if (!cursor || typeof cursor !== "string") return null;
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    return decoded && typeof decoded === "object" ? decoded : null;
  } catch {
    return null;
  }
}

module.exports = {
  COMPETITION_STATUSES,
  ENTRY_STATUSES,
  MODERATABLE_ENTRY_STATUSES,
  PAYOUT_STATUSES,
  isValidUuid,
  validateCreateCompetition,
  validateUpdateCompetition,
  validateReserveEntry,
  validateCompleteEntry,
  validateModerateEntry,
  validateFinalizeCompetition,
  parsePagination,
  encodeCursor,
  decodeCursor,
};
