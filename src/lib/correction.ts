/**
 * Stage 4 정정(correction) — 소급·증빙 정정요청 적용 순수 모듈 (A1).
 *   파일링 : 본인/HR 이 실적 추가·수정·삭제·필드정정을 요청(FILED).
 *   심의   : CORRECTION_FLOW 상태기계(workflow.ts)로 REVIEW→ACCEPT/REJECT(actions.ts:decideCorrection).
 *   적용   : ACCEPTED 건을 fact 에 반영(applyCorrectionInTx). 소급 정책은 008 freeze 트리거와 정합.
 *
 * ★소급 정책(reg_domain 기준, 008 트리거 앱측 미러):
 *   - 비frozen 학기            → 자유 반영.
 *   - frozen & EDUCATION/SERVICE → fact 불변. fact_evaluation.recalc_needed 표시만(재집계 신호).
 *   - frozen & RESEARCH        → is_retroactive=1·retro_approved_by/at 동봉 시 트리거 통과(소급승인).
 *   - frozen & reg_domain NULL(미분류) → 트리거 미발화(과차단 방지) → 반영 허용(경고).
 * ★쓰기 규율: *InTx 함수는 이미 열린 트랜잭션 안에서 raw statement 로 동작(actions.ts:withWrite 가 감쌈).
 *   new Date 금지 → asOfISO(). R6 재집계는 collection.ts:recomputeIndicatorScoreInTx 재사용(신규 계산 금지).
 */
import type BetterSqlite3 from "better-sqlite3";
import { resolveActorUserId } from "./actor";
import { asOfISO } from "./asof";
import { termIdFromDate, defaultDateBasis } from "./term";
import { applyTransitionInTx } from "./workflow";
import { recomputeIndicatorScoreInTx } from "./collection";
import { loadParams } from "../core/scoring/params";
import type { Session } from "./rbac";

const PV = 2; // param_version_id (seedData.PARAM_VERSION_ID)

// 지표 → fact_activity.activity_type (정정 ADD 상세 라우팅). collection.ts:ACTIVITY_TYPE 와 동일 규약.
const ACTIVITY_TYPE: Record<string, string> = { R01: "PAPER", R04: "GRANT", I01: "IP", I02: "TECH_TRANSFER" };

export type RequestKind = "ADD" | "EDIT" | "REMOVE" | "FIELD_FIX";

export interface CorrectionInput {
  subjectPersonId: number;
  termId?: number | null;
  requestKind: RequestKind;
  targetActivityId?: number | null;
  indicatorId?: string | null;
  reasonCode?: string | null;
  /** JSON 계약(applyCorrectionInTx 참조): ADD={indicatorId?,periodId?,termId?,activityType?,title?,occurredOn?,dateBasis?,attributes?,detail?,evidenceUrl?}, EDIT/FIELD_FIX={fields:{title?,occurredOn?,evidenceUrl?,attributes?}}. */
  proposedChange?: unknown;
}

/** 소급 허용 판정(008 freeze 트리거 로직 앱측 미러). */
export interface RetroDecision {
  frozen: boolean;
  regDomain: string | null;
  /** frozen & EDUCATION/SERVICE → fact 반영 차단(표시만). */
  blocked: boolean;
  /** frozen & RESEARCH → 반영 시 is_retroactive=1 동봉 필요. */
  requiresRetro: boolean;
  warnings: string[];
  reason?: string;
}

interface CorrectionRow {
  correction_id: number;
  subject_person_id: number;
  term_id: number | null;
  request_kind: RequestKind;
  target_activity_id: number | null;
  indicator_id: string | null;
  status: string;
  proposed_change: string | null;
}

interface RetroFields {
  isRetroactive: number;
  retroApprovedBy: number | null;
  retroApprovedAt: string;
  retroReason: string;
}

export interface FileResult { correctionId: number; personId: number }
export interface ApplyResult { correctionId: number; personId: number; appliedActivityId: number | null; mode: string }

function parseJson(s: string | null | undefined): any {
  if (!s) return {};
  try { return JSON.parse(s); } catch { return {}; }
}

function getSetting(db: BetterSqlite3.Database, key: string): { value: string | null; isUnresolved: boolean } {
  const r = db.prepare(`SELECT value, is_unresolved FROM system_setting WHERE key=?`).get(key) as
    | { value: string | null; is_unresolved: number } | undefined;
  return { value: r?.value ?? null, isUnresolved: !!r?.is_unresolved };
}

