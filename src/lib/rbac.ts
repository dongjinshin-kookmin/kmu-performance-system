import { IS_EXPORT } from "./runtime";

export type RoleCode =
  | "FACULTY" | "DEPT_CHAIR" | "EVAL_COMMITTEE" | "HR_TEAM" | "PRESIDENT"
  | "STAFF" | "TEAM_LEAD" | "DEPT_HEAD" | "OFFICE_HEAD" | "HQ_HEAD"
  | "PUBLIC_DEMO";

export type Scope = "SELF" | "DEPT" | "ASSIGNED" | "ORG_ALL";

export interface RoleDef {
  code: RoleCode;
  name: string;
  scope: Scope;
  desc: string;
  /** 개인 원점수(raw)·실명 열람 가능 여부 */
  seeIndividualRaw: boolean;
  landing: (viewer: number | null) => string;
  needsViewer: boolean; // 특정 인물/학과 선택 필요
}

export const ROLES: Record<RoleCode, RoleDef> = {
  FACULTY: {
    code: "FACULTY", name: "교수 (본인)", scope: "SELF",
    desc: "본인 성과카드·워크플로만 열람", seeIndividualRaw: true, needsViewer: true,
    landing: (v) => (v ? `/faculty/${v}` : "/dashboard"),
  },
  DEPT_CHAIR: {
    code: "DEPT_CHAIR", name: "학과장", scope: "DEPT",
    desc: "소속 학과 교원·비교뷰 열람", seeIndividualRaw: true, needsViewer: true,
    landing: () => "/departments",
  },
  EVAL_COMMITTEE: {
    code: "EVAL_COMMITTEE", name: "평가위원", scope: "ASSIGNED",
    desc: "배정된 평가 건 심의(정량 확정·정성)", seeIndividualRaw: true, needsViewer: false,
    landing: () => "/workflow",
  },
  HR_TEAM: {
    code: "HR_TEAM", name: "인사팀", scope: "ORG_ALL",
    desc: "전사 개인·집계·캘리브레이션", seeIndividualRaw: true, needsViewer: false,
    landing: () => "/units",
  },
  PRESIDENT: {
    code: "PRESIDENT", name: "총장 / 기획처", scope: "ORG_ALL",
    desc: "집계·백분위만 (개인 raw 비노출, n<5 마스킹)", seeIndividualRaw: false, needsViewer: false,
    landing: () => "/units",
  },
  STAFF: {
    code: "STAFF", name: "직원 (본인)", scope: "SELF",
    desc: "본인 반기 성과카드만 열람", seeIndividualRaw: true, needsViewer: true,
    landing: (v) => (v ? `/staff/${v}` : "/units"),
  },
  TEAM_LEAD: {
    code: "TEAM_LEAD", name: "팀장", scope: "DEPT",
    desc: "소속 부서 직원·부서 KPI 열람", seeIndividualRaw: true, needsViewer: true,
    landing: () => "/units",
  },
  DEPT_HEAD: {
    code: "DEPT_HEAD", name: "부서장", scope: "DEPT",
    desc: "소속 부서 성과·KPI 캐스케이딩", seeIndividualRaw: true, needsViewer: true,
    landing: () => "/units",
  },
  OFFICE_HEAD: {
    code: "OFFICE_HEAD", name: "처장", scope: "DEPT",
    desc: "소속 처(하위 팀 포함) 직원·부서 KPI 열람", seeIndividualRaw: true, needsViewer: true,
    landing: () => "/units",
  },
  HQ_HEAD: {
    code: "HQ_HEAD", name: "본부장(부총장)", scope: "ORG_ALL",
    desc: "대학본부 전체 성과·집계 열람", seeIndividualRaw: true, needsViewer: false,
    landing: () => "/units",
  },
  PUBLIC_DEMO: {
    code: "PUBLIC_DEMO", name: "공개 데모(비식별)", scope: "ORG_ALL",
    desc: "비식별 집계·백분위 데모 (개인 raw 비노출, PRESIDENT 마스킹 상속)", seeIndividualRaw: false, needsViewer: false,
    landing: () => "/units",
  },
};

