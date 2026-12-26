// src/routes/competitionRoutes.js
const express = require("express");
const router = express.Router();

const authorization = require("../middlewares/auth");
const competitionController = require("../controllers/competitionController");

// All app competition endpoints require user JWT auth
router.use(authorization);

// List active/upcoming/recent competitions with is_joined flag
router.get("/", competitionController.listCompetitions);

// Join competition (signed-URL upload flow matching /posts/reserve -> PUT -> /posts/complete)
router.post(
  "/:competitionId/entries/reserve",
  competitionController.reserveEntry
);
router.post(
  "/:competitionId/entries/complete",
  competitionController.completeEntry
);

// Voting feed (paginated PUBLISHED entries)
router.get("/:competitionId/entries", competitionController.listEntries);

// Vote / unvote (heart toggle, idempotent)
router.post(
  "/:competitionId/entries/:entryId/vote",
  competitionController.voteEntry
);
router.delete(
  "/:competitionId/entries/:entryId/vote",
  competitionController.unvoteEntry
);

// Rankings + current user's own entry rank
router.get("/:competitionId/ranking", competitionController.getRanking);

module.exports = router;