// ─────────────────────────── 파일링 ───────────────────────────

/** 정정요청 INSERT(status='FILED'). 이미 열린 트랜잭션 안에서 raw statement. */
export function fileCorrectionInTx(db: BetterSqlite3.Database, session: Session, input: CorrectionInput): FileResult {
  const filedBy = resolveActorUserId(db, { role: session.role, viewer: session.viewer, userId: session.userId });
  const id = Number((db.prepare(`SELECT COALESCE(MAX(correction_id),0)+1 m FROM fact_correction_request`).get() as { m: number }).m);
  db.prepare(
    `INSERT INTO fact_correction_request
       (correction_id, subject_person_id, term_id, request_kind, target_table, target_activity_id, indicator_id, reason_code, proposed_change, status, current_step, filed_by, filed_at)
     VALUES (?,?,?,?, 'fact_activity', ?,?,?,?, 'FILED', 1, ?, ?)`,
  ).run(
    id, input.subjectPersonId, input.termId ?? null, input.requestKind,
    input.targetActivityId ?? null, input.indicatorId ?? null, input.reasonCode ?? null,
    input.proposedChange != null ? JSON.stringify(input.proposedChange) : null,
    filedBy, asOfISO(),
  );
  return { correctionId: id, personId: input.subjectPersonId };
}

// ─────────────────────────── 소급 판정(트리거 미러) ───────────────────────────

/**
 * 008 freeze 트리거 로직의 앱측 미러. frozen·reg_domain 으로 차단/소급/경고를 산출.
 * retro_max_terms/retro_approver_role 이 is_unresolved 면 경고만(차단하지 않음, U6).
 */
export function assertRetroAllowed(
  db: BetterSqlite3.Database, personId: number, termId: number | null, indicatorId: string | null,
): RetroDecision {
  const warnings: string[] = [];
  const regDomain = indicatorId
    ? ((db.prepare(`SELECT reg_domain FROM dim_indicator WHERE indicator_id=?`).get(indicatorId) as { reg_domain: string | null } | undefined)?.reg_domain ?? null)
    : null;

  let frozen = false;
  if (termId != null) {
    frozen = !!db.prepare(
      `SELECT 1 FROM fact_term_attestation WHERE person_id=? AND term_id=? AND frozen_at IS NOT NULL LIMIT 1`,
    ).get(personId, termId);
  }
  if (!frozen) return { frozen: false, regDomain, blocked: false, requiresRetro: false, warnings };

  if (regDomain === "EDUCATION" || regDomain === "SERVICE") {
    return {
      frozen, regDomain, blocked: true, requiresRetro: false, warnings,
      reason: "제29조: 교육·봉사는 확인 종료 학기 소급 불가(fact 미변경·재집계 표시만)",
    };
  }
  if (regDomain === "RESEARCH") {
    if (getSetting(db, "retro_max_terms").isUnresolved) warnings.push("U6: retro_max_terms 미설정 — 소급 상한 경고만");
    if (getSetting(db, "retro_approver_role").isUnresolved) warnings.push("U6: retro_approver_role 미확정 — 승인주체 경고만");
    return { frozen, regDomain, blocked: false, requiresRetro: true, warnings };
  }
  // reg_domain 미분류: 트리거 WHEN 미발화(과차단 방지) → 반영 허용, 소급표식 불필요.
  warnings.push(`reg_domain 미분류(${regDomain ?? "NULL"}) — 소급 가드 미적용(트리거 통과)`);
  return { frozen, regDomain, blocked: false, requiresRetro: false, warnings };
}

// ─────────────────────────── 적용 ───────────────────────────

/**
 * ACCEPTED 정정요청을 fact 에 반영하고 ACCEPTED→APPLIED 로 수렴.
 * 소급 정책(assertRetroAllowed)에 따라 (a) 차단→표시만 (b) 소급승인 동봉 (c) 자유반영을 분기한다.
 * fact 변경 후 R6 재집계(recomputeIndicatorScoreInTx) → applyTransitionInTx(APPLY) → applied_activity_id/resolution_note 후기록.
 */