export interface Session {
  role: RoleCode;
  viewer: number | null; // FACULTY/DEPT_CHAIR/EVAL_COMMITTEE 대표 인물 person_id
  /** Stage1 통합계층: 감사·쓰기 귀속용 app_user.user_id (익명/미매핑 시 null). */
  userId?: number | null;
  /** 대리(임퍼소네이션) 중이면 실행 주체 정보. 아니면 null/undefined. */
  impersonating?: { byUserId: number; baseRole: RoleCode } | null;
}

/** 서명 세션이 없거나 무효하면 최소권한 비식별 열람으로 낮춘다. */
export const DEFAULT_SESSION: Session = { role: "PUBLIC_DEMO", viewer: null };

/** 정적 export(서버 없음)용 고정 세션. Stage5: 비식별 공개 데모(PUBLIC_DEMO) — 개인 raw 차단·집계 마스킹(PRESIDENT 경로 상속). */
export const EXPORT_SESSION: Session = { role: "PUBLIC_DEMO", viewer: null };

/** 대리(임퍼소네이션) 허용 역할. */
export const IMPERSONATORS: ReadonlySet<RoleCode> = new Set<RoleCode>(["HR_TEAM"]);

export async function getSession(): Promise<Session> {
  // 정적 export(GitHub Pages)에서는 요청 쿠키를 읽을 수 없으므로 기본 세션(인사팀) 고정.
  if (IS_EXPORT) return EXPORT_SESSION;
  // DB/next/headers 는 통합계층에서만 동적 로드(클라 경계·정적 export 보존).
  const { resolveServerSession } = await import("@/server/auth/session");
  return resolveServerSession();
}

export const MASK_MIN = 5; // n<5 마스킹 기준

/** 등급(grade_rel 등) 공개 상태 = 통지 이후. 이 집합에 속하면 전원 공개. */
export const GRADE_DISCLOSED = new Set(["NOTIFIED", "APPEAL", "FINALIZED"]);
/**
 * 통지 前 등급(작업값) 열람 허용 역할 = SEE_PREDISCLOSURE_GRADE 권한 보유(등급 생성자).
 * module-level mutable: 정적 기본값은 HR_TEAM·EVAL_COMMITTEE(현행 하드코딩과 값 동일 → 검사 v 비회귀).
 * 서버 부팅 시 roles.ts:loadRoles 가 DB(role.permissions) 값으로 이 집합을 덮는다(db-free 유지 위해 rbac 는 상수만 보유).
 */
export const PREDISCLOSURE_ROLES: Set<RoleCode> = new Set<RoleCode>(["HR_TEAM", "EVAL_COMMITTEE"]);
/**
 * 상대등급(grade_rel/final/abs)은 코호트 상대등급이라 확정(통지) 전에는 본인·하위
 * 권한에게 노출 금지. 등급을 만드는 권한(PREDISCLOSURE_ROLES)만 통지 전 작업값을 열람.
 * 공개 상태(통지 이후)에서는 전원 열람.
 *
 * Stage2 layer_mode(dim_cycle) 가산:
 *  - REG_ONLY: 등급 계층이 비권위(정규평가만 권위). 통지 여부와 무관하게 등급 생성자(maker)만 열람.
 *  - REG_PLUS_GRADE: 기존 서술어 — 통지 이후 전원, 통지 전 등급 생성자만.
 * layerMode 기본값(REG_PLUS_GRADE)으로 미전달 콜사이트는 현행(B의 DB구동판)과 값 동일(검사 v 비회귀).
 */
export function gradeVisible(session: Session, status: string, layerMode: string = "REG_PLUS_GRADE"): boolean {
  const maker = PREDISCLOSURE_ROLES.has(session.role);      // B의 DB구동 set 유지
  if (layerMode === "REG_ONLY") return maker;               // 등급 비권위 → 생성자만
  if (GRADE_DISCLOSED.has(status)) return true;
  return maker;
}
