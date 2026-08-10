import type { Metadata } from "next";
// 자체 호스팅 폰트(빌드 시 네트워크 불필요)
import "@fontsource/ibm-plex-sans-kr/400.css";
import "@fontsource/ibm-plex-sans-kr/500.css";
import "@fontsource/ibm-plex-sans-kr/600.css";
import "@fontsource/ibm-plex-sans-kr/700.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-mono/600.css";
import "./globals.css";
import { cookies } from "next/headers";
import { ThemeProvider } from "@/components/theme";
import { AppShell } from "@/components/AppShell";
import { getSession, ROLES, RoleCode, IMPERSONATORS } from "@/lib/rbac";
import { IS_EXPORT } from "@/lib/runtime";
import { staffRoleOptions, getViewer } from "@/lib/queries";
import { isLegacyRoleCookieEnabled } from "@/server/auth/dev-access";

export const metadata: Metadata = {
  title: "국민대학교 직원 성과관리시스템",
  description: "국민대학교 직원 성과평가·발전계획 KPI·성과보상 통합 관리 시스템",
};

const ICON: Record<RoleCode, string> = {
  PRESIDENT: "🏛️", HR_TEAM: "👥", FACULTY: "🎓", DEPT_CHAIR: "🏫", EVAL_COMMITTEE: "⚖️",
  STAFF: "🧑‍💼", TEAM_LEAD: "📋", DEPT_HEAD: "🗂️", OFFICE_HEAD: "🏢", HQ_HEAD: "🏛️",
  PUBLIC_DEMO: "🌐",
};
const KIND_COLOR: Record<RoleCode, string> = {
  FACULTY: "var(--area-R)", DEPT_CHAIR: "var(--area-R)", EVAL_COMMITTEE: "var(--area-R)",
  STAFF: "var(--area-I)", TEAM_LEAD: "var(--area-I)", DEPT_HEAD: "var(--area-I)",
  OFFICE_HEAD: "var(--area-I)", HQ_HEAD: "var(--accent)",
  HR_TEAM: "var(--accent)", PRESIDENT: "var(--accent)", PUBLIC_DEMO: "var(--accent)",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const s = await getSession();
  // A3: 마스킹(총장·기획처) 세션에서는 역할전환기/커맨드팔레트 직렬화 데이터에 실명·person_id·소속이
  // HTML 소스로 누출되지 않도록 인물 옵션 목록을 비운다. 총장은 개인 선택 드롭다운 자체가 없고,
  // 역할 버튼 전환은 이 배열과 무관하게 동작하므로 역할 전환 데모 기능은 그대로 유지된다.
  const masked = !ROLES[s.role].seeIndividualRaw;
  const { staff, leads, heads } = masked ? { staff: [], leads: [], heads: [] } : staffRoleOptions();
  // 직원 전용 제품 셸에는 교수 인물 목록을 직렬화하지 않는다. 기존 교수 데이터·라우트는 보존한다.
  const faculty: typeof staff = [];
  const chairs: typeof staff = [];
  const viewer = getViewer(s);
  const def = ROLES[s.role];
  const facultyKind = s.role === "FACULTY";
  const staffKind = s.role === "STAFF" || s.role === "TEAM_LEAD" || s.role === "DEPT_HEAD";
  const facultyLinkId = facultyKind && s.viewer ? s.viewer : faculty[0]?.id ?? 1;
  const staffLinkId = staffKind && s.viewer ? s.viewer : staff[0]?.id ?? 601;
  const viewerLabel = viewer
    ? `${viewer.dept} · ${viewer.name}${viewer.rank ? " " + viewer.rank : ""}`
    : def.scope === "ORG_ALL" ? "전사 열람 범위" : def.scope;

  // ─ B-3: 감사되는 대리보기 / 로그아웃 게이팅 플래그(서버 판정) ─
  // 정적 export 는 요청 쿠키가 없으므로 실세션 없음으로 취급(cookies() 호출도 생략).
  const hasSession = IS_EXPORT ? false : (await cookies()).get("kmp_sid") != null; // = COOKIE_NAME(src/server/auth/cookie.ts)
  const baseRole = s.impersonating?.baseRole ?? s.role;
  // 실세션 + base role ∈ IMPERSONATORS 일 때만 감사되는 impersonate 를 노출(그 외엔 setImpersonation 이 throw).
  const canImpersonate = hasSession && IMPERSONATORS.has(baseRole);
  // 레거시 즉시전환(rbac 쿠키)은 실세션(kmp_sid)이 있으면 resolveServerSession 에서 무시되므로
  // 미로그인 상태에서만 유효하다. 개발은 기본 허용, 운영은 KMP_ALLOW_LEGACY_ROLE_COOKIE=true가
  // 명시된 경우에만 허용하는 fail-closed 정책이다.
  const allowLegacy = !hasSession && isLegacyRoleCookieEnabled();
  const impersonatorLabel = s.impersonating ? ROLES[s.impersonating.baseRole].name : null;

  const sidebar = {
    role: s.role, viewer: s.viewer, roleName: def.name, roleIcon: ICON[s.role], roleColor: KIND_COLOR[s.role],
    roleDesc: def.desc, viewerLabel, faculty, chairs, staff, leads, heads, facultyLinkId, staffLinkId,
    canImpersonate, allowLegacy, hasSession, impersonatorLabel,
  };

  return (
    <html lang="ko" suppressHydrationWarning>
      <body>
        <ThemeProvider>
          <AppShell sidebar={sidebar}>{children}</AppShell>
        </ThemeProvider>
      </body>
    </html>
  );
}
