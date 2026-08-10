"use server";
/**
 * 직원 성과관리 MVP 쓰기 경로 (Server Actions).
 *  ① createWorklog  — 직원 본인이 반기 수행 업무(자기작성 업무일지)를 INSERT.
 *                     attributes JSON 계약은 generator/generators/worklog.ts 와 동일하게 맞춰
 *                     staffWorklog(queries.ts) ↔ WorkCalendar 가 그대로 렌더한다.
 *  ② saveEvaluation — 같은 부서 평가자(팀장/부서장)·인사팀이 5영역 raw_score UPSERT +
 *                     코멘트 저장 + (선택) A1 상태기계 전이(applyTransitionInTx)로 수렴.
 *  ③ rejectActivity — 리뷰어가 개별 실적(업무일지)을 사유코드와 함께 반려(claim_status=REJECTED).
 * 모든 쓰기는 withWrite(BEGIN IMMEDIATE + 감사) 로 원자적으로 처리한다(better-sqlite3 동기).
 */
import { revalidatePath } from "next/cache";
import { getDb } from "./db";
import { withWrite } from "./tx";
import { getSession } from "./rbac";
import { resolveActorUserId } from "./actor";
import { asOfISO } from "./asof";
import { applyTransitionInTx, applyTransition, REASON_CODES } from "./workflow";
import { canViewStaff, canViewPerson } from "./queries";
import { can } from "@/server/auth/roles";
import { claimStaging, promoteStaging } from "./collection";
import { fileCorrectionInTx, applyCorrectionInTx, type CorrectionInput } from "./correction";

// 정기평가 5영역(일반·기술직 90점 체계) — staff.ts:AREAS_G 와 동일 순서.
const AREAS = ["WORK", "ATTITUDE", "JOB_COMP", "LEADERSHIP", "DEPT_SVC"] as const;
// worklog.ts:ROLE_LABEL 과 동일.
const ROLE_LABEL: Record<string, string> = { DEPT_HEAD: "부서장", TEAM_LEAD: "팀장", SENIOR: "선임(직무대리)" };
// current_step 은 전이표(wf_transition.to_step_no)에서 파생 — STATUS_STEP 하드코딩 제거(A1 상태기계 수렴).
const PV = 2; // param_version_id (staffData.PV)
// 평가·반려 리뷰어 역할(EVAL_STAFF 보유). canViewStaff(열람권) 로 대상 스코프 2차 확인.
const REVIEWER_ROLES = new Set(["TEAM_LEAD", "DEPT_HEAD", "OFFICE_HEAD", "HR_TEAM"]);

// ─────────────────────────── ① 업무기록 작성 ───────────────────────────
interface WorklogInput {
  title: string;
  category: string;
  deptSpecific: boolean;
  start: string;            // yyyy-mm-dd
  end: string;              // yyyy-mm-dd (>= start)
  summary: string;
  evidenceType: string;
  evidenceDoc: string;
  kpiCode: string | null;   // 부서 KPI 코드(K_*) 또는 null
  mboGoal: string | null;   // 직접 입력한 MBO 목표(선택)
  collaboratorIds: number[];// 같은 부서 협업자 person_id
}

const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);

