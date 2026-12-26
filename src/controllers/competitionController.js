// src/controllers/competitionController.js
const competitionService = require("../services/competitionService");
const {
  COMPETITION_STATUSES,
  isValidUuid,
  validateReserveEntry,
  validateCompleteEntry,
  parsePagination,
} = require("../validators/competitionValidators");

function handleError(res, err, fallbackMessage) {
  if (err instanceof competitionService.ServiceError) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code,
      message: err.message,
    });
  }

  console.error(`[Competitions] ${fallbackMessage}:`, err);
  return res.status(500).json({
    success: false,
    message: fallbackMessage,
  });
}

/**
 * GET /competitions
 */
async function listCompetitions(req, res) {
  try {
    const userId = req.user.userId;
    const { status, category } = req.query;

    if (status && !COMPETITION_STATUSES.includes(String(status).toUpperCase())) {
      return res.status(400).json({
        success: false,
        code: "INVALID_STATUS",
        message: `status must be one of: ${COMPETITION_STATUSES.join(", ")}`,
      });
    }

    const pagination = parsePagination(req.query);
    const result = await competitionService.listCompetitions(userId, {
      status: status ? String(status).toUpperCase() : null,
      category: category ? String(category) : null,
      ...pagination,
    });

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleError(res, err, "Failed to fetch competitions");
  }
}

/**
 * POST /competitions/:competitionId/entries/reserve
 */
async function reserveEntry(req, res) {
  try {
    const userId = req.user.userId;
    const { competitionId } = req.params;

    if (!isValidUuid(competitionId)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ID",
        message: "competitionId must be a valid UUID",
      });
    }

    const validation = validateReserveEntry(req.body || {});
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        code: "VALIDATION_ERROR",
        message: validation.errors.join("; "),
        errors: validation.errors,
      });
    }

    const result = await competitionService.reserveCompetitionEntry(
      competitionId,
      userId,
      validation.value
    );

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleError(res, err, "Failed to reserve competition entry");
  }
}

/**
 * POST /competitions/:competitionId/entries/complete
 */
async function completeEntry(req, res) {
  try {
    const userId = req.user.userId;
    const { competitionId } = req.params;

    if (!isValidUuid(competitionId)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ID",
        message: "competitionId must be a valid UUID",
      });
    }

    const validation = validateCompleteEntry(req.body || {});
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        code: "VALIDATION_ERROR",
        message: validation.errors.join("; "),
        errors: validation.errors,
      });
    }

    const entry = await competitionService.completeCompetitionEntry(
      competitionId,
      userId,
      validation.value
    );

    return res.status(200).json({
      success: true,
      entry,
    });
  } catch (err) {
    return handleError(res, err, "Failed to complete competition entry");
  }
}

/**
 * GET /competitions/:competitionId/entries
 */
async function listEntries(req, res) {
  try {
    const userId = req.user.userId;
    const { competitionId } = req.params;

    if (!isValidUuid(competitionId)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ID",
        message: "competitionId must be a valid UUID",
      });
    }

    const { limit } = parsePagination(req.query);
    const cursor = req.query.cursor || null;

    const result = await competitionService.listCompetitionEntries(
      competitionId,
      userId,
      { limit, cursor }
    );

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleError(res, err, "Failed to fetch competition entries");
  }
}

/**
 * POST /competitions/:competitionId/entries/:entryId/vote
 */
async function voteEntry(req, res) {
  try {
    const userId = req.user.userId;
    const { competitionId, entryId } = req.params;

    if (!isValidUuid(competitionId) || !isValidUuid(entryId)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ID",
        message: "competitionId and entryId must be valid UUIDs",
      });
    }

    const result = await competitionService.castVote(
      competitionId,
      entryId,
      userId
    );

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleError(res, err, "Failed to cast vote");
  }
}

/**
 * DELETE /competitions/:competitionId/entries/:entryId/vote
 */
async function unvoteEntry(req, res) {
  try {
    const userId = req.user.userId;
    const { competitionId, entryId } = req.params;

    if (!isValidUuid(competitionId) || !isValidUuid(entryId)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ID",
        message: "competitionId and entryId must be valid UUIDs",
      });
    }

    const result = await competitionService.removeVote(
      competitionId,
      entryId,
      userId
    );

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleError(res, err, "Failed to remove vote");
  }
}

/**
 * GET /competitions/:competitionId/ranking
 */
async function getRanking(req, res) {
  try {
    const userId = req.user.userId;
    const { competitionId } = req.params;

    if (!isValidUuid(competitionId)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ID",
        message: "competitionId must be a valid UUID",
      });
    }

    const pagination = parsePagination(req.query);
    const result = await competitionService.getCompetitionRanking(
      competitionId,
      userId,
      pagination
    );

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleError(res, err, "Failed to fetch competition ranking");
  }
}

module.exports = {
  listCompetitions,
  reserveEntry,
  completeEntry,
  listEntries,
  voteEntry,
  unvoteEntry,
  getRanking,
};
