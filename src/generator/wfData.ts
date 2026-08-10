/**
 * 워크플로 전이표(상태기계 정의) 시드 — A1.
 * seed.ts 에서 generateCore(역할 삽입) 이후 호출한다(wf_transition.actor_role_code → role FK).
 * 3개 wf_key: FACULTY_EVAL·STAFF_EVAL·FACULTY_TERM_ATTEST (모두 v1).
 * guard_key 가 둘 이상이면 콤마로 결합(엔진이 split 하여 순차 실행). guard 목록은 workflow.ts:GUARDS 와 정합.
 */
import type BetterSqlite3 from "better-sqlite3";

// [from, to, action, actorRoleCode, toStepNo, guardKey|null, requiresComment, requiresReasonCode, isReturn]
type Row = [string, string, string, string, number, string | null, 0 | 1, 0 | 1, 0 | 1];

// ─────────────────────────── FACULTY_EVAL v1 ───────────────────────────
const FACULTY_EVAL: Row[] = [
  ["GOAL_SET",     "COLLECTING",   "START_COLLECT",  "FACULTY",        2, null,                      0, 0, 0],
  ["COLLECTING",   "SELF_CONFIRM", "REQUEST_CONFIRM","FACULTY",        3, "guard_evidence_complete", 0, 0, 0],
  ["SELF_CONFIRM", "CHAIR_REVIEW", "SUBMIT",         "FACULTY",        4, null,                      0, 0, 0],
  ["CHAIR_REVIEW", "COLLECTING",   "RETURN",         "DEPT_CHAIR",     2, null,                      0, 1, 1],
  ["CHAIR_REVIEW", "COMMITTEE",    "APPROVE",        "DEPT_CHAIR",     5, null,                      0, 0, 0],
  ["COMMITTEE",    "CALIBRATED",   "CALIBRATE",      "EVAL_COMMITTEE", 5, "guard_all_assigned",      0, 0, 0],
  ["CALIBRATED",   "NOTIFIED",     "NOTIFY",         "HR_TEAM",        6, null,                      0, 0, 0],
  ["NOTIFIED",     "APPEAL",       "FILE_APPEAL",    "FACULTY",        6, "guard_appeal_window",     1, 0, 0],
  ["NOTIFIED",     "FINALIZED",    "FINALIZE",       "HR_TEAM",        7, null,                      0, 0, 0],
  ["APPEAL",       "COMMITTEE",    "REVIEW_APPEAL",  "EVAL_COMMITTEE", 5, "guard_review_window",     0, 0, 0],
  ["APPEAL",       "FINALIZED",    "FINALIZE",       "HR_TEAM",        7, null,                      0, 0, 0],
  // HR_TEAM 공동행위자(운영 개입) — START_COLLECT·RETURN·CALIBRATE.
  ["GOAL_SET",     "COLLECTING",   "START_COLLECT",  "HR_TEAM",        2, null,                      0, 0, 0],
  ["CHAIR_REVIEW", "COLLECTING",   "RETURN",         "HR_TEAM",        2, null,                      0, 1, 1],
  ["COMMITTEE",    "CALIBRATED",   "CALIBRATE",      "HR_TEAM",        5, "guard_all_assigned",      0, 0, 0],
];

// ─────────────────────────── STAFF_EVAL v1 (SECOND_REVIEW 신설) ───────────────────────────
const STAFF_EVAL: Row[] = [
  ["GOAL_SET",      "COLLECTING",    "START_COLLECT",   "STAFF",     2, null,                                          0, 0, 0],
  ["COLLECTING",    "SELF_CONFIRM",  "SUBMIT_SELF_EVAL","STAFF",     3, null,                                          0, 0, 0],
  ["SELF_CONFIRM",  "CHAIR_REVIEW",  "FIRST_EVAL",      "TEAM_LEAD", 4, "guard_self_eval_submitted,guard_assigned",   0, 0, 0],
  ["CHAIR_REVIEW",  "SELF_CONFIRM",  "RETURN",          "TEAM_LEAD", 3, null,                                          0, 1, 1],
  ["CHAIR_REVIEW",  "SECOND_REVIEW", "SECOND_EVAL",     "DEPT_HEAD", 5, "guard_assigned",                              0, 0, 0],
  ["SECOND_REVIEW", "CHAIR_REVIEW",  "RETURN",          "DEPT_HEAD", 4, null,                                          0, 1, 1],
  ["SECOND_REVIEW", "COMMITTEE",     "COMPILE_SVC",     "HR_TEAM",   6, null,                                          0, 0, 0],
  ["COMMITTEE",     "CALIBRATED",    "CALIBRATE",       "HR_TEAM",   7, "guard_all_assigned",                          0, 0, 0],
  ["CALIBRATED",    "NOTIFIED",      "NOTIFY",          "HR_TEAM",   8, null,                                          0, 0, 0],
  ["NOTIFIED",      "FINALIZED",     "FINALIZE",        "HR_TEAM",   9, null,                                          0, 0, 0],
];

