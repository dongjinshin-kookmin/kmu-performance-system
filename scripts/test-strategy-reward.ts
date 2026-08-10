import assert from "node:assert/strict";
import { buildRewardPreview } from "../src/lib/admin/performance";

const policy = {
  rankingDirection: "DESC",
  quotaRounding: "ROUND_HALF_UP",
  tiePolicy: "BLOCK_AT_BOUNDARY",
  minimumPopulation: 10,
};
const bands = [
  { code: "TOP" as const, multiplierBps: 30000, lowerPercentile: 0, upperPercentile: 10 },
  { code: "MIDDLE" as const, multiplierBps: 10000, lowerPercentile: 10, upperPercentile: 90 },
  { code: "BOTTOM" as const, multiplierBps: 0, lowerPercentile: 90, upperPercentile: 100 },
];
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({
  orgId: i + 1,
  orgName: `부서 ${i + 1}`,
  score: 100 - i,
  status: "LOCKED",
}));

const n10 = buildRewardPreview(rows(10), policy, bands);
assert.equal(n10.blocked, false);
assert.deepEqual(
  ["TOP", "MIDDLE", "BOTTOM"].map((band) => n10.rows.filter((r) => r.band === band).length),
  [1, 8, 1],
);
assert.equal(n10.rows[0].multiplierPct, 300);
assert.equal(n10.rows[9].multiplierPct, 0);

const n25 = buildRewardPreview(rows(25), policy, bands);
assert.equal(n25.boundaryCount, 3);
assert.deepEqual(
  ["TOP", "MIDDLE", "BOTTOM"].map((band) => n25.rows.filter((r) => r.band === band).length),
  [3, 19, 3],
);

const tied = rows(10);
tied[1].score = tied[0].score;
const tiePreview = buildRewardPreview(tied, policy, bands);
assert.equal(tiePreview.blocked, true);
assert.ok(tiePreview.blockingReasons.some((reason) => reason.includes("상위 경계")));

const customBands = [
  { code: "TOP" as const, multiplierBps: 25000, lowerPercentile: 0, upperPercentile: 20 },
  { code: "MIDDLE" as const, multiplierBps: 10000, lowerPercentile: 20, upperPercentile: 95 },
  { code: "BOTTOM" as const, multiplierBps: 0, lowerPercentile: 95, upperPercentile: 100 },
];
const customPreview = buildRewardPreview(rows(20), policy, customBands);
assert.deepEqual(
  ["TOP", "MIDDLE", "BOTTOM"].map((band) => customPreview.rows.filter((r) => r.band === band).length),
  [4, 15, 1],
);
assert.equal(customPreview.rows[0].multiplierPct, 250);

const emptyCohort = buildRewardPreview(rows(10), policy, bands, []);
assert.equal(emptyCohort.blocked, true);
assert.ok(emptyCohort.blockingReasons.some((reason) => reason.includes("대상 부서 명부")));

const missingCohort = buildRewardPreview(rows(9), policy, bands, Array.from({ length: 10 }, (_, i) => i + 1));
assert.equal(missingCohort.blocked, true);
assert.ok(missingCohort.blockingReasons.some((reason) => reason.includes("누락된 부서가 1개")));

const unlockedRows = rows(10);
unlockedRows[4].status = "CONFIRMED";
const unlockedPreview = buildRewardPreview(unlockedRows, policy, bands);
assert.equal(unlockedPreview.blocked, true);
assert.equal(unlockedPreview.isShadow, true);
assert.ok(unlockedPreview.blockingReasons.some((reason) => reason.includes("최종 잠금되지 않은")));

const precisionTieRows = rows(10).map((row) => ({ ...row, scorePrecision: 6 }));
precisionTieRows[0].score = 100;
precisionTieRows[1].score = 99.9999996;
const precisionTie = buildRewardPreview(precisionTieRows, policy, bands);
assert.ok(precisionTie.blockingReasons.some((reason) => reason.includes("상위 경계")));

const base = 1_200_000;
assert.equal(Math.round(base * (bands[0].multiplierBps / 10000)), 3_600_000);
assert.equal(Math.round(base * (bands[1].multiplierBps / 10000)), 1_200_000);
assert.equal(Math.round(base * (bands[2].multiplierBps / 10000)), 0);

console.log("[strategy-reward] 10/80/10 경계·동점·300/100/0 검증 통과");
