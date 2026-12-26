// src/admin/routes/competitionRoutes.js
const express = require("express");
const router = express.Router();

const uploadCompetitionBanner = require("../middlewares/uploadCompetitionBanner");
const adminCompetitionController = require("../controllers/adminCompetitionController");

// Create competition (direct multipart banner upload -> S3 -> DB)
router.post(
  "/",
  uploadCompetitionBanner,
  adminCompetitionController.createCompetition
);

// Update competition details, status, or replace banner image directly
router.patch(
  "/:competitionId",
  uploadCompetitionBanner,
  adminCompetitionController.updateCompetition
);

// List all competitions
router.get("/", adminCompetitionController.listCompetitions);

// List entries for a competition (moderation)
router.get(
  "/:competitionId/entries",
  adminCompetitionController.listCompetitionEntries
);

// Disqualify / remove / reinstate an entry (updates cached counts transactionally)
router.patch(
  "/:competitionId/entries/:entryId",
  adminCompetitionController.moderateEntry
);

// Lock voting and snapshot top entries into competition_winners
router.post(
  "/:competitionId/finalize",
  adminCompetitionController.finalizeCompetition
);

module.exports = router;
