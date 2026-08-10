/**
 * 워크플로 전이 엔진 (A1) — 상태기계 실행·가드·전이로그 단일 진입점.
 *
 * 계층:
 *  - applyTransitionInTx(db, session, input): txn 내부에서 호출되는 순수 프리미티브(유일 상태변경 지점).
 *      loadEntity → 전이 조회 → requires/guard 검사 → 엔티티 UPDATE(+부수효과) → wf_step_log INSERT.
 *  - applyTransition(session, input): 위 프리미티브를 withWrite(BEGIN IMMEDIATE + 감사 STATUS_CHANGE)로 감싼 래퍼.
 *  - availableTransitions / assertGuardsRegistered: 조회·기동시 정합성 단언.
 *
 * 전이표(wf_transition)는 seed 시점 seedWfTransitions(generator/wfData.ts)로 채워진다.
 * guard_key 는 콤마결합 가능(둘 이상) → split 후 순차 실행. new Date 금지 → asOfISO() 사용.
 */
import type BetterSqlite3 from "better-sqlite3";
import type { Session } from "./rbac";
import { withWrite } from "./tx";
import { resolveActorUserId } from "./actor";
import { asOfISO } from "./asof";
import { isAssignedEvaluator, guardAllAssigned } from "./assignment";

export type WfEntityKind = "EVALUATION" | "TERM_ATTEST" | "CORRECTION" | "APPEAL" | "ASSESSMENT";

export interface TransitionInput {
  entityKind: WfEntityKind;
  entityId: number;
  action: string;
  toStatus?: string;
  comment?: string;
  reasonCode?: string;
}
export interface TransitionResult {
  wfKey: string;
  fromStatus: string;
  toStatus: string;
  step: number;
}

