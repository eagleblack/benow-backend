// src/admin/controllers/adminCompetitionController.js
const competitionService = require("../../services/competitionService");
const {
  COMPETITION_STATUSES,
  ENTRY_STATUSES,
  isValidUuid,
  validateCreateCompetition,
  validateUpdateCompetition,
  validateModerateEntry,
  validateFinalizeCompetition,
  parsePagination,
} = require("../../validators/competitionValidators");

function handleError(res, err, fallbackMessage) {
  if (err instanceof competitionService.ServiceError) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code,
      message: err.message,
    });
  }

  console.error(`[AdminCompetitions] ${fallbackMessage}:`, err);
  return res.status(500).json({
    success: false,
    message: fallbackMessage,
  });
}

/**
 * POST /api/admin/competitions
 * Accepts multipart/form-data with banner file under 'background_image' (or 'banner'/'image'/'file')
 * Uploads banner directly to S3 and saves competition record to PostgreSQL.
 */
async function createCompetition(req, res) {
  try {
    const hasFile = Boolean(req.file && req.file.buffer);
    const validation = validateCreateCompetition(req.body || {}, { hasFile });

    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        code: "VALIDATION_ERROR",
        message: validation.errors.join("; "),
        errors: validation.errors,
      });
    }

    const adminId = req.admin?.id || null;
    const competition = await competitionService.createCompetition(
      validation.value,
      adminId,
      req.file || null
    );

    return res.status(201).json({
      success: true,
      competition,
    });
  } catch (err) {
    return handleError(res, err, "Failed to create competition");
  }
}

/**
 * PATCH /api/admin/competitions/:competitionId
 * Accepts JSON or multipart/form-data (optional new banner file).
 */
async function updateCompetition(req, res) {
  try {
    const { competitionId } = req.params;
    if (!isValidUuid(competitionId)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ID",
        message: "competitionId must be a valid UUID",
      });
    }

    const existing = await competitionService.getCompetitionById(competitionId);
    if (!existing) {
      return res.status(404).json({
        success: false,
        code: "COMPETITION_NOT_FOUND",
        message: "Competition not found",
      });
    }

    const hasFile = Boolean(req.file && req.file.buffer);
    const validation = validateUpdateCompetition(req.body || {}, existing, {
      hasFile,
    });

    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        code: "VALIDATION_ERROR",
        message: validation.errors.join("; "),
        errors: validation.errors,
      });
    }

    const competition = await competitionService.updateCompetition(
      competitionId,
      validation.value,
      req.file || null
    );

    return res.status(200).json({
      success: true,
      competition,
    });
  } catch (err) {
    return handleError(res, err, "Failed to update competition");
  }
}

/**
 * GET /api/admin/competitions
 */
async function listCompetitions(req, res) {
  try {
    const { status, category } = req.query;

    if (status && !COMPETITION_STATUSES.includes(String(status).toUpperCase())) {
      return res.status(400).json({
        success: false,
        code: "INVALID_STATUS",
        message: `status must be one of: ${COMPETITION_STATUSES.join(", ")}`,
      });
    }

    const pagination = parsePagination(req.query);
    const result = await competitionService.listAdminCompetitions({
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
 * GET /api/admin/competitions/:competitionId/entries
 */
async function listCompetitionEntries(req, res) {
  try {
    const { competitionId } = req.params;
    if (!isValidUuid(competitionId)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ID",
        message: "competitionId must be a valid UUID",
      });
    }

    const { status } = req.query;
    if (status && !ENTRY_STATUSES.includes(String(status).toUpperCase())) {
      return res.status(400).json({
        success: false,
        code: "INVALID_STATUS",
        message: `status must be one of: ${ENTRY_STATUSES.join(", ")}`,
      });
    }

    const pagination = parsePagination(req.query);
    const result = await competitionService.listAdminCompetitionEntries(
      competitionId,
      {
        status: status ? String(status).toUpperCase() : null,
        ...pagination,
      }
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
 * PATCH /api/admin/competitions/:competitionId/entries/:entryId
 */
async function moderateEntry(req, res) {
  try {
    const { competitionId, entryId } = req.params;
    if (!isValidUuid(competitionId) || !isValidUuid(entryId)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ID",
        message: "competitionId and entryId must be valid UUIDs",
      });
    }

    const validation = validateModerateEntry(req.body || {});
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        code: "VALIDATION_ERROR",
        message: validation.errors.join("; "),
        errors: validation.errors,
      });
    }

    const result = await competitionService.moderateCompetitionEntry(
      competitionId,
      entryId,
      validation.value
    );

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleError(res, err, "Failed to moderate competition entry");
  }
}

/**
 * POST /api/admin/competitions/:competitionId/finalize
 */
async function finalizeCompetition(req, res) {
  try {
    const { competitionId } = req.params;
    if (!isValidUuid(competitionId)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ID",
        message: "competitionId must be a valid UUID",
      });
    }

    const validation = validateFinalizeCompetition(req.body || {});
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        code: "VALIDATION_ERROR",
        message: validation.errors.join("; "),
        errors: validation.errors,
      });
    }

    const result = await competitionService.finalizeCompetition(
      competitionId,
      validation.value
    );

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleError(res, err, "Failed to finalize competition");
  }
}

module.exports = {
  createCompetition,
  updateCompetition,
  listCompetitions,
  listCompetitionEntries,
  moderateEntry,
  finalizeCompetition,
};
