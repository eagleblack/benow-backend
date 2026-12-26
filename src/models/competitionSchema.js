// src/models/competitionSchema.js
const fs = require("fs");
const path = require("path");
const pool = require("../config/db");

const MIGRATION_PATH = path.join(
  __dirname,
  "..",
  "migrations",
  "create_competitions.sql"
);

const CREATE_COMPETITION_TABLES_SQL = fs.readFileSync(MIGRATION_PATH, "utf8");

async function initCompetitionTables(dbPool = pool) {
  try {
    await dbPool.query(CREATE_COMPETITION_TABLES_SQL);
    console.log("✅ Competition tables initialized successfully");
  } catch (err) {
    console.error("❌ Failed to initialize competition tables:", err);
    throw err;
  }
}

module.exports = {
  CREATE_COMPETITION_TABLES_SQL,
  initCompetitionTables,
};
