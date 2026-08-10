/**
 * 권한 캐논 단일소스 — 005_org_rbac_assignment.sql (E) 의 permissions JSON 과 1:1 동일해야 한다.
 * DB(role.permissions)·seed 백필·roles.ts loadRoles 검증이 모두 이 표를 기준으로 정합한다.
 * db-free·순수 상수(서버/클라/스크립트 어디서든 import 가능).
 */
export type PermCode =
  | "SEE_RAW"                  // 개인 원점수(raw)·실명 열람
  | "SEE_PREDISCLOSURE_GRADE"  // 통지 前 등급(작업값) 열람 = 등급 생성자
  | "IMPERSONATE"              // 대리(임퍼소네이션)
  | "ORG_ALL_READ"             // 전사 집계 열람
  | "EVAL_STAFF"               // 직원 평가 쓰기
  | "MANAGE_ASSIGNMENT";       // 평가자 배정 관리

export const ROLE_PERMISSIONS: Record<string, PermCode[]> = {
  FACULTY: ["SEE_RAW"],
  DEPT_CHAIR: ["SEE_RAW"],
  EVAL_COMMITTEE: ["SEE_RAW", "SEE_PREDISCLOSURE_GRADE"],
  HR_TEAM: ["SEE_RAW", "SEE_PREDISCLOSURE_GRADE", "IMPERSONATE", "ORG_ALL_READ", "EVAL_STAFF", "MANAGE_ASSIGNMENT"],
  PRESIDENT: ["ORG_ALL_READ"],
  STAFF: ["SEE_RAW"],
  TEAM_LEAD: ["SEE_RAW", "EVAL_STAFF"],
  DEPT_HEAD: ["SEE_RAW", "EVAL_STAFF"],
  OFFICE_HEAD: ["SEE_RAW", "EVAL_STAFF"],
  HQ_HEAD: ["SEE_RAW", "ORG_ALL_READ"],
  PUBLIC_DEMO: ["ORG_ALL_READ"],
};

/** 대상(orgId/subjectPersonId) 스코핑 없이 has() 만으로 판정하는 능력형 권한. 나머지(SEE_RAW/EVAL_STAFF)는 스코프 적용. */
export const CAPABILITY_ONLY: ReadonlySet<PermCode> = new Set<PermCode>([
  "SEE_PREDISCLOSURE_GRADE", "IMPERSONATE", "ORG_ALL_READ", "MANAGE_ASSIGNMENT",
]);