/** 반려 사유 코드(정본). requires_reason_code 전이에서 사용. */
export const REASON_CODES = [
  "EVIDENCE_MISSING", "AUTHOR_COUNT", "PERIOD_MISMATCH", "DUPLICATE", "NOT_ELIGIBLE", "SOURCE_CONFLICT", "OTHER",
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

/** 동일 대상 반려 누적 임계(초과 시 상위 에스컬레이션 힌트 — A2 반려UI에서 소비). */
export const RETURN_ESCALATE_AFTER = 3;

// ─────────────────────────── 엔티티 로딩 ───────────────────────────
interface LoadedEntity {
  kind: WfEntityKind;
  id: number;
  status: string;
  step: number;
  personId: number;
  cycleId: number | null;
  termId: number | null;
  wfKey: string;
  wfVersion: number;
}

function loadEntity(db: BetterSqlite3.Database, kind: WfEntityKind, id: number): LoadedEntity {
  if (kind === "EVALUATION") {
    const r = db.prepare(
      `SELECT e.status, e.current_step step, e.person_id personId, e.cycle_id cycleId, c.wf_key wfKey, c.wf_version wfVersion
         FROM fact_evaluation e JOIN dim_cycle c ON c.cycle_id=e.cycle_id WHERE e.eval_id=?`,
    ).get(id) as { status: string; step: number; personId: number; cycleId: number; wfKey: string | null; wfVersion: number | null } | undefined;
    if (!r) throw new Error(`평가 건 없음: eval_id=${id}`);
    if (!r.wfKey) throw new Error(`사이클 wf_key 미설정(cycle_id=${r.cycleId}) — seed 백필 필요`);
    return { kind, id, status: r.status, step: r.step, personId: r.personId, cycleId: r.cycleId, termId: null, wfKey: r.wfKey, wfVersion: r.wfVersion ?? 1 };
  }
  if (kind === "TERM_ATTEST") {
    const r = db.prepare(
      `SELECT a.status, a.current_step step, a.person_id personId, a.term_id termId, tw.wf_key wfKey, tw.wf_version wfVersion
         FROM fact_term_attestation a JOIN dim_person p ON p.person_id=a.person_id
         JOIN term_window tw ON tw.term_id=a.term_id AND tw.target_type=p.person_type WHERE a.attest_id=?`,
    ).get(id) as { status: string; step: number; personId: number; termId: number; wfKey: string | null; wfVersion: number | null } | undefined;
    if (!r) throw new Error(`학기확정 건 없음: attest_id=${id}`);
    if (!r.wfKey) throw new Error(`term_window wf_key 미설정(term_id=${r.termId})`);
    return { kind, id, status: r.status, step: r.step, personId: r.personId, cycleId: null, termId: r.termId, wfKey: r.wfKey, wfVersion: r.wfVersion ?? 1 };
  }
  if (kind === "CORRECTION") {
    const r = db.prepare(
      `SELECT status, current_step step, subject_person_id personId, term_id termId FROM fact_correction_request WHERE correction_id=?`,
    ).get(id) as { status: string; step: number; personId: number; termId: number | null } | undefined;
    if (!r) throw new Error(`정정요청 건 없음: correction_id=${id}`);
    return { kind, id, status: r.status, step: r.step, personId: r.personId, cycleId: null, termId: r.termId, wfKey: "CORRECTION_FLOW", wfVersion: 1 };
  }
  throw new Error(`미구현 엔티티 종류: ${kind}`);
}

function entityTable(kind: WfEntityKind): string {
  switch (kind) {
    case "EVALUATION": return "fact_evaluation";
    case "TERM_ATTEST": return "fact_term_attestation";
    case "CORRECTION": return "fact_correction_request";
    case "APPEAL": return "fact_appeal";
    default: return kind.toLowerCase();
  }
}

// ─────────────────────────── GUARDS 레지스트리 ───────────────────────────
interface GuardCtx { session: Session; entity: LoadedEntity; transition: TransitionRow; asOf: string; }
type Guard = (db: BetterSqlite3.Database, ctx: GuardCtx) => { ok: boolean; reason?: string };

function assignmentTableExists(db: BetterSqlite3.Database): boolean {
  try {
    return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='eval_assignment'`).get();
  } catch {
    return false;
  }
}
function countAssignmentsForSubject(db: BetterSqlite3.Database, subjectPersonId: number, cycleId: number | null): number {
  try {
    let sql = `SELECT COUNT(*) n FROM eval_assignment WHERE subject_person_id=? AND valid_to IS NULL`;
    const args: (number | null)[] = [subjectPersonId];
    if (cycleId != null) { sql += ` AND (cycle_id=? OR cycle_id IS NULL)`; args.push(cycleId); }
    return (db.prepare(sql).get(...args) as { n: number }).n;
  } catch {
    return 0;
  }
}
/** entity 가 sinceStatus 로 마지막 진입한 시점부터 asOf 까지의 경과일이 days 이내인가. 기준 이벤트 없으면 관대(ok). */
function windowGuard(db: BetterSqlite3.Database, entity: LoadedEntity, sinceStatus: string, days: number, asOf: string, failMsg: string): { ok: boolean; reason?: string } {
  const r = db.prepare(
    `SELECT MAX(acted_at) t FROM wf_step_log WHERE entity_kind=? AND entity_id=? AND to_status=?`,
  ).get(entity.kind, entity.id, sinceStatus) as { t: string | null };
  if (!r?.t) return { ok: true };
  const base = r.t.slice(0, 10);
  const diffDays = Math.floor((Date.parse(asOf) - Date.parse(base)) / 86400000);
  return diffDays <= days ? { ok: true } : { ok: false, reason: `${failMsg}(${diffDays}일 경과, 한도 ${days}일)` };
}

const GUARDS: Record<string, Guard> = {
  // 증빙 완결성 — Stage2-A1 스텁(항상 통과). A2에서 실제 검증으로 대체.
  guard_evidence_complete: () => ({ ok: true }),
  // 대상적격(면제 아님) — 경고만, 통과.
  guard_not_exempt: () => ({ ok: true, reason: "면제여부 미검증(경고)" }),
  // 자기평가서 제출 이력(SELF_CONFIRM 진입 로그) 존재.
  guard_self_eval_submitted: (db, { entity }) => {
    const r = db.prepare(`SELECT 1 FROM wf_step_log WHERE entity_kind=? AND entity_id=? AND to_status='SELF_CONFIRM' LIMIT 1`).get(entity.kind, entity.id);
    return r ? { ok: true } : { ok: false, reason: "자기평가서 미제출" };
  },
  // 이의신청 기간(통지 후 7일) 이내.
  guard_appeal_window: (db, { entity, asOf }) => windowGuard(db, entity, "NOTIFIED", 7, asOf, "이의신청 기간 경과"),
  // 이의심사 기간(이의 접수 후 10일) 이내.
  guard_review_window: (db, { entity, asOf }) => windowGuard(db, entity, "APPEAL", 10, asOf, "이의심사 기간 경과"),
  // 행위자가 대상의 배정 평가자인가. 배정테이블 부재/대상 0행 → 관대(ok).
  guard_assigned: (db, { session, entity }) => {
    if (!assignmentTableExists(db)) return { ok: true };
    const actorUserId = resolveActorUserId(db, { role: session.role, viewer: session.viewer, userId: session.userId });
    if (actorUserId != null && isAssignedEvaluator(db, entity.personId, null, actorUserId, entity.cycleId)) return { ok: true };
    if (countAssignmentsForSubject(db, entity.personId, entity.cycleId) === 0) return { ok: true }; // lenient
    return { ok: false, reason: "배정된 평가자가 아닙니다" };
  },
  // 사이클 전 대상 배정 완료. 배정테이블 부재 → 관대(ok).
  guard_all_assigned: (db, { entity }) => {
    if (!assignmentTableExists(db)) return { ok: true };
    if (entity.cycleId == null) return { ok: true };
    return guardAllAssigned(db, entity.cycleId) ? { ok: true } : { ok: false, reason: "미배정 대상이 있어 캘리브레이션 불가" };
  },
};

/** 전이표에 등장하는 모든 guard_key(콤마결합 포함)가 GUARDS 에 등록돼 있는지 단언(부팅/시드 검증). */
export function assertGuardsRegistered(db: BetterSqlite3.Database): void {
  const rows = db.prepare(`SELECT DISTINCT guard_key FROM wf_transition WHERE guard_key IS NOT NULL AND guard_key<>''`).all() as { guard_key: string }[];
  const missing = new Set<string>();
  for (const r of rows) for (const k of r.guard_key.split(",").map((s) => s.trim()).filter(Boolean)) if (!(k in GUARDS)) missing.add(k);
  if (missing.size) throw new Error(`미등록 guard: ${[...missing].join(", ")}`);
}

// ─────────────────────────── 전이 실행 ───────────────────────────
interface TransitionRow {
  wf_key: string; wf_version: number; from_status: string; to_status: string; action: string;
  actor_role_code: string; to_step_no: number; guard_key: string | null;
  requires_comment: number; requires_reason_code: number; is_return: number; sort_order: number;
}

function applyEntityUpdate(db: BetterSqlite3.Database, entity: LoadedEntity, toStatus: string, toStep: number): void {
  if (entity.kind === "EVALUATION") {
    if (toStatus === "FINALIZED") {
      db.prepare(`UPDATE fact_evaluation SET status=?, current_step=?, finalized_at=? WHERE eval_id=?`).run(toStatus, toStep, asOfISO(), entity.id);
    } else {
      db.prepare(`UPDATE fact_evaluation SET status=?, current_step=? WHERE eval_id=?`).run(toStatus, toStep, entity.id);
    }
    return;
  }
  if (entity.kind === "TERM_ATTEST") {
    if (toStatus === "CLOSED") {
      db.prepare(`UPDATE fact_term_attestation SET status=?, current_step=?, frozen_at=? WHERE attest_id=?`).run(toStatus, toStep, asOfISO(), entity.id);
    } else if (toStatus === "SELF_SUBMITTED") {
      db.prepare(`UPDATE fact_term_attestation SET status=?, current_step=?, submitted_at=? WHERE attest_id=?`).run(toStatus, toStep, asOfISO(), entity.id);
    } else {
      db.prepare(`UPDATE fact_term_attestation SET status=?, current_step=? WHERE attest_id=?`).run(toStatus, toStep, entity.id);
    }
    return;
  }
  if (entity.kind === "CORRECTION") {
    // 상태만 갱신(fact 반영은 correction.ts:applyCorrectionInTx 가 담당). 결정/적용 시각 스탬프.
    if (toStatus === "ACCEPTED" || toStatus === "REJECTED") {
      db.prepare(`UPDATE fact_correction_request SET status=?, current_step=?, decided_at=? WHERE correction_id=?`).run(toStatus, toStep, asOfISO(), entity.id);
    } else if (toStatus === "APPLIED") {
      db.prepare(`UPDATE fact_correction_request SET status=?, current_step=?, applied_at=? WHERE correction_id=?`).run(toStatus, toStep, asOfISO(), entity.id);
    } else {
      db.prepare(`UPDATE fact_correction_request SET status=?, current_step=? WHERE correction_id=?`).run(toStatus, toStep, entity.id);
    }
    return;
  }
  throw new Error(`미구현 엔티티 갱신: ${entity.kind}`);
}

/** txn 내부 순수 프리미티브 — 시스템의 유일 상태변경 지점. 반드시 트랜잭션(withWrite 등) 안에서 호출. */
export function applyTransitionInTx(db: BetterSqlite3.Database, session: Session, input: TransitionInput): TransitionResult {
  const entity = loadEntity(db, input.entityKind, input.entityId);
  const actorRole = session.role;

  let sql = `SELECT * FROM wf_transition WHERE wf_key=? AND wf_version=? AND from_status=? AND action=? AND actor_role_code=?`;
  const args: (string | number)[] = [entity.wfKey, entity.wfVersion, entity.status, input.action, actorRole];
  if (input.toStatus) { sql += ` AND to_status=?`; args.push(input.toStatus); }
  const rows = db.prepare(sql).all(...args) as TransitionRow[];

  if (rows.length === 0) {
    throw new Error(`허용되지 않은 전이: ${entity.wfKey} [${entity.status}] --${input.action}/${actorRole}--> (대상=${input.entityKind}#${input.entityId})`);
  }
  if (rows.length > 1 && !input.toStatus) {
    throw new Error(`모호한 전이(toStatus 명시 필요): ${entity.wfKey} [${entity.status}] --${input.action}/${actorRole}--> {${rows.map((r) => r.to_status).join("|")}}`);
  }
  const t = rows[0];

  const comment = (input.comment ?? "").trim();
  if (t.requires_comment && !comment) throw new Error("이 전이에는 사유(코멘트)가 필요합니다.");
  if (t.requires_reason_code && !input.reasonCode) throw new Error("이 전이에는 반려 사유 코드가 필요합니다.");

  if (t.guard_key) {
    const asOf = asOfISO();
    for (const key of t.guard_key.split(",").map((s) => s.trim()).filter(Boolean)) {
      const g = GUARDS[key];
      if (!g) throw new Error(`미등록 guard: ${key}`);
      const res = g(db, { session, entity, transition: t, asOf });
      if (!res.ok) throw new Error(`전이 차단(${key}): ${res.reason ?? "guard 실패"}`);
    }
  }

  applyEntityUpdate(db, entity, t.to_status, t.to_step_no);

  const actorUserId = resolveActorUserId(db, { role: session.role, viewer: session.viewer, userId: session.userId });
  db.prepare(
    `INSERT INTO wf_step_log (entity_kind,entity_id,wf_key,step_no,from_status,to_status,action,actor_user_id,actor_role_code,is_return,reason_code,comment)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(entity.kind, entity.id, entity.wfKey, t.to_step_no, entity.status, t.to_status, input.action, actorUserId, actorRole, t.is_return, input.reasonCode ?? null, comment || null);

  return { wfKey: entity.wfKey, fromStatus: entity.status, toStatus: t.to_status, step: t.to_step_no };
}

/** withWrite(BEGIN IMMEDIATE + 감사) 래퍼. 애플리케이션 코드에서 쓰는 전이 진입점. */
export function applyTransition(session: Session, input: TransitionInput): TransitionResult {
  return withWrite(
    { role: session.role, viewer: session.viewer, userId: session.userId, impersonating: session.impersonating },
    (db) => applyTransitionInTx(db, session, input),
    (r) => ({
      action: "STATUS_CHANGE",
      targetTable: entityTable(input.entityKind),
      targetId: input.entityId,
      detail: { wfKey: r.wfKey, from: r.fromStatus, to: r.toStatus, step: r.step, action: input.action, ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}) },
    }),
  );
}

// ─────────────────────────── 조회 ───────────────────────────
const ACTION_LABEL: Record<string, string> = {
  START_COLLECT: "실적수집 시작", REQUEST_CONFIRM: "본인확인 요청", SUBMIT: "제출", RETURN: "반려",
  APPROVE: "승인", CALIBRATE: "캘리브레이션", NOTIFY: "결과통지", FILE_APPEAL: "이의신청", FINALIZE: "확정",
  REVIEW_APPEAL: "이의심사", SUBMIT_SELF_EVAL: "자기평가 제출", FIRST_EVAL: "1차평가", SECOND_EVAL: "2차평가",
  COMPILE_SVC: "서비스취합", REPORT: "보고", RESUBMIT: "재제출",
};

export interface AvailableTransition {
  action: string;
  toStatus: string;
  label: string;
  isReturn: boolean;
  requiresReason: boolean;
  requiresComment: boolean;
}

/** 현재 상태·행위자(session.role) 기준으로 정의된(허용) 전이 목록. 가드는 실행 시점에만 평가한다. */
export function availableTransitions(db: BetterSqlite3.Database, session: Session, kind: WfEntityKind, id: number): AvailableTransition[] {
  const entity = loadEntity(db, kind, id);
  const rows = db.prepare(
    `SELECT action, to_status, is_return, requires_comment, requires_reason_code
       FROM wf_transition WHERE wf_key=? AND wf_version=? AND from_status=? AND actor_role_code=? ORDER BY sort_order, to_status`,
  ).all(entity.wfKey, entity.wfVersion, entity.status, session.role) as {
    action: string; to_status: string; is_return: number; requires_comment: number; requires_reason_code: number;
  }[];
  return rows.map((r) => ({
    action: r.action,
    toStatus: r.to_status,
    label: ACTION_LABEL[r.action] ?? r.action,
    isReturn: !!r.is_return,
    requiresReason: !!r.requires_reason_code,
    requiresComment: !!r.requires_comment,
  }));
}