// ─────────────────────────── FACULTY_TERM_ATTEST v1 (엔티티=fact_term_attestation) ───────────────────────────
const FACULTY_TERM_ATTEST: Row[] = [
  ["OPEN",             "SELF_SUBMITTED",   "SUBMIT",   "FACULTY",    2, "guard_evidence_complete,guard_not_exempt", 0, 0, 0],
  ["SELF_SUBMITTED",   "CHAIR_CONFIRMED",  "APPROVE",  "DEPT_CHAIR", 3, "guard_assigned",                           0, 0, 0],
  ["CHAIR_CONFIRMED",  "DEAN_CONFIRMED",   "APPROVE",  "HR_TEAM",    4, null,                                       0, 0, 0], // DEAN 플레이스홀더
  ["DEAN_CONFIRMED",   "PROVOST_REPORTED", "APPROVE",  "HR_TEAM",    5, null,                                       0, 0, 0],
  ["PROVOST_REPORTED", "CLOSED",           "REPORT",   "HR_TEAM",    6, null,                                       0, 0, 0],
  // 반려: {SELF_SUBMITTED,CHAIR_CONFIRMED,DEAN_CONFIRMED} → RETURNED (DEPT_CHAIR·HR_TEAM 공동행위자)
  ["SELF_SUBMITTED",   "RETURNED",         "RETURN",   "DEPT_CHAIR", 2, null,                                       0, 1, 1],
  ["SELF_SUBMITTED",   "RETURNED",         "RETURN",   "HR_TEAM",    2, null,                                       0, 1, 1],
  ["CHAIR_CONFIRMED",  "RETURNED",         "RETURN",   "DEPT_CHAIR", 2, null,                                       0, 1, 1],
  ["CHAIR_CONFIRMED",  "RETURNED",         "RETURN",   "HR_TEAM",    2, null,                                       0, 1, 1],
  ["DEAN_CONFIRMED",   "RETURNED",         "RETURN",   "DEPT_CHAIR", 2, null,                                       0, 1, 1],
  ["DEAN_CONFIRMED",   "RETURNED",         "RETURN",   "HR_TEAM",    2, null,                                       0, 1, 1],
  ["RETURNED",         "SELF_SUBMITTED",   "RESUBMIT", "FACULTY",    2, null,                                       0, 0, 0],
];

// ─────────────────────────── CORRECTION_FLOW v1 (엔티티=fact_correction_request, A1 소급정정) ───────────────────────────
// 심의: HR_TEAM(정본) 또는 DEPT_CHAIR(학과 접수)가 REVIEW. ACCEPT/REJECT/APPLY 는 HR_TEAM 정본. 전이 guardless.
const CORRECTION_FLOW: Row[] = [
  ["FILED",     "REVIEWING", "REVIEW", "HR_TEAM",    2, null, 0, 0, 0],
  ["FILED",     "REVIEWING", "REVIEW", "DEPT_CHAIR", 2, null, 0, 0, 0],
  ["REVIEWING", "ACCEPTED",  "ACCEPT", "HR_TEAM",    3, null, 1, 0, 0],
  ["REVIEWING", "REJECTED",  "REJECT", "HR_TEAM",    3, null, 1, 1, 0],
  ["ACCEPTED",  "APPLIED",   "APPLY",  "HR_TEAM",    4, null, 0, 0, 0],
];

const TABLES: { wfKey: string; rows: Row[] }[] = [
  { wfKey: "FACULTY_EVAL", rows: FACULTY_EVAL },
  { wfKey: "STAFF_EVAL", rows: STAFF_EVAL },
  { wfKey: "FACULTY_TERM_ATTEST", rows: FACULTY_TERM_ATTEST },
  { wfKey: "CORRECTION_FLOW", rows: CORRECTION_FLOW },
];

export interface WfSeedReport {
  wfKeys: number;
  transitions: number;
  byKey: Record<string, number>;
}

/** 전이표를 wf_transition 에 INSERT OR IGNORE(멱등). 반드시 role 삽입 이후 호출. */
export function seedWfTransitions(db: BetterSqlite3.Database): WfSeedReport {
  const ins = db.prepare(
    `INSERT OR IGNORE INTO wf_transition
       (wf_key,wf_version,from_status,to_status,action,actor_role_code,to_step_no,guard_key,requires_comment,requires_reason_code,is_return,sort_order)
     VALUES (?,1,?,?,?,?,?,?,?,?,?,?)`,
  );
  const report: WfSeedReport = { wfKeys: TABLES.length, transitions: 0, byKey: {} };
  for (const { wfKey, rows } of TABLES) {
    let n = 0;
    rows.forEach((r, i) => {
      const info = ins.run(wfKey, r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], i);
      n += info.changes;
    });
    report.byKey[wfKey] = n;
    report.transitions += n;
  }
  return report;
}
