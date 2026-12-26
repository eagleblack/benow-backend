const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  validateCreateCompetition,
  validateUpdateCompetition,
  validateReserveEntry,
  validateCompleteEntry,
  validateModerateEntry,
  validateFinalizeCompetition,
  encodeCursor,
  decodeCursor,
} = require("../src/validators/competitionValidators");

const {
  ServiceError,
  isCompetitionActive,
  createCompetition,
  castVote,
  removeVote,
  moderateCompetitionEntry,
  finalizeCompetition,
} = require("../src/services/competitionService");

const COMP_ID = "11111111-1111-4111-8111-111111111111";
const ENTRY_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";

function makeMockPool(handler) {
  const queries = [];
  const client = {
    query: async (sql, params = []) => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      queries.push({ sql: normalized, params });
      return handler(normalized, params);
    },
    release: () => {},
  };

  return {
    queries,
    connect: async () => client,
    query: async (sql, params = []) => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      queries.push({ sql: normalized, params });
      return handler(normalized, params);
    },
  };
}

describe("Competition Validators", () => {
  it("validates create competition with direct banner file", () => {
    const res = validateCreateCompetition(
      {
        title: "Monsoon Shots",
        category: "Photography",
        winning_amount: "5000",
        start_date: "2026-06-01T00:00:00Z",
        end_date: "2026-06-10T00:00:00Z",
        status: "live",
      },
      { hasFile: true }
    );
    assert.equal(res.valid, true);
    assert.equal(res.value.winning_amount, 5000);
    assert.equal(res.value.currency, "INR");
    assert.equal(res.value.status, "LIVE");
  });

  it("rejects create competition when end_date <= start_date or winning_amount < 0", () => {
    const res = validateCreateCompetition(
      {
        title: "Bad Dates",
        category: "Art",
        winning_amount: -10,
        start_date: "2026-06-10T00:00:00Z",
        end_date: "2026-06-01T00:00:00Z",
      },
      { hasFile: true }
    );
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes("winning_amount")));
    assert.ok(res.errors.some((e) => e.includes("end_date")));
  });

  it("requires banner file or URL on create", () => {
    const res = validateCreateCompetition(
      {
        title: "No Banner",
        category: "Art",
        winning_amount: 100,
        start_date: "2026-06-01T00:00:00Z",
        end_date: "2026-06-10T00:00:00Z",
      },
      { hasFile: false }
    );
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes("Banner image")));
  });

  it("validates partial update date range against existing record", () => {
    const res = validateUpdateCompetition(
      { end_date: "2026-05-01T00:00:00Z" },
      {
        start_date: "2026-06-01T00:00:00Z",
        end_date: "2026-06-10T00:00:00Z",
      }
    );
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes("end_date")));
  });

  it("validates reserve, complete, moderate, finalize, and cursor helpers", () => {
    assert.equal(
      validateReserveEntry({ type: "video", caption: "hi" }).valid,
      false
    );
    assert.equal(
      validateReserveEntry({ type: "image", caption: "Sunset" }).valid,
      true
    );
    assert.equal(validateCompleteEntry({ entry_id: "not-a-uuid" }).valid, false);
    assert.equal(validateCompleteEntry({ entry_id: ENTRY_ID }).valid, true);
    assert.equal(validateModerateEntry({ status: "INVALID" }).valid, false);
    assert.equal(
      validateModerateEntry({ status: "disqualified", reason: "Spam" }).valid,
      true
    );
    assert.equal(
      validateFinalizeCompetition({ winner_count: 3, prize_amounts: [500, 300] })
        .valid,
      true
    );

    const encoded = encodeCursor({
      votes_count: 10,
      created_at: "2026-06-01T00:00:00.000Z",
      entry_id: ENTRY_ID,
    });
    assert.deepEqual(decodeCursor(encoded), {
      votes_count: 10,
      created_at: "2026-06-01T00:00:00.000Z",
      entry_id: ENTRY_ID,
    });
    assert.equal(decodeCursor("%%%bad%%%"), null);
  });
});