export async function createWorklog(personId: number, half: number, form: WorklogInput) {
  const s = await getSession();
  // 권한: 본인(STAFF)만.
  if (s.role !== "STAFF" || s.viewer !== personId) throw new Error("본인만 업무기록을 작성할 수 있습니다.");

  const db = getDb();
  const title = (form.title ?? "").trim();
  const start = form.start;
  if (!title || !start || Number.isNaN(dayMs(start))) throw new Error("제목과 시작일은 필수입니다.");
  const end = form.end && dayMs(form.end) >= dayMs(start) ? form.end : start;
  const month = Number(start.slice(5, 7));
  const durationDays = Math.max(1, Math.round((dayMs(end) - dayMs(start)) / 86400000) + 1);

  // 대상 직원 부서.
  const org = db.prepare(`SELECT org_id FROM dim_person WHERE person_id=?`).get(personId) as any;
  if (!org) throw new Error("직원을 찾을 수 없습니다.");
  const orgId = org.org_id as number;

  // 본인 정보.
  const selfRow = db.prepare(
    `SELECT p.name, sp.mgr_role role FROM dim_person p JOIN staff_profile sp ON sp.person_id=p.person_id WHERE p.person_id=?`
  ).get(personId) as any;
  const selfName = selfRow?.name ?? "본인";

  // 업무책임자: 같은 부서 부서장 > 팀장, 없으면 본인.
  const mgr = db.prepare(
    `SELECT p.person_id id, p.name, sp.mgr_role role
     FROM staff_profile sp JOIN dim_person p ON p.person_id=sp.person_id
     WHERE p.org_id=? AND sp.mgr_role IN ('DEPT_HEAD','TEAM_LEAD') AND p.person_id<>?
     ORDER BY CASE sp.mgr_role WHEN 'DEPT_HEAD' THEN 0 ELSE 1 END, p.person_id LIMIT 1`
  ).get(orgId, personId) as any;
  const owner = mgr
    ? { id: mgr.id as number, name: mgr.name as string, role: (mgr.role as string) ?? "SENIOR" }
    : { id: personId, name: selfName, role: (selfRow?.role as string) ?? "SENIOR" };

  // 업무수행자: 본인(self) + 같은 부서 협업자.
  const performers: { id: number; name: string; self: boolean }[] = [{ id: personId, name: selfName, self: true }];
  for (const cid of form.collaboratorIds ?? []) {
    if (cid === personId) continue;
    const c = db.prepare(`SELECT person_id id, name FROM dim_person WHERE person_id=? AND org_id=?`).get(cid, orgId) as any;
    if (c) performers.push({ id: c.id as number, name: c.name as string, self: false });
  }

  // 증빙 1건(유형 + 문서명).
  const evType = (form.evidenceType ?? "").trim();
  const evDoc = (form.evidenceDoc ?? "").trim();
  const evidences = evType || evDoc ? [{ type: evType || "증빙", doc: evDoc || title }] : [];

  // 연결 KPI(부서 KPI) 또는 직접 입력 MBO.
  let kpi: { kind: string; mboGoal: string | null; code: string | null; name: string | null } | null = null;
  const mboText = (form.mboGoal ?? "").trim();
  if (form.kpiCode) {
    const k = db.prepare(`SELECT name FROM dim_indicator WHERE indicator_id=? AND area='KPI'`).get(form.kpiCode) as any;
    if (k) kpi = mboText
      ? { kind: "MBO", mboGoal: mboText, code: form.kpiCode, name: k.name as string }
      : { kind: "KPI", mboGoal: null, code: form.kpiCode, name: k.name as string };
  } else if (mboText) {
    kpi = { kind: "MBO", mboGoal: mboText, code: null, name: null };
  }

  const category = (form.category ?? "").trim() || title;
  // worklog.ts:145-152 계약과 동일 스키마.
  const attrs = {
    date: start, month, summary: (form.summary ?? "").trim(), category, deptSpecific: !!form.deptSpecific,
    start, end, durationDays,
    evidences,
    ownerId: owner.id, ownerName: owner.name, ownerRole: owner.role, ownerRoleLabel: ROLE_LABEL[owner.role] ?? "책임자",
    performers,
    kpi,
  };

  withWrite(
    { role: s.role, viewer: s.viewer, userId: s.userId, impersonating: s.impersonating },
    (db) => {
      const aid = ((db.prepare(`SELECT COALESCE(MAX(activity_id),0) m FROM fact_activity`).get() as any).m as number) + 1;
      // term_id = 반기 period_id(직원 worklog 는 반기 귀속), date_basis='SELF_REPORT'(자기신고 anchor).
      db.prepare(
        `INSERT INTO fact_activity (activity_id,person_id,indicator_id,period_id,term_id,date_basis,activity_type,title,occurred_on,attributes,claim_status,evidence_url,source)
         VALUES (?,?,?,?,?,'SELF_REPORT', 'SELF_REPORT', ?, ?, ?, 'CLAIMED', NULL, '자기작성 업무일지')`
      ).run(aid, personId, "N01", half, half, title, start, JSON.stringify(attrs));
      return aid;
    },
    (aid) => ({ action: "CREATE_WORKLOG", targetTable: "fact_activity", targetId: aid }),
  );

  revalidatePath(`/staff/${personId}`);
  return { ok: true as const };
}

// ─────────────────────────── ② 평가 입력·저장 (A1 상태기계 수렴) ───────────────────────────
interface EvalPayload {
  personId: number;
  areas: Record<string, number>; // { WORK:.., ATTITUDE:.., JOB_COMP:.., LEADERSHIP:.., DEPT_SVC:.. }
  comment: string;
  /** 전이 액션(FIRST_EVAL·SECOND_EVAL·RETURN·NOTIFY·FINALIZE 등). 미지정=점수·코멘트만 저장(전이 없음). */
  action?: string;
  /** 동일 action 이 복수 to_status 로 분기할 때 명시(STAFF_EVAL 은 불필요하나 전방호환). */
  toStatus?: string;
  /** 반려(RETURN) 사유 코드(requires_reason_code 전이). */
  reasonCode?: string;
}