export function applyCorrectionInTx(db: BetterSqlite3.Database, session: Session, correctionId: number): ApplyResult {
  const c = db.prepare(
    `SELECT correction_id, subject_person_id, term_id, request_kind, target_activity_id, indicator_id, status, proposed_change
       FROM fact_correction_request WHERE correction_id=?`,
  ).get(correctionId) as CorrectionRow | undefined;
  if (!c) throw new Error("정정요청을 찾을 수 없습니다.");
  if (c.status !== "ACCEPTED") throw new Error(`ACCEPTED 상태만 적용 가능(현재 ${c.status}).`);

  const personId = c.subject_person_id;
  const change = parseJson(c.proposed_change);

  // 대상 활동(EDIT/REMOVE/FIELD_FIX) — term/indicator 산출 근거.
  let targetAct: { term_id: number | null; indicator_id: string } | null = null;
  if (c.target_activity_id != null) {
    targetAct = db.prepare(
      `SELECT term_id, indicator_id FROM fact_activity WHERE activity_id=?`,
    ).get(c.target_activity_id) as { term_id: number | null; indicator_id: string } | undefined ?? null;
  }

  // term_id·indicator_id 산출 우선순위: 정정요청 값 > 대상활동 값 > proposed_change.
  const indicatorId: string | null = c.indicator_id ?? targetAct?.indicator_id ?? (change.indicatorId ?? null);
  const termId: number | null = c.term_id ?? targetAct?.term_id ?? (change.termId ?? null);

  const retro = assertRetroAllowed(db, personId, termId, indicatorId);
  const actorUid = resolveActorUserId(db, { role: session.role, viewer: session.viewer, userId: session.userId });
  const now = asOfISO();

  let appliedActivityId: number | null = null;
  let mode: string;
  let resolutionNote: string;

  if (retro.blocked) {
    // frozen & EDU/SERVICE — fact 불변. 재집계 필요 플래그만 표시.
    mode = "FLAGGED";
    const flagged = flagRecalcNeeded(db, personId, `정정#${correctionId} 소급불가(${retro.regDomain}) — 표시만`);
    resolutionNote = `소급 차단(${retro.regDomain}): fact 미변경, fact_evaluation.recalc_needed 표시(${flagged}건). ${retro.reason ?? ""}`.trim();
  } else {
    // fact 변경 경로(비frozen 또는 frozen & RESEARCH).
    const retroFields: RetroFields | null = retro.requiresRetro
      ? { isRetroactive: 1, retroApprovedBy: actorUid, retroApprovedAt: now, retroReason: `정정#${correctionId}` }
      : null;
    const r = applyFactMutation(db, c, change, indicatorId, termId, retroFields);
    appliedActivityId = r.activityId;
    mode = r.mode;
    // R6 재집계(신규 계산 금지) — collection.ts 재사용. 승격지표(R01/R04/I01/I02) 외엔 no-op.
    if (indicatorId != null && r.periodId != null) {
      recomputeIndicatorScoreInTx(db, personId, indicatorId, r.periodId, loadParams(db, PV));
    }
    resolutionNote = `정정 적용(${c.request_kind}${retro.requiresRetro ? ", 소급승인" : ""}): activity#${appliedActivityId ?? "-"}`;
  }
  if (retro.warnings.length) resolutionNote += ` [경고: ${retro.warnings.join("; ")}]`;

  // 상태전이 ACCEPTED→APPLIED (HR_TEAM). applyEntityUpdate 가 status/current_step/applied_at 갱신·wf_step_log 기록.
  applyTransitionInTx(db, session, { entityKind: "CORRECTION", entityId: correctionId, action: "APPLY" });

  // applied_activity_id·resolution_note 후기록(전이 후).
  db.prepare(
    `UPDATE fact_correction_request SET applied_activity_id=?, resolution_note=? WHERE correction_id=?`,
  ).run(appliedActivityId, resolutionNote, correctionId);

  return { correctionId, personId, appliedActivityId, mode };
}

// ─────────────────────────── fact 변형 프리미티브 ───────────────────────────

