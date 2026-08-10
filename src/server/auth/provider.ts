import "server-only";
import { getDb } from "@/lib/db";
import type { RoleCode } from "@/lib/rbac";

/** 개발용 로그인 후보(대표 계정 1명 큐레이션 결과). */
export interface LoginCandidate {
  userId: number;
  label: string;
}

export interface SessionProvider {
  key: string;
  listLoginCandidates(): LoginCandidate[]; // Phase B에서 authenticate 추가
}

/**
 * 역할별 대표 계정 큐레이션 사양.
 * - 순서 고정(결정론) — 반환 배열 순서 = 이 순서.
 * - noun: 라벨 표기 명사(시스템계정은 그 자체가 표기).
 * - 직원 평가 제품에서 사용하는 기관·직원 역할만 제공한다.
 */
const CANDIDATE_SPEC: { role: RoleCode; noun: string; excludeRole?: RoleCode }[] = [
  { role: "HR_TEAM", noun: "인사팀" },
  { role: "PRESIDENT", noun: "총장" },
  { role: "TEAM_LEAD", noun: "팀장" },
  { role: "STAFF", noun: "직원" },
];

interface CandidateRow {
  userId: number;
  loginId: string;
  displayName: string | null;
  personName: string | null;
  orgName: string | null;
}

/** 지정 역할을 가진 활성 계정 중 user_id 최소값 1명을 결정론적으로 선정. */
function pickCandidate(
  db: ReturnType<typeof getDb>,
  role: RoleCode,
  excludeRole?: RoleCode,
): CandidateRow | undefined {
  const sql = `
    SELECT u.user_id     AS userId,
           u.login_id    AS loginId,
           u.display_name AS displayName,
           p.name        AS personName,
           o.name        AS orgName
    FROM user_role ur
    JOIN role r      ON r.role_id = ur.role_id AND r.role_code = ?
    JOIN app_user u  ON u.user_id = ur.user_id
    LEFT JOIN dim_person p ON p.person_id = u.person_id
    LEFT JOIN dim_org o    ON o.org_id = p.org_id
    WHERE u.is_active = 1
      ${excludeRole
        ? `AND NOT EXISTS (
             SELECT 1 FROM user_role ux
             JOIN role rx ON rx.role_id = ux.role_id
             WHERE ux.user_id = u.user_id AND rx.role_code = ?)`
        : ``}
    ORDER BY u.user_id ASC
    LIMIT 1`;
  const params = excludeRole ? [role, excludeRole] : [role];
  return db.prepare(sql).get(...params) as CandidateRow | undefined;
}

function toLabel(noun: string, row: CandidateRow): string {
  // 시스템계정(person 미연결): "인사팀 (hr_team)"
  if (!row.personName) return `${noun} (${row.loginId})`;
  // 실인원: "학과장 박건우 (국어국문학과)"
  return row.orgName ? `${noun} ${row.personName} (${row.orgName})` : `${noun} ${row.personName}`;
}

export const DevLoginProvider: SessionProvider = {
  key: "dev",
  listLoginCandidates(): LoginCandidate[] {
    const db = getDb();
    const out: LoginCandidate[] = [];
    for (const spec of CANDIDATE_SPEC) {
      const row = pickCandidate(db, spec.role, spec.excludeRole);
      if (row) out.push({ userId: row.userId, label: toLabel(spec.noun, row) });
    }
    return out;
  },
};