export async function saveEvaluation(evalId: number, payload: EvalPayload) {
  const s = await getSession();
  // 권한: 리뷰어 역할(팀장/부서장/처장/인사팀) + 대상 열람권한(canViewStaff) 재확인.
  if (!REVIEWER_ROLES.has(s.role)) throw new Error("평가 입력 권한이 없습니다.");
  const perm = canViewStaff(s, payload.personId);
  if (!perm.ok) throw new Error(perm.reason ?? "해당 직원을 평가할 권한이 없습니다.");

  const db = getDb();
  const comment = (payload.comment ?? "").trim();

  const evRow = db.prepare(`SELECT status FROM fact_evaluation WHERE eval_id=?`).get(evalId) as any;
  if (!evRow) throw new Error("평가 건을 찾을 수 없습니다.");

  const areaMaxOf = (area: string): number => {
    const r = db.prepare(
      `SELECT coef_value v FROM param_coefficient WHERE coef_group='staff_area_max' AND coef_key=? AND param_version_id=?`
    ).get(area, PV) as any;
    return (r?.v as number) ?? 15;
  };

  const result = withWrite(
    { role: s.role, viewer: s.viewer, userId: s.userId, impersonating: s.impersonating },
    (db) => {
      // 5영역 raw_score UPSERT (기존 유지). std·weighted 는 staff.ts 와 동일 방식 재계산.
      for (const area of AREAS) {
        const raw0 = Number(payload.areas?.[area]);
        if (!Number.isFinite(raw0)) continue;
        const existing = db.prepare(`SELECT benchmark, weight FROM fact_evaluation_area WHERE eval_id=? AND area=?`).get(evalId, area) as any;
        const benchmark = (existing?.benchmark as number) ?? areaMaxOf(area);
        const weight = (existing?.weight as number) ?? benchmark;
        const raw = Math.max(0, Math.min(benchmark, +raw0.toFixed(1)));
        const std = +((raw / benchmark) * 100).toFixed(1);
        const weighted = +(std * (weight / 90)).toFixed(1);
        if (existing) {
          db.prepare(`UPDATE fact_evaluation_area SET raw_score=?, std_score=?, weighted_score=? WHERE eval_id=? AND area=?`)
            .run(raw, std, weighted, evalId, area);
        } else {
          db.prepare(`INSERT INTO fact_evaluation_area (eval_id,area,raw_score,benchmark,std_score,weight,weighted_score) VALUES (?,?,?,?,?,?,?)`)
            .run(evalId, area, raw, benchmark, std, weight, weighted);
        }
      }
      // 평가자 코멘트 저장(상태 변경과 독립 — 점수 초안 저장 시에도 반영).
      db.prepare(`UPDATE fact_evaluation SET chair_comment=? WHERE eval_id=?`).run(comment, evalId);
      // 상태 전이(선택) — A1 상태기계 단일 진입점으로 수렴. 파손된 eval_step_log INSERT 제거.
      // status/current_step 갱신·wf_step_log 기록·가드는 applyTransitionInTx 가 담당.
      if (payload.action) {
        return applyTransitionInTx(db, s, {
          entityKind: "EVALUATION",
          entityId: evalId,
          action: payload.action,
          toStatus: payload.toStatus,
          comment,
          reasonCode: payload.reasonCode,
        });
      }
      return null;
    },
    { action: "SAVE_EVAL", targetTable: "fact_evaluation", targetId: evalId, detail: { action: payload.action ?? null } },
  );

  revalidatePath(`/staff/${payload.personId}`);
  return { ok: true as const, transition: result };
}

// ─────────────────────────── ③ 실적(업무일지) 반려 ───────────────────────────
export async function rejectActivity(activityId: number, reasonCode: string, comment: string) {
  const s = await getSession();
  // 권한: 리뷰어 역할 + 대상 열람권(canViewStaff).
  if (!REVIEWER_ROLES.has(s.role)) throw new Error("실적 반려 권한이 없습니다.");
  if (!(REASON_CODES as readonly string[]).includes(reasonCode)) throw new Error("유효한 반려 사유 코드가 아닙니다.");

  const db = getDb();
  const act = db.prepare(`SELECT person_id FROM fact_activity WHERE activity_id=?`).get(activityId) as any;
  if (!act) throw new Error("실적을 찾을 수 없습니다.");
  const perm = canViewStaff(s, act.person_id);
  if (!perm.ok) throw new Error(perm.reason ?? "해당 실적을 반려할 권한이 없습니다.");

  const uid = s.userId ?? resolveActorUserId(db, { role: s.role, viewer: s.viewer, userId: s.userId });
  const cm = (comment ?? "").trim();

  withWrite(
    { role: s.role, viewer: s.viewer, userId: s.userId, impersonating: s.impersonating },
    (db) => {
      db.prepare(
        `UPDATE fact_activity SET claim_status='REJECTED', reject_reason_code=?, reject_comment=?, rejected_by=?, rejected_at=? WHERE activity_id=?`
      ).run(reasonCode, cm || null, uid, asOfISO(), activityId);
    },
    { action: "REJECT_ACTIVITY", targetTable: "fact_activity", targetId: activityId, detail: { reasonCode } },
  );

  revalidatePath(`/staff/${act.person_id}`);
  return { ok: true as const };
}