function applyFactMutation(
  db: BetterSqlite3.Database, c: CorrectionRow, change: any, indicatorId: string | null, termId: number | null, retro: RetroFields | null,
): { activityId: number | null; periodId: number | null; mode: string } {
  const kind = c.request_kind;

  if (kind === "ADD") return addActivity(db, c, change, indicatorId, termId, retro);

  if (kind === "REMOVE") {
    if (c.target_activity_id == null) throw new Error("REMOVE 는 target_activity_id 가 필요합니다.");
    const period = periodOf(db, c.target_activity_id);
    // 하드 DELETE 금지 → claim_status='REJECTED'(soft). frozen & RESEARCH 면 is_retroactive=1 동봉(트리거 통과).
    if (retro) {
      db.prepare(
        `UPDATE fact_activity SET claim_status='REJECTED', is_retroactive=?, retro_reason=?, retro_approved_by=?, retro_approved_at=? WHERE activity_id=?`,
      ).run(retro.isRetroactive, retro.retroReason, retro.retroApprovedBy, retro.retroApprovedAt, c.target_activity_id);
    } else {
      db.prepare(`UPDATE fact_activity SET claim_status='REJECTED' WHERE activity_id=?`).run(c.target_activity_id);
    }
    return { activityId: c.target_activity_id, periodId: period, mode: "REMOVE" };
  }

  // EDIT / FIELD_FIX
  if (c.target_activity_id == null) throw new Error(`${kind} 는 target_activity_id 가 필요합니다.`);
  const period = periodOf(db, c.target_activity_id);
  updateActivityFields(db, c.target_activity_id, (change.fields ?? {}) as Record<string, unknown>, retro);
  return { activityId: c.target_activity_id, periodId: period, mode: kind };
}

function addActivity(
  db: BetterSqlite3.Database, c: CorrectionRow, change: any, indicatorId: string | null, termId: number | null, retro: RetroFields | null,
): { activityId: number; periodId: number; mode: string } {
  if (!indicatorId) throw new Error("ADD 는 indicator_id 가 필요합니다.");
  const person = db.prepare(`SELECT person_type FROM dim_person WHERE person_id=?`).get(c.subject_person_id) as
    | { person_type: string } | undefined;
  if (!person) throw new Error("대상 인물을 찾을 수 없습니다.");

  const activityType: string = change.activityType ?? ACTIVITY_TYPE[indicatorId] ?? "OTHER";
  const occurredOn: string | null = change.occurredOn ?? null;

  let periodId: number;
  if (change.periodId != null) periodId = Number(change.periodId);
  else if (termId != null) periodId = Number(termId);
  else if (occurredOn) {
    const y = Number(occurredOn.slice(0, 4));
    periodId = person.person_type === "FACULTY" ? y : y * 10 + (Number(occurredOn.slice(5, 7)) <= 6 ? 1 : 2);
  } else throw new Error("ADD 는 period_id/term_id/occurred_on 중 하나가 필요합니다.");

  ensurePeriod(db, periodId);
  const finalTermId = termId ?? termIdFromDate(occurredOn, periodId);
  if (finalTermId != null) ensurePeriod(db, finalTermId);

  const dateBasis: string = change.dateBasis ?? defaultDateBasis(activityType, occurredOn);
  const title: string = change.title ?? "(정정 추가)";
  const attributes = change.attributes ?? {};
  const evidenceUrl: string | null = change.evidenceUrl ?? null;

  const aid = Number((db.prepare(`SELECT COALESCE(MAX(activity_id),0)+1 m FROM fact_activity`).get() as { m: number }).m);
  db.prepare(
    `INSERT INTO fact_activity
       (activity_id,person_id,indicator_id,period_id,activity_type,title,occurred_on,attributes,claim_status,evidence_url,source,term_id,date_basis,is_retroactive,retro_reason,retro_approved_by,retro_approved_at)
     VALUES (?,?,?,?,?,?,?,?, 'CLAIMED', ?, '정정요청', ?, ?, ?, ?, ?, ?)`,
  ).run(
    aid, c.subject_person_id, indicatorId, periodId, activityType, title, occurredOn,
    JSON.stringify(attributes), evidenceUrl, finalTermId, dateBasis,
    retro?.isRetroactive ?? 0, retro?.retroReason ?? null, retro?.retroApprovedBy ?? null, retro?.retroApprovedAt ?? null,
  );
  // 상세(act_paper/act_grant/act_ip) — collection.ts:insertDetail 과 동일 컬럼셋.
  insertDetail(db, indicatorId, aid, change.detail ?? attributes);
  return { activityId: aid, periodId, mode: "ADD" };
}

