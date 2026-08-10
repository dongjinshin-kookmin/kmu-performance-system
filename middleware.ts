import { NextRequest, NextResponse } from "next/server";

/**
 * 경량 인증 보호막.
 *
 * ⚠️ Edge 런타임 제약: 이 파일과 그 import 그래프는 Edge 에서 실행된다.
 * better-sqlite3 · node:crypto · @/lib/db · @/server/auth/*(session/cookie 등) 같은
 * Node 전용 모듈을 절대 import하지 말 것 — 빌드/런타임 크래시로 이어진다.
 * next/server 만 사용한다.
 *
 * 운영은 kmp_sid 존재를 기본으로 요구하고, 실제 서명·만료·역할 검증은
 * Node 런타임의 세션 로더와 각 서버 액션이 다시 수행한다. 로컬 개발에서는
 * 역할 전환 데모를 위해 이 경량 리다이렉트만 생략한다.
 */
export function middleware(request: NextRequest) {
  const productionAuthRequired = process.env.NODE_ENV === "production" && process.env.KMP_REQUIRE_AUTH !== "false";
  if (productionAuthRequired && request.nextUrl.pathname !== "/login" && !request.cookies.get("kmp_sid")?.value) {
    const login = request.nextUrl.clone();
    login.pathname = "/login";
    login.search = "";
    return NextResponse.redirect(login);
  }
  return NextResponse.next();
}

// 정적 자산·이미지·파비콘을 제외한 경로에서만 실행한다.
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
