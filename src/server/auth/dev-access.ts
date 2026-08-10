import "server-only";

import { IS_EXPORT } from "@/lib/runtime";

/**
 * 비밀번호 없는 개발 편의 기능은 로컬 `next dev` 에서만 기본 허용한다.
 * 운영(`NODE_ENV=production`)에서는 정확히 "true"인 명시적 opt-in이 필요하다.
 * 정적 export에는 인증 서버가 없으므로 어떤 플래그 값에서도 허용하지 않는다.
 *
 * 주의: /login은 force-static이므로 운영 standalone에서 이 플래그를 사용할 때는
 * 빌드 시점과 실행 시점에 모두 같은 값을 제공해야 한다. server action은 실행
 * 시점에 다시 검사하므로 빌드 산출물만으로 우회할 수 없다.
 */
function localDevelopmentOrExplicit(flag: string | undefined): boolean {
  if (IS_EXPORT || flag === "false") return false;
  if (process.env.NODE_ENV === "development") return true;
  return flag === "true";
}

export function isDevLoginEnabled(): boolean {
  return localDevelopmentOrExplicit(process.env.KMP_ALLOW_DEV_LOGIN);
}

/** 레거시 자칭 역할 쿠키도 개발 편의 기능과 같은 fail-closed 규칙을 적용한다. */
export function isLegacyRoleCookieEnabled(): boolean {
  return localDevelopmentOrExplicit(process.env.KMP_ALLOW_LEGACY_ROLE_COOKIE);
}

export function requireDevLoginEnabled(): void {
  if (!isDevLoginEnabled()) {
    throw new Error("비밀번호 없는 개발용 로그인이 비활성화되어 있습니다.");
  }
}