describe("Competition Service", () => {
  it("isCompetitionActive checks both status and timestamp window", () => {
    const now = new Date("2026-06-05T12:00:00Z");
    assert.equal(
      isCompetitionActive(
        {
          status: "LIVE",
          start_date: "2026-06-01T00:00:00Z",
          end_date: "2026-06-10T00:00:00Z",
        },
        now
      ),
      true
    );
    assert.equal(
      isCompetitionActive(
        {
          status: "TRENDING",
          start_date: "2026-06-01T00:00:00Z",
          end_date: "2026-06-04T00:00:00Z",
        },
        now
      ),
      false
    );
    assert.equal(
      isCompetitionActive(
        {
          status: "UPCOMING",
          start_date: "2026-06-01T00:00:00Z",
          end_date: "2026-06-10T00:00:00Z",
        },
        now
      ),
      false
    );
  });

  it("createCompetition uploads banner directly to S3 and cleans up on DB failure", async () => {
    const s3Commands = [];
    const mockS3 = {
      send: async (cmd) => {
        s3Commands.push(cmd.constructor.name);
        return {};
      },
    };
    const failingPool = makeMockPool(() => {
      throw new Error("DB insert failed");
    });

    await assert.rejects(
      () =>
        createCompetition(
          {
            title: "Banner Test",
            category: "Photo",
            description: null,
            winning_amount: 1000,
            currency: "INR",
            start_date: "2026-06-01T00:00:00Z",
            end_date: "2026-06-10T00:00:00Z",
            status: "UPCOMING",
            background_image_url: null,
          },
          7,
          {
            originalname: "banner.png",
            mimetype: "image/png",
            buffer: Buffer.from("fake-image"),
          },
          { pool: failingPool, s3: mockS3 }
        ),
      /DB insert failed/
    );

    assert.deepEqual(s3Commands, ["PutObjectCommand", "DeleteObjectCommand"]);
  });

  it("castVote increments both counters on new vote and is idempotent on duplicate", async () => {
    const activeStart = new Date(Date.now() - 3600_000).toISOString();
    const activeEnd = new Date(Date.now() + 3600_000).toISOString();

    let voteInserted = true;
    const pool = makeMockPool((sql) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes("FROM competitions")) {
        return {
          rowCount: 1,
          rows: [
            {
              competition_id: COMP_ID,
              status: "LIVE",
              start_date: activeStart,
              end_date: activeEnd,
            },
          ],
        };
      }
      if (sql.includes("FROM competition_entries")) {
        return {
          rowCount: 1,
          rows: [{ entry_id: ENTRY_ID, status: "PUBLISHED", votes_count: 5 }],
        };
      }
      if (sql.startsWith("INSERT INTO competition_votes")) {
        return voteInserted
          ? { rowCount: 1, rows: [{ vote_id: 1 }] }
          : { rowCount: 0, rows: [] };
      }
      if (sql.startsWith("UPDATE competition_entries")) {
        return { rowCount: 1, rows: [{ votes_count: 6 }] };
      }
      if (sql.startsWith("UPDATE competitions")) {
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const first = await castVote(COMP_ID, ENTRY_ID, USER_ID, { pool });
    assert.deepEqual(first, { entry_id: ENTRY_ID, is_voted: true, votes_count: 6 });

    voteInserted = false;
    const beforeCount = pool.queries.filter((q) =>
      q.sql.startsWith("UPDATE competitions")
    ).length;
    const dup = await castVote(COMP_ID, ENTRY_ID, USER_ID, { pool });
    assert.deepEqual(dup, { entry_id: ENTRY_ID, is_voted: true, votes_count: 5 });
    const afterCount = pool.queries.filter((q) =>
      q.sql.startsWith("UPDATE competitions")
    ).length;
    assert.equal(afterCount, beforeCount);
  });

  it("removeVote clamps and decrements only when a vote row is deleted", async () => {
    const activeStart = new Date(Date.now() - 3600_000).toISOString();
    const activeEnd = new Date(Date.now() + 3600_000).toISOString();

    const pool = makeMockPool((sql) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes("FROM competitions")) {
        return {
          rowCount: 1,
          rows: [
            {
              competition_id: COMP_ID,
              status: "TRENDING",
              start_date: activeStart,
              end_date: activeEnd,
            },
          ],
        };
      }
      if (sql.includes("FROM competition_entries")) {
        return {
          rowCount: 1,
          rows: [{ entry_id: ENTRY_ID, status: "PUBLISHED", votes_count: 3 }],
        };
      }
      if (sql.startsWith("DELETE FROM competition_votes")) {
        return { rowCount: 1, rows: [{ vote_id: 1 }] };
      }
      if (sql.startsWith("UPDATE competition_entries")) {
        return { rowCount: 1, rows: [{ votes_count: 2 }] };
      }
      if (sql.startsWith("UPDATE competitions")) {
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const res = await removeVote(COMP_ID, ENTRY_ID, USER_ID, { pool });
    assert.deepEqual(res, { entry_id: ENTRY_ID, is_voted: false, votes_count: 2 });
    assert.ok(
      pool.queries.some((q) => q.sql.includes("GREATEST(votes_count - 1, 0)"))
    );
  });

  it("moderateCompetitionEntry decrements participants_count and votes_count when disqualifying a published entry", async () => {
    const pool = makeMockPool((sql, params) => {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes("FROM competitions")) {
        return {
          rowCount: 1,
          rows: [
            {
              competition_id: COMP_ID,
              finalized_at: null,
              participants_count: 10,
              votes_count: 42,
            },
          ],
        };
      }
      if (sql.includes("FROM competition_entries")) {
        return {
          rowCount: 1,
          rows: [
            {
              entry_id: ENTRY_ID,
              competition_id: COMP_ID,
              user_id: USER_ID,
              status: "PUBLISHED",
              votes_count: 12,
            },
          ],
        };
      }
      if (sql.startsWith("UPDATE competition_entries")) {
        return {
          rowCount: 1,
          rows: [
            {
              entry_id: ENTRY_ID,
              competition_id: COMP_ID,
              user_id: USER_ID,
              status: params[0],
              moderation_reason: params[1],
              votes_count: 12,
              updated_at: "2026-06-05T00:00:00Z",
            },
          ],
        };
      }
      if (sql.startsWith("UPDATE competitions")) {
        assert.equal(params[0], 12);
        return {
          rowCount: 1,
          rows: [
            {
              competition_id: COMP_ID,
              participants_count: 9,
              votes_count: 30,
            },
          ],
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const res = await moderateCompetitionEntry(
      COMP_ID,
      ENTRY_ID,
      { status: "DISQUALIFIED", reason: "Off-topic photo" },
      { pool }
    );
    assert.deepEqual(res.competition_counts, {
      participants_count: 9,
      votes_count: 30,
    });
    assert.equal(res.entry.status, "DISQUALIFIED");
    assert.equal(res.entry.previous_status, "PUBLISHED");
  });

  it("finalizeCompetition rejects already finalized competitions", async () => {
    const pool = makeMockPool((sql) => {
      if (sql === "BEGIN" || sql === "ROLLBACK") {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes("FROM competitions")) {
        return {
          rowCount: 1,
          rows: [
            {
              competition_id: COMP_ID,
              status: "ENDED",
              finalized_at: "2026-06-11T00:00:00Z",
            },
          ],
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    await assert.rejects(
      () => finalizeCompetition(COMP_ID, { winner_count: 3 }, { pool }),
      (err) =>
        err instanceof ServiceError &&
        err.statusCode === 409 &&
        err.code === "COMPETITION_ALREADY_FINALIZED"
    );
  });
});
