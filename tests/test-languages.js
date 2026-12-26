const { tryParseJson } = require("../src/matchmaking/matchmakingRepository");
const { normalizeLanguages, getCommonLanguages } = require("../src/matchmaking/matchmakingService");

console.log("=== Testing tryParseJson ===");
console.log("Valid JSON:", tryParseJson('["en","hi"]', []));
console.log("Corrupted JSON:", tryParseJson('{corrupted', []));
console.log("Undefined:", tryParseJson(undefined, ["ALL"]));

console.log("\n=== Testing normalizeLanguages ===");
console.log("ALL:", normalizeLanguages("ALL"));
console.log("Null/Empty:", normalizeLanguages(null));
console.log("String with spaces:", normalizeLanguages("  Hindi  "));
console.log("Array with uppercase:", normalizeLanguages(["ENGLISH", " Punjabi "]));

console.log("\n=== Testing getCommonLanguages ===");

// 1. Both want ALL
const res1 = getCommonLanguages(
  { spokenLanguages: ["english", "hindi"], preferredLanguages: ["ALL"] },
  { spokenLanguages: ["hindi", "spanish"], preferredLanguages: ["ALL"] }
);
console.log("1. Both ALL (common: hindi):", res1);

// 2. Both want Hindi
const res2 = getCommonLanguages(
  { spokenLanguages: ["hindi"], preferredLanguages: ["hindi"] },
  { spokenLanguages: ["hindi", "english"], preferredLanguages: ["hindi"] }
);
console.log("2. Both want Hindi:", res2);

// 3. User A wants Hindi, User B wants Punjabi (mismatch)
const res3 = getCommonLanguages(
  { spokenLanguages: ["hindi"], preferredLanguages: ["hindi"] },
  { spokenLanguages: ["punjabi"], preferredLanguages: ["punjabi"] }
);
console.log("3. Mismatch (Hindi vs Punjabi):", res3);

// 4. Priya relaxed to ALL (speaks Hindi, English), Neha wants Punjabi (speaks Punjabi) -> MUST BE EMPTY!
const res4 = getCommonLanguages(
  { spokenLanguages: ["hindi", "english"], preferredLanguages: ["ALL"] }, // Priya (relaxed)
  { spokenLanguages: ["punjabi"], preferredLanguages: ["punjabi"] }        // Neha (strict Punjabi)
);
console.log("4. Priya (ALL, speaks hi,en) vs Neha (wants punjabi) -> Expected []:", res4);

// 5. Priya relaxed to ALL (speaks Hindi, Punjabi), Neha wants Punjabi (speaks Punjabi) -> MATCH!
const res5 = getCommonLanguages(
  { spokenLanguages: ["hindi", "punjabi"], preferredLanguages: ["ALL"] }, // Priya (relaxed, knows punjabi)
  { spokenLanguages: ["punjabi"], preferredLanguages: ["punjabi"] }        // Neha (wants punjabi)
);
console.log("5. Priya (ALL, speaks hi,pa) vs Neha (wants punjabi) -> Expected ['punjabi']:", res5);

// 6. User skipped languages (empty spoken)
const res6 = getCommonLanguages(
  { spokenLanguages: [], preferredLanguages: ["ALL"] },
  { spokenLanguages: ["hindi"], preferredLanguages: ["hindi"] }
);
console.log("6. Skipped languages user (fallback to ALL):", res6);

process.exit(0);
