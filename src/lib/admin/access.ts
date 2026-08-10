import "server-only";

import { cookies } from "next/headers";
import { getDb } from "@/lib/db";
import type { Session } from "@/lib/rbac";
import { COOKIE_NAME, verifyToken } from "@/server/auth/cookie";

export interface AdminAccessResult {
  ok: boolean;
  reason?: "NO_SIGNED_SESSION" | "SESSION_EXPIRED" | "ACCOUNT_INACTIVE" | "IMPERSONATING" | "ROLE_DENIED";
  session?: Session;
}

/**
 * 관리자 설정은 데모용 unsigned rbac 쿠키와 익명 HR fallback을 절대 허용하지 않는다.
 * 서명된 kmp_sid, 살아 있는 app_session, HR_TEAM 실역할, 비대리 상태를 모두 확인한다.
 */
export async function performanceAdminAccess(): Promise<AdminAccessResult> {
  const store = await cookies();
  const sid = verifyToken(store.get(COOKIE_NAME)?.value);
  if (!sid) return { ok: false, reason: "NO_SIGNED_SESSION" };

  const db = getDb();
  const sessionRow = db.prepare(
    `SELECT s.user_id AS userId, s.impersonated_person_id AS impersonatedPersonId,
            (s.revoked_at IS NULL AND datetime('now') < s.expires_at) AS live,
            u.is_active AS userActive
       FROM app_session s
       JOIN app_user u ON u.user_id=s.user_id
      WHERE s.session_id=?`,
  ).get(sid) as { userId: number; impersonatedPersonId: number | null; live: number; userActive: number } | undefined;

  if (!sessionRow?.live) return { ok: false, reason: "SESSION_EXPIRED" };
  if (sessionRow.userActive !== 1) return { ok: false, reason: "ACCOUNT_INACTIVE" };
  if (sessionRow.impersonatedPersonId != null) return { ok: false, reason: "IMPERSONATING" };

  const hasHrRole = db.prepare(
    `SELECT 1
       FROM user_role ur
       JOIN role r ON r.role_id=ur.role_id
       JOIN app_user u ON u.user_id=ur.user_id AND u.is_active=1
      WHERE ur.user_id=? AND r.role_code='HR_TEAM'
      LIMIT 1`,
  ).get(sessionRow.userId);
  if (!hasHrRole) return { ok: false, reason: "ROLE_DENIED" };

  return {
    ok: true,
    session: { role: "HR_TEAM", viewer: null, userId: sessionRow.userId, impersonating: null },
  };
}

export async function requirePerformanceAdmin(): Promise<Session> {
  const access = await performanceAdminAccess();
  if (!access.ok || !access.session) {
    const label: Record<string, string> = {
      NO_SIGNED_SESSION: "서명된 관리자 세션이 필요합니다.",
      SESSION_EXPIRED: "관리자 세션이 만료되었습니다.",
      ACCOUNT_INACTIVE: "비활성화된 계정은 관리자 설정에 접근할 수 없습니다.",
      IMPERSONATING: "대리보기 중에는 설정을 변경할 수 없습니다.",
      ROLE_DENIED: "성과설계 관리자 권한이 없습니다.",
    };
    throw new Error(label[access.reason ?? ""] ?? "관리자 접근이 거부되었습니다.");
  }
  return access.session;
}