function updateActivityFields(
  db: BetterSqlite3.Database, activityId: number, fields: Record<string, unknown>, retro: RetroFields | null,
): void {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (typeof fields.title === "string") { sets.push("title=?"); args.push(fields.title); }
  if (typeof fields.occurredOn === "string") { sets.push("occurred_on=?"); args.push(fields.occurredOn); }
  if (typeof fields.evidenceUrl === "string") { sets.push("evidence_url=?"); args.push(fields.evidenceUrl); }
  if (fields.attributes != null && typeof fields.attributes === "object") {
    const cur = parseJson((db.prepare(`SELECT attributes FROM fact_activity WHERE activity_id=?`).get(activityId) as { attributes: string | null } | undefined)?.attributes);
    sets.push("attributes=?"); args.push(JSON.stringify({ ...cur, ...(fields.attributes as object) }));
  }
  // frozen & RESEARCH: is_retroactive=1 동봉해야 update 트리거를 통과한다.
  if (retro) {
    sets.push("is_retroactive=?", "retro_reason=?", "retro_approved_by=?", "retro_approved_at=?");
    args.push(retro.isRetroactive, retro.retroReason, retro.retroApprovedBy, retro.retroApprovedAt);
  }
  if (sets.length === 0) return; // 변경 필드 없음 → 트리거도 건드리지 않음.
  args.push(activityId);
  db.prepare(`UPDATE fact_activity SET ${sets.join(", ")} WHERE activity_id=?`).run(...args);
}

/** 소급 차단(EDU/SERVICE) 시: 대상 인물의 fact_evaluation 에 재집계 필요 신호만 표시(fact 불변). 변경행수 반환. */
function flagRecalcNeeded(db: BetterSqlite3.Database, personId: number, note: string): number {
  const res = db.prepare(
    `UPDATE fact_evaluation SET recalc_needed=1, recalc_note=? WHERE person_id=?`,
  ).run(note, personId);
  return res.changes;
}

// collection.ts:insertDetail 미러(private 이라 재사용 불가). 생성기 activity.ts 와 동일 컬럼셋.
function insertDetail(db: BetterSqlite3.Database, indicator: string, aid: number, attrs: any): void {
  if (indicator === "R01") {
    db.prepare(
      `INSERT INTO act_paper (activity_id,grade,if_band,author_role,author_n,author_k,jcr_quartile,is_intl_coauth,is_oa,asjc_field,is_fusion,citations_3y,fwci)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(aid, attrs.grade ?? "SCI", attrs.if_band ?? "SCIE_GEN", attrs.author_role ?? "FIRST",
      attrs.author_n ?? 1, attrs.author_k ?? 1, attrs.jcr_quartile ?? null, attrs.is_intl_coauth ? 1 : 0,
      attrs.is_oa ? 1 : 0, attrs.asjc_field ?? null, attrs.is_fusion ? 1 : 0, attrs.citations_3y ?? 0, attrs.fwci ?? null);
  } else if (indicator === "R04") {
    db.prepare(`INSERT INTO act_grant (activity_id,amount_won,role,researcher_n,fund_source) VALUES (?,?,?,?,?)`)
      .run(aid, attrs.amount ?? attrs.amount_won ?? 0, attrs.role ?? "PI", attrs.researcher_n ?? 1, attrs.funder ?? attrs.fund_source ?? null);
  } else if (indicator === "I01" || indicator === "I02") {
    const income = indicator === "I02" ? (attrs.income_won ?? 0) : null;
    db.prepare(`INSERT INTO act_ip (activity_id,ip_kind,inventor_share,income_won) VALUES (?,?,?,?)`)
      .run(aid, attrs.ip_kind ?? "DOM_REG", attrs.inventor_share ?? 1.0, income);
  }
}

// collection.ts:ensurePeriod 미러(private). FK 보장용 period 선삽입(멱등).
function ensurePeriod(db: BetterSqlite3.Database, pid: number): void {
  const ins = db.prepare(`INSERT OR IGNORE INTO dim_period (period_id,year,half,semester,label) VALUES (?,?,?,?,?)`);
  if (pid >= 10000) { const y = Math.floor(pid / 10), h = pid % 10; ins.run(pid, y, h, h, `${y}-${h}학기`); }
  else ins.run(pid, pid, null, null, String(pid));
}

function periodOf(db: BetterSqlite3.Database, activityId: number): number | null {
  const r = db.prepare(`SELECT period_id FROM fact_activity WHERE activity_id=?`).get(activityId) as { period_id: number } | undefined;
  return r?.period_id ?? null;
}
