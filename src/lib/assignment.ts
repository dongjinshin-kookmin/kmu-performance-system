/**
 * 평가자 배정 계약 단일소스 (B2). 양 계층(생성기·RBAC·큐) 이 공유하는 순수 함수 모듈.
 *
 * ⚠️ server-only 금지·getDb 미의존: roles.ts→queries.ts→validate.ts(tsx) import 체인,
 *    generator(seed/backfill) import 체인이 모두 이 모듈을 지나므로 클라/서버 마커 없이
 *    db 를 인자로만 받는다(실질 server-only 성질은 better-sqlite3 의존이 보존).
 *
 * 위계 walk 규칙(자기제외·터미널 보장):
 *   team=org(subject); office=parent(team); hq=org_class 'HQ'(=66); 총무처=OFFICE·GENERAL_FIN(=905)
 *   step(node) → Resolved:
 *     본부장(HQ_HEAD)  → 총무처장(OFFICE_HEAD@905)         basis ESCALATED (터미널)
 *     처장(OFFICE_HEAD)→ 본부장(HQ_HEAD@66)               basis ESCALATED
 *     팀장/관리자       → 처장(OFFICE_HEAD@office)          basis DEPT_TYPE_FALLBACK
 *     팀원 + mgr        → 그 mgr(DEPT_HEAD 우선)            basis DEPT_HEAD|TEAM_LEAD
 *     팀원 - mgr        → 처장(OFFICE_HEAD@office)          basis DEPT_TYPE_FALLBACK
 *   guard: assignee_user≠subject·non-null; 아니면 총무처장→hr_team, basis ESCALATED
 *   first=step(subject); second=step(first가 가리키는 person)  // 한 단계 위
 */
import type BetterSqlite3 from "better-sqlite3";

export type FlowRole = "FIRST_EVALUATOR" | "SECOND_EVALUATOR" | "COMMITTEE";
export type AssignBasis = "TEAM_LEAD" | "DEPT_HEAD" | "DEPT_TYPE_FALLBACK" | "ESCALATED" | "MANUAL";
export interface Resolved { userId: number; roleCode: string; basis: AssignBasis; }

const MGR_ROLES = "('DEPT_HEAD','TEAM_LEAD')";