// ─────────────────────────── ④ 워크플로 전이(교원·직원 공통) ───────────────────────────
// 워크플로 상세(app/workflow/[id])의 전이 버튼에서 호출. 전이 legality·가드·행위자 매칭은
// applyTransition(=applyTransitionInTx + withWrite 감사 STATUS_CHANGE) 가 단일 강제.
export async function applyEvalTransition(
  evalId: number,
  action: string,
  opts?: { toStatus?: string; comment?: string; reasonCode?: string },
) {
  const s = await getSession();
  const db = getDb();
  const ev = db.prepare(`SELECT person_id, cycle_id FROM fact_evaluation WHERE eval_id=?`).get(evalId) as any;
  if (!ev) throw new Error("평가 건을 찾을 수 없습니다.");
  // 열람권(canViewPerson: DEPT 서브트리·ASSIGNED 배정)으로 대상 접근 인가. 전이 역할 매칭은 상태기계가 강제.
  const perm = canViewPerson(s, ev.person_id);
  if (!perm.ok) throw new Error(perm.reason ?? "해당 평가 건 접근 권한이 없습니다.");

  const r = applyTransition(s, {
    entityKind: "EVALUATION",
    entityId: evalId,
    action,
    toStatus: opts?.toStatus,
    comment: opts?.comment,
    reasonCode: opts?.reasonCode,
  });

  revalidatePath(`/workflow/${evalId}`);
  revalidatePath(ev.cycle_id > 20000 ? `/staff/${ev.person_id}` : `/faculty/${ev.person_id}`);
  return { ok: true as const, transition: r };
}

// ─────────────────────────── ⑤ 수집(collection) claim·승격·반려 ───────────────────────────
// getSession + can()/본인 게이트. 실제 상태전이·감사·frozen 가드·R6 재집계는 collection.ts 가 단일 강제.

/** MATCHED 스테이징을 본인/HR 이 자기 실적으로 확정(CLAIMED). */
export async function claimActivity(stagingId: number) {
  const s = await getSession();
  const r = claimStaging(s, stagingId); // 권한(본인 OR ORG_ALL_READ) + withWrite(감사) 는 collection 이 강제
  revalidatePath(`/faculty/${r.personId}`);
  return { ok: true as const, personId: r.personId };
}

/** CLAIMED(사람)/MATCHED+autoPromotable(무인) 을 fact_activity + 상세 + 지표환산으로 승격. */
export async function promoteActivity(stagingId: number) {
  const s = await getSession();
  if (!can(s, "ORG_ALL_READ") && !can(s, "MANAGE_ASSIGNMENT")) throw new Error("승격 권한이 없습니다.");
  const r = promoteStaging(s, stagingId); // frozen 가드·중복승격 하드차단·R6 재집계는 collection 이 강제
  revalidatePath(`/faculty/${r.personId}`);
  return { ok: true as const, activityId: r.activityId, mode: r.mode };
}

/**
 * 승격된 실적(claim) 반려 — claim_status=REJECTED. DUPLICATE 사유면 같은 withWrite 에서
 * match_exclusion(DEDUP_KEY) 을 기억해 재수집 시 재부상을 차단한다(rejectActivity 확장).
 */
