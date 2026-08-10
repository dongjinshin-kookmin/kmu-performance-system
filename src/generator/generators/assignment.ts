/**
 * 평가자 배정 생성 (B2). 멱등·RNG 미사용(순수 upsert → 시드 스트림 불변).
 *   0) 처장/본부장 승격 + EVAL_COMMITTEE 단과대 scope 백필 (user_role upsert·신규 인물/점수 불변)
 *   1) STAFF: open 사이클의 각 직원 eval subject → resolveEvaluators → FIRST/SECOND upsert
 *   2) FACULTY: open 사이클 COMMITTEE 대상 → 동일 단과대 EVAL_COMMITTEE 위원 COMMITTEE 배정
 * upsertActive = INSERT … 부분유니크(subject,role_in_flow,cycle) 충돌 시 DO NOTHING.
 */
import type BetterSqlite3 from "better-sqlite3";
import { resolveEvaluators, type FlowRole, type Resolved } from "../../lib/assignment";

export interface AssignReport {
  promotedOffices: number;
  promotedHq: number;
  committeeScopeBackfilled: number;
  staffFirst: number;
  staffSecond: number;
  committee: number;
  basisDist: Record<string, number>;
}

export function generateAssignment(db: BetterSqlite3.Database, opts?: { verbose?: boolean }): AssignReport {
  const roleId = (code: string): number | null => {
    const r = db.prepare(`SELECT role_id FROM role WHERE role_code=?`).get(code) as { role_id: number } | undefined;
    return r?.role_id ?? null;
  };
  const officeHeadRid = roleId("OFFICE_HEAD");
  const hqHeadRid = roleId("HQ_HEAD");
  const committeeRid = roleId("EVAL_COMMITTEE");

  const insUserRole = db.prepare(
    `INSERT OR IGNORE INTO user_role (user_id, role_id, scope_org_id, assigned_period) VALUES (?, ?, ?, ?)`,
  );
  const setTeamLead = db.prepare(`UPDATE staff_profile SET is_team_lead=1 WHERE person_id=? AND is_team_lead=0`);

  const report: AssignReport = {
    promotedOffices: 0, promotedHq: 0, committeeScopeBackfilled: 0,
    staffFirst: 0, staffSecond: 0, committee: 0, basisDist: {},
  };
  const bump = (b: string) => { report.basisDist[b] = (report.basisDist[b] ?? 0) + 1; };

  // ─────────────── 0) 처장/본부장 승격 ───────────────
  // 각 처(OFFICE) 서브트리 최상위 GENERAL(grade_rank 최소, 동률 person_id) → OFFICE_HEAD + is_team_lead.
  const offices = db.prepare(`SELECT org_id FROM dim_org WHERE org_class='OFFICE' ORDER BY org_id`).all() as { org_id: number }[];
  const topGeneralInSubtree = db.prepare(
    `WITH RECURSIVE sub(org_id) AS (
        SELECT ? UNION ALL SELECT o.org_id FROM dim_org o JOIN sub ON o.parent_id=sub.org_id)
     SELECT p.person_id AS personId, u.user_id AS userId
       FROM staff_profile sp JOIN dim_person p ON p.person_id=sp.person_id
       JOIN dim_staff_grade dg ON dg.job_grade=sp.job_grade
       JOIN app_user u ON u.person_id=p.person_id AND u.is_active=1
      WHERE sp.job_family_top='GENERAL' AND p.org_id IN (SELECT org_id FROM sub)
      ORDER BY dg.grade_rank ASC, p.person_id ASC LIMIT 1`,
  );
  if (officeHeadRid != null) {
    for (const o of offices) {
      const top = topGeneralInSubtree.get(o.org_id) as { personId: number; userId: number } | undefined;
      if (!top) continue; // GENERAL 없음 → 처장 미승격(resolveEvaluators guard 가 총무처장으로 폴백)
      const info = insUserRole.run(top.userId, officeHeadRid, o.org_id, "2025");
      setTeamLead.run(top.personId);
      if (info.changes > 0) report.promotedOffices++;
    }
  }
  // 본부장 = 전체 최상위 GENERAL 1명 → HQ_HEAD(scope=HQ).
  const hq = db.prepare(`SELECT org_id FROM dim_org WHERE org_class='HQ' LIMIT 1`).get() as { org_id: number } | undefined;
  if (hqHeadRid != null && hq) {
    const topAll = db.prepare(
      `SELECT u.user_id AS userId FROM staff_profile sp JOIN dim_person p ON p.person_id=sp.person_id
         JOIN dim_staff_grade dg ON dg.job_grade=sp.job_grade JOIN app_user u ON u.person_id=p.person_id AND u.is_active=1
        WHERE sp.job_family_top='GENERAL' ORDER BY dg.grade_rank ASC, p.person_id ASC LIMIT 1`,
    ).get() as { userId: number } | undefined;
    if (topAll) {
      const info = insUserRole.run(topAll.userId, hqHeadRid, hq.org_id, "2025");
      if (info.changes > 0) report.promotedHq++;
    }
  }
  // EVAL_COMMITTEE scope_org_id(현 NULL) → 위원 소속 단과대(학과의 parent) 백필.
  if (committeeRid != null) {
    const rows = db.prepare(
      `SELECT ur.user_id AS userId, col.org_id AS collegeId
         FROM user_role ur JOIN app_user u ON u.user_id=ur.user_id JOIN dim_person p ON p.person_id=u.person_id
         JOIN dim_org o ON o.org_id=p.org_id JOIN dim_org col ON col.org_id=o.parent_id
        WHERE ur.role_id=? AND ur.scope_org_id IS NULL`,
    ).all(committeeRid) as { userId: number; collegeId: number }[];
    const updScope = db.prepare(`UPDATE user_role SET scope_org_id=? WHERE user_id=? AND role_id=? AND scope_org_id IS NULL`);
    for (const r of rows) {
      const info = updScope.run(r.collegeId, r.userId, committeeRid);
      if (info.changes > 0) report.committeeScopeBackfilled++;
    }
  }

  // ─────────────── upsert 준비 ───────────────
  const upsert = db.prepare(
    `INSERT INTO eval_assignment (cycle_id, term_id, subject_person_id, assignee_user_id, assignee_role_code, role_in_flow, assign_basis)
     VALUES (@cycle, NULL, @subject, @assignee, @roleCode, @roleInFlow, @basis)
     ON CONFLICT (subject_person_id, role_in_flow, cycle_id) WHERE valid_to IS NULL AND cycle_id IS NOT NULL DO NOTHING`,
  );
  const upsertActive = (cycle: number, subject: number, roleInFlow: FlowRole, r: Resolved): boolean => {
    const info = upsert.run({ cycle, subject, assignee: r.userId, roleCode: r.roleCode, roleInFlow, basis: r.basis });
    return info.changes > 0;
  };

  // ─────────────── 1) STAFF 1·2차 배정 ───────────────
  const staffCycles = db.prepare(`SELECT cycle_id FROM dim_cycle WHERE target_type='STAFF' AND status='OPEN' ORDER BY cycle_id`).all() as { cycle_id: number }[];
  for (const c of staffCycles) {
    const subjects = db.prepare(
      `SELECT e.person_id AS pid FROM fact_evaluation e JOIN dim_person p ON p.person_id=e.person_id
        WHERE e.cycle_id=? AND p.person_type='STAFF' ORDER BY e.person_id`,
    ).all(c.cycle_id) as { pid: number }[];
    for (const s of subjects) {
      const { first, second } = resolveEvaluators(db, s.pid);
      if (upsertActive(c.cycle_id, s.pid, "FIRST_EVALUATOR", first)) { report.staffFirst++; bump(first.basis); }
      if (upsertActive(c.cycle_id, s.pid, "SECOND_EVALUATOR", second)) { report.staffSecond++; bump(second.basis); }
    }
  }

  // ─────────────── 2) FACULTY COMMITTEE 배정 ───────────────
  // open FACULTY 사이클의 COMMITTEE 상태 대상 → 동일 단과대 소속 EVAL_COMMITTEE 위원 배정(basis MANUAL).
  if (committeeRid != null) {
    const facCycles = db.prepare(`SELECT cycle_id FROM dim_cycle WHERE target_type='FACULTY' AND status='OPEN' ORDER BY cycle_id`).all() as { cycle_id: number }[];
    const membersByCollege = db.prepare(
      `SELECT ur.user_id AS userId, u.person_id AS personId, ur.scope_org_id AS collegeId
         FROM user_role ur JOIN app_user u ON u.user_id=ur.user_id
        WHERE ur.role_id=? AND ur.scope_org_id IS NOT NULL`,
    ).all(committeeRid) as { userId: number; personId: number; collegeId: number }[];
    const byCollege = new Map<number, { userId: number; personId: number }[]>();
    for (const m of membersByCollege) {
      if (!byCollege.has(m.collegeId)) byCollege.set(m.collegeId, []);
      byCollege.get(m.collegeId)!.push({ userId: m.userId, personId: m.personId });
    }
    for (const c of facCycles) {
      const subjects = db.prepare(
        `SELECT e.person_id AS pid, col.org_id AS collegeId
           FROM fact_evaluation e JOIN dim_person p ON p.person_id=e.person_id
           JOIN dim_org o ON o.org_id=p.org_id JOIN dim_org col ON col.org_id=o.parent_id
          WHERE e.cycle_id=? AND e.status='COMMITTEE' AND p.person_type='FACULTY' ORDER BY e.person_id`,
      ).all(c.cycle_id) as { pid: number; collegeId: number }[];
      for (const s of subjects) {
        const members = byCollege.get(s.collegeId) ?? [];
        for (const m of members) {
          if (m.personId === s.pid) continue; // 자기제외(위원이 자기 단과대 COMMITTEE 대상인 경우)
          const r: Resolved = { userId: m.userId, roleCode: "EVAL_COMMITTEE", basis: "MANUAL" };
          // 부분유니크(subject,COMMITTEE,cycle) → 대상당 위원 1명. 성공 시 다음 대상으로.
          if (upsertActive(c.cycle_id, s.pid, "COMMITTEE", r)) { report.committee++; bump("MANUAL"); break; }
        }
      }
    }
  }

  if (opts?.verbose) {
    console.log(
      `[assign] 승격 처장 ${report.promotedOffices}·본부장 ${report.promotedHq}·위원scope ${report.committeeScopeBackfilled} · ` +
      `STAFF 1차 ${report.staffFirst}·2차 ${report.staffSecond} · COMMITTEE ${report.committee} · basis`, report.basisDist,
    );
  }
  return report;
}
