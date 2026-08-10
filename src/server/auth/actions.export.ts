/**
 * 정적 export(GitHub Pages) 전용 인증 액션 스텁 (Stage 5-B).
 *
 * ⚠️ 의도적으로 `"use server"` 없음. next.config 의 alias/NormalModuleReplacementPlugin 이
 * export 빌드에서만 `@/server/auth/actions` → 이 파일로 치환한다(동적/standalone 은 실모듈).
 *
 * 실모듈(src/server/auth/actions.ts)의 4개 export 이름을 미러하되, 전부 no-op 이다.
 * RoleSwitcher 의 `<form action={logout}>`·`<form action={stopImpersonate}>` 와 impersonate
 * 호출부는 try/catch 가 없으므로 throw 대신 조용히 no-op 처리한다(정적 데모는 세션 전환 불가).
 * loginAs 는 app/login/page.tsx 가 export 모드에서 조기 반환(ExportLoginNotice)하므로 렌더되지 않는다.
 */

export async function loginAs(..._args: any[]): Promise<void> {}
export async function logout(..._args: any[]): Promise<void> {}
export async function impersonate(..._args: any[]): Promise<void> {}
export async function stopImpersonate(..._args: any[]): Promise<void> {}
