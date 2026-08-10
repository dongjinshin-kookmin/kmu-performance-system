import "server-only";
const MIN = 32;
export function sessionSecret(): string {
  const s = process.env.KMP_SESSION_SECRET;
  if (!s || s.length < MIN) throw new Error("KMP_SESSION_SECRET 미설정/취약(32자↑). 서버 부팅 불가 — 랜덤 생성 금지(D19).");
  return s;
}