export async function rejectClaim(activityId: number, reasonCode: string, comment: string) {
  const s = await getSession();
  const db = getDb();
  const act = db.prepare(`SELECT person_id, dedup_key FROM fact_activity WHERE activity_id=?`).get(activityId) as any;
  if (!act) throw new Error("실적을 찾을 수 없습니다.");
  // 권한: 리뷰어 역할 + 대상 접근권(canViewPerson: DEPT 서브트리·ASSIGNED) 또는 전사(ORG_ALL_READ).
  const allowed = (REVIEWER_ROLES.has(s.role) && canViewPerson(s, act.person_id).ok) || can(s, "ORG_ALL_READ");
  if (!allowed) throw new Error("실적 반려 권한이 없습니다.");
  if (!(REASON_CODES as readonly string[]).includes(reasonCode)) throw new Error("유효한 반려 사유 코드가 아닙니다.");

  const uid = s.userId ?? resolveActorUserId(db, { role: s.role, viewer: s.viewer, userId: s.userId });
  const cm = (comment ?? "").trim();
  withWrite(
    { role: s.role, viewer: s.viewer, userId: s.userId, impersonating: s.impersonating },
    (db) => {
      db.prepare(
        `UPDATE fact_activity SET claim_status='REJECTED', reject_reason_code=?, reject_comment=?, rejected_by=?, rejected_at=? WHERE activity_id=?`
      ).run(reasonCode, cm || null, uid, asOfISO(), activityId);
      if (reasonCode === "DUPLICATE" && act.dedup_key)
        db.prepare(
          `INSERT OR IGNORE INTO match_exclusion (person_id, scope_kind, scope_value, reason_code, excluded_by) VALUES (?, 'DEDUP_KEY', ?, 'DUPLICATE', ?)`
        ).run(act.person_id, act.dedup_key, uid);
    },
    { action: "REJECT_CLAIM", targetTable: "fact_activity", targetId: activityId, detail: { reasonCode } },
  );

  revalidatePath(`/faculty/${act.person_id}`);
  return { ok: true as const };
}

// ─────────────────────────── ⑥ 정정요청(correction) 파일링·심의·적용 (A1 소급) ───────────────────────────
// 권한(본인/HR·심의역할)은 여기서, 상태전이 legality·가드·frozen 소급정책은 correction.ts/workflow.ts 가 단일 강제.

/** 정정요청 파일링(FILED) — 본인(viewer==subject) 또는 HR(ORG_ALL_READ). */
export async function fileCorrection(input: CorrectionInput) {
  const s = await getSession();
  const isSelf = s.viewer != null && s.viewer === input.subjectPersonId;
  if (!isSelf && !can(s, "ORG_ALL_READ")) throw new Error("정정요청 권한이 없습니다.");

  const r = withWrite(
    { role: s.role, viewer: s.viewer, userId: s.userId, impersonating: s.impersonating },
    (db) => fileCorrectionInTx(db, s, input),
    (res) => ({ action: "FILE_CORRECTION", targetTable: "fact_correction_request", targetId: res.correctionId, detail: { personId: res.personId, kind: input.requestKind } }),
  );

  revalidatePath(`/staff/${input.subjectPersonId}`);
  revalidatePath(`/faculty/${input.subjectPersonId}`);
  return { ok: true as const, correctionId: r.correctionId };
}

/** 정정요청 심의 전이(REVIEW/ACCEPT/REJECT) — HR_TEAM 또는 DEPT_CHAIR. 전이 legality·requires 는 상태기계가 강제. */
export async function decideCorrection(
  correctionId: number,
  action: string,
  opts?: { comment?: string; reasonCode?: string },
) {
  const s = await getSession();
  if (s.role !== "HR_TEAM" && s.role !== "DEPT_CHAIR") throw new Error("정정요청 심의 권한이 없습니다.");

  const r = applyTransition(s, {
    entityKind: "CORRECTION",
    entityId: correctionId,
    action,
    comment: opts?.comment,
    reasonCode: opts?.reasonCode,
  });

  revalidatePath(`/workflow/correction/${correctionId}`);
  return { ok: true as const, transition: r };
}

/** ACCEPTED 정정요청을 fact 에 반영(ADD/EDIT/REMOVE/FIELD_FIX) + ACCEPTED→APPLIED — HR(ORG_ALL_READ). */
export async function applyCorrection(correctionId: number) {
  const s = await getSession();
  if (!can(s, "ORG_ALL_READ")) throw new Error("정정 적용 권한이 없습니다.");

  const r = withWrite(
    { role: s.role, viewer: s.viewer, userId: s.userId, impersonating: s.impersonating },
    (db) => applyCorrectionInTx(db, s, correctionId),
    (res) => ({ action: "APPLY_CORRECTION", targetTable: "fact_correction_request", targetId: correctionId, detail: { personId: res.personId, appliedActivityId: res.appliedActivityId, mode: res.mode } }),
  );

  revalidatePath(`/staff/${r.personId}`);
  revalidatePath(`/faculty/${r.personId}`);
  return { ok: true as const, appliedActivityId: r.appliedActivityId, mode: r.mode };
}
