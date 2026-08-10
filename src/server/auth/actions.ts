"use server";

import { redirect } from "next/navigation";
import { getSession, IMPERSONATORS, ROLES, type RoleCode } from "@/lib/rbac";
import { createSession, destroySession, setImpersonation } from "@/server/auth/session";
import { requireDevLoginEnabled } from "@/server/auth/dev-access";

/**
 * 통합 인증 서버액션(B-3). 전부 server action 컨텍스트에서만 동작한다
 * (session.ts 의 쿠키 set/delete·app_session 쓰기가 server action/route 전용).
 */

/** 개발용 로그인: 세션 생성(감사=LOGIN) 후 홈으로 이동. */
export async function loginAs(userId: number): Promise<void> {
  requireDevLoginEnabled();
  await createSession(userId);
  redirect("/");
}

/** 로그아웃: 세션 폐기(감사=LOGOUT) 후 로그인 페이지로 이동. */
export async function logout(): Promise<void> {
  await destroySession();
  redirect("/login");
}

/**
 * 대리보기 시작. 호출자 base role(대리 중이면 원행위자 baseRole, 아니면 현재 role)이
 * 대리 권한자(IMPERSONATORS=HR_TEAM)인지 1차 검증한 뒤에만 setImpersonation 위임.
 * setImpersonation 도 세션 실주체 기준으로 2중 검증하지만, UI 노출과 무관하게
 * 여기서 먼저 차단해 감사 이벤트조차 발생하지 않게 한다.
 */
export async function impersonate(personId: number, role: string): Promise<void> {
  const session = await getSession();
  const baseRole = session.impersonating?.baseRole ?? session.role;
  if (!IMPERSONATORS.has(baseRole)) throw new Error("대리 권한이 없습니다.");
  const targetRole: RoleCode | null = role in ROLES ? (role as RoleCode) : null;
  await setImpersonation(personId, targetRole);
}

/** 대리보기 종료(감사=STOP_IMPERSONATION). */
export async function stopImpersonate(): Promise<void> {
  await setImpersonation(null, null);
}
