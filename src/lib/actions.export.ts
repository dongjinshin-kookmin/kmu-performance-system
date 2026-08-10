/**
 * 정적 export(GitHub Pages) 전용 쓰기 액션 스텁 (Stage 5-B).
 *
 * ⚠️ 이 파일에는 의도적으로 `"use server"` 선언이 없다. 정적 export(output:'export')는
 * Server Actions 를 지원하지 않으므로, next.config 의 webpack alias/NormalModuleReplacementPlugin
 * 이 export 빌드에서만 `@/lib/actions` → 이 파일로 모듈을 치환한다(동적/standalone 빌드는 실모듈 사용).
 *
 * 실모듈(src/lib/actions.ts)의 10개 export 이름을 그대로 미러하되, 전부 순수 async 로
 * "쓰기 비활성" 에러를 던진다. 폼(EvalForm·WorkflowActions·ItemReject·WorklogForm)은
 * 이 호출을 try/catch 로 감싸 사용자에게 메시지를 표시한다.
 *
 * 서버 전용 import(db·rbac·next/cache 등) 금지 — 순수 async 스텁만 유지한다.
 * 타입 검사(tsc)는 alias 미적용이므로 컴포넌트는 실모듈 시그니처로 검증된다.
 */

const DISABLED = "정적 데모(GitHub Pages)에서는 쓰기가 비활성화되어 있습니다.";

export async function createWorklog(..._args: any[]): Promise<any> { throw new Error(DISABLED); }
export async function saveEvaluation(..._args: any[]): Promise<any> { throw new Error(DISABLED); }
export async function rejectActivity(..._args: any[]): Promise<any> { throw new Error(DISABLED); }
export async function applyEvalTransition(..._args: any[]): Promise<any> { throw new Error(DISABLED); }
export async function claimActivity(..._args: any[]): Promise<any> { throw new Error(DISABLED); }
export async function promoteActivity(..._args: any[]): Promise<any> { throw new Error(DISABLED); }
export async function rejectClaim(..._args: any[]): Promise<any> { throw new Error(DISABLED); }
export async function fileCorrection(..._args: any[]): Promise<any> { throw new Error(DISABLED); }
export async function decideCorrection(..._args: any[]): Promise<any> { throw new Error(DISABLED); }
export async function applyCorrection(..._args: any[]): Promise<any> { throw new Error(DISABLED); }