// ─────────────────────────── 조직/역할 조회 헬퍼 ───────────────────────────
function hqOrgId(db: BetterSqlite3.Database): number | null {
  const r = db.prepare(`SELECT org_id FROM dim_org WHERE org_class='HQ' LIMIT 1`).get() as { org_id: number } | undefined;
  return r?.org_id ?? null;
}
function generalFinOfficeId(db: BetterSqlite3.Database): number | null {
  const r = db.prepare(`SELECT org_id FROM dim_org WHERE org_class='OFFICE' AND dept_type='GENERAL_FIN' LIMIT 1`).get() as { org_id: number } | undefined;
  return r?.org_id ?? null;
}
function orgOf(db: BetterSqlite3.Database, personId: number): number | null {
  const r = db.prepare(`SELECT org_id FROM dim_person WHERE person_id=?`).get(personId) as { org_id: number } | undefined;
  return r?.org_id ?? null;
}
function parentOf(db: BetterSqlite3.Database, orgId: number): number | null {
  const r = db.prepare(`SELECT parent_id FROM dim_org WHERE org_id=?`).get(orgId) as { parent_id: number | null } | undefined;
  return r?.parent_id ?? null;
}
function userOfPerson(db: BetterSqlite3.Database, personId: number): number | null {
  const r = db.prepare(`SELECT user_id FROM app_user WHERE person_id=? AND is_active=1 ORDER BY user_id LIMIT 1`).get(personId) as { user_id: number } | undefined;
  return r?.user_id ?? null;
}
function personOfUser(db: BetterSqlite3.Database, userId: number): number | null {
  const r = db.prepare(`SELECT person_id FROM app_user WHERE user_id=?`).get(userId) as { person_id: number | null } | undefined;
  return r?.person_id ?? null;
}
function hrTeamUserId(db: BetterSqlite3.Database): number | null {
  const r = db.prepare(`SELECT user_id FROM app_user WHERE login_id='hr_team' LIMIT 1`).get() as { user_id: number } | undefined;
  return r?.user_id ?? null;
}
function personHasRole(db: BetterSqlite3.Database, personId: number, roleCode: string): boolean {
  return !!db.prepare(
    `SELECT 1 FROM user_role ur JOIN role r ON r.role_id=ur.role_id JOIN app_user u ON u.user_id=ur.user_id
      WHERE u.person_id=? AND r.role_code=? LIMIT 1`,
  ).get(personId, roleCode);
}
function isManagerPerson(db: BetterSqlite3.Database, personId: number): boolean {
  return !!db.prepare(`SELECT 1 FROM staff_profile WHERE person_id=? AND mgr_role IN ${MGR_ROLES} LIMIT 1`).get(personId);
}
/** orgId(팀) 내 관리자 1명(≠subject), DEPT_HEAD 우선. */
function mgrOf(db: BetterSqlite3.Database, orgId: number, excludePersonId: number): { userId: number; roleCode: string } | null {
  const r = db.prepare(
    `SELECT u.user_id AS userId, sp.mgr_role AS roleCode
       FROM staff_profile sp JOIN dim_person p ON p.person_id=sp.person_id JOIN app_user u ON u.person_id=p.person_id AND u.is_active=1
      WHERE p.org_id=? AND sp.mgr_role IN ${MGR_ROLES} AND p.person_id<>?
      ORDER BY CASE sp.mgr_role WHEN 'DEPT_HEAD' THEN 0 ELSE 1 END, p.person_id LIMIT 1`,
  ).get(orgId, excludePersonId) as { userId: number; roleCode: string } | undefined;
  return r ?? null;
}
/** roleCode 를 scope_org_id=orgId 로 보유한 head 인물의 app_user. */
function headOf(db: BetterSqlite3.Database, roleCode: string, orgId: number): { userId: number } | null {
  const r = db.prepare(
    `SELECT u.user_id AS userId FROM user_role ur JOIN role r ON r.role_id=ur.role_id JOIN app_user u ON u.user_id=ur.user_id
      WHERE r.role_code=? AND ur.scope_org_id=? AND u.is_active=1 ORDER BY u.user_id LIMIT 1`,
  ).get(roleCode, orgId) as { userId: number } | undefined;
  return r ?? null;
}

// ─────────────────────────── walk ───────────────────────────
type Raw = { userId: number | null; roleCode: string; basis: AssignBasis } | null;

/** raw 를 guard(자기제외·터미널): 총무처장 → hr_team 폴백. */
function guard(db: BetterSqlite3.Database, raw: Raw, subjectUserId: number | null): Resolved {
  if (raw && raw.userId != null && raw.userId !== subjectUserId) {
    return { userId: raw.userId, roleCode: raw.roleCode, basis: raw.basis };
  }
  const off905 = generalFinOfficeId(db);
  const h = off905 != null ? headOf(db, "OFFICE_HEAD", off905) : null;
  if (h && h.userId !== subjectUserId) return { userId: h.userId, roleCode: "OFFICE_HEAD", basis: "ESCALATED" };
  const hr = hrTeamUserId(db);
  return { userId: hr ?? -1, roleCode: "HR_TEAM", basis: "ESCALATED" };
}

/** node 인물의 평가자 1단계 해소(guard 포함). subjectPersonId 는 자기제외 기준. */
function stepResolve(db: BetterSqlite3.Database, nodePersonId: number, subjectPersonId: number): Resolved {
  const subjectUserId = userOfPerson(db, subjectPersonId);
  let raw: Raw = null;

  if (personHasRole(db, nodePersonId, "HQ_HEAD")) {
    // 본부장 → 총무처장(터미널)
    const off905 = generalFinOfficeId(db);
    const h = off905 != null ? headOf(db, "OFFICE_HEAD", off905) : null;
    raw = h ? { userId: h.userId, roleCode: "OFFICE_HEAD", basis: "ESCALATED" } : null;
  } else if (personHasRole(db, nodePersonId, "OFFICE_HEAD")) {
    // 처장 → 본부장
    const hq = hqOrgId(db);
    const h = hq != null ? headOf(db, "HQ_HEAD", hq) : null;
    raw = h ? { userId: h.userId, roleCode: "HQ_HEAD", basis: "ESCALATED" } : null;
  } else {
    const team = orgOf(db, nodePersonId);
    const office = team != null ? parentOf(db, team) : null;
    if (isManagerPerson(db, nodePersonId)) {
      // 팀장/관리자 → 처장
      const h = office != null ? headOf(db, "OFFICE_HEAD", office) : null;
      raw = h ? { userId: h.userId, roleCode: "OFFICE_HEAD", basis: "DEPT_TYPE_FALLBACK" } : null;
    } else {
      // 팀원: 팀 내 mgr → 없으면 처장
      const m = team != null ? mgrOf(db, team, subjectPersonId) : null;
      if (m) {
        raw = { userId: m.userId, roleCode: m.roleCode, basis: m.roleCode === "DEPT_HEAD" ? "DEPT_HEAD" : "TEAM_LEAD" };
      } else {
        const h = office != null ? headOf(db, "OFFICE_HEAD", office) : null;
        raw = h ? { userId: h.userId, roleCode: "OFFICE_HEAD", basis: "DEPT_TYPE_FALLBACK" } : null;
      }
    }
  }
  return guard(db, raw, subjectUserId);
}

