export async function register() {
  if (process.env.GITHUB_PAGES === "true") return;       // 정적 export 빌드는 세션 불요
  const s = process.env.KMP_SESSION_SECRET;
  if (!s || s.length < 32) throw new Error("KMP_SESSION_SECRET 미설정 → 부팅 실패(D19)");
}