/** subject 의 1·2차 평가자. first=step(subject); second=step(first가 가리키는 person). */
export function resolveEvaluators(db: BetterSqlite3.Database, subjectPersonId: number): { first: Resolved; second: Resolved } {
  const first = stepResolve(db, subjectPersonId, subjectPersonId);
  const firstPerson = personOfUser(db, first.userId);
  const second = firstPerson != null
    ? stepResolve(db, firstPerson, subjectPersonId)
    : guard(db, null, userOfPerson(db, subjectPersonId)); // 시스템계정(총무처장/hr) 은 위계 walk 불가 → 폴백
  return { first, second };
}

// ─────────────────────────── 판정·집계 ───────────────────────────

/**
 * actor 가 subject 의 배정 평가자인가 = eval_assignment 활성행 EXISTS.
 * roleInFlow=null → 흐름역할 무관, cycleId=null → 사이클 무관 매칭.
 * eval_assignment 부재/0행 → false(가드 lenient 처리는 워크플로 담당 몫).
 */
export function isAssignedEvaluator(
  db: BetterSqlite3.Database,
  subjectPersonId: number,
  roleInFlow: FlowRole | null,
  actorUserId: number,
  cycleId: number | null,
): boolean {
  if (actorUserId == null || subjectPersonId == null) return false;
  let sql = `SELECT 1 FROM eval_assignment WHERE subject_person_id=? AND assignee_user_id=? AND valid_to IS NULL`;
  const args: (number | string)[] = [subjectPersonId, actorUserId];
  if (roleInFlow != null) { sql += ` AND role_in_flow=?`; args.push(roleInFlow); }
  if (cycleId != null) { sql += ` AND (cycle_id=? OR cycle_id IS NULL)`; args.push(cycleId); }
  sql += ` LIMIT 1`;
  try {
    return !!db.prepare(sql).get(...args);
  } catch {
    return false; // eval_assignment 테이블 부재 등
  }
}

/** cycleId 의 STAFF 대상 중 활성 FIRST_EVALUATOR 배정이 없는 대상 수. */
export function countUnassigned(db: BetterSqlite3.Database, cycleId: number): number {
  try {
    const r = db.prepare(
      `SELECT COUNT(*) n FROM fact_evaluation e JOIN dim_person p ON p.person_id=e.person_id
        WHERE e.cycle_id=? AND p.person_type='STAFF'
          AND NOT EXISTS (SELECT 1 FROM eval_assignment ea
             WHERE ea.subject_person_id=e.person_id AND ea.role_in_flow='FIRST_EVALUATOR'
               AND ea.valid_to IS NULL AND ea.cycle_id=e.cycle_id)`,
    ).get(cycleId) as { n: number };
    return r.n;
  } catch {
    // eval_assignment 부재 → 전 대상 미배정으로 간주.
    const r = db.prepare(
      `SELECT COUNT(*) n FROM fact_evaluation e JOIN dim_person p ON p.person_id=e.person_id
        WHERE e.cycle_id=? AND p.person_type='STAFF'`,
    ).get(cycleId) as { n: number };
    return r.n;
  }
}

/** cycleId 전 STAFF 대상이 FIRST_EVALUATOR 배정 완료인가. */
export function guardAllAssigned(db: BetterSqlite3.Database, cycleId: number): boolean {
  return countUnassigned(db, cycleId) === 0;
}
