/**
 * 하베스트 CLI (Stage 3 수집 MOCK). 증분 수집 + 감사 1행.
 * 사용: npm run harvest -- --source=MOCK_KCI [--from=2021-01-01] [--to=2025-12-31] [--quota=20] [--ignore-quota] [--seed=...]
 * withWrite(HR_TEAM) 단일 쓰기 진입점으로 runHarvest 를 감싸 D20 집계요약 감사(HARVEST_INGEST) 1행을 남긴다.
 * DB 경로는 src/lib/db.ts(getDb)의 process.cwd()/data/kmu.db — 사본 검증 시 사본 디렉터리에서 실행할 것.
 */
import { withWrite } from "../lib/tx";
import { Rng } from "../generator/rng";
import { runHarvest } from "./runner";

function arg(name: string): string | undefined {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.split("=").slice(1).join("=") : undefined;
}
function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

function main() {
  const source = arg("source");
  if (!source) {
    console.error("[harvest] --source=<MOCK_KCI|MOCK_OPENALEX|MOCK_NTIS|MOCK_KIPRIS> 필수");
    process.exit(1);
  }
  const from = arg("from") ?? null;
  const to = arg("to") ?? null;
  const quotaStr = arg("quota");
  const quotaOverride = quotaStr != null ? parseInt(quotaStr, 10) : undefined;
  const ignoreQuota = flag("ignore-quota");
  const seed = arg("seed") ?? `cli::${source}`;
  const rng = new Rng(seed);

  const r = withWrite(
    { role: "HR_TEAM", viewer: null },
    (db) => runHarvest(db, { sourceKey: source, from, to, quotaOverride, ignoreQuota, rng }),
    (result) => ({
      action: "HARVEST_INGEST",
      targetTable: "staging_activity",
      detail: {
        source, fetched: result.fetched, new: result.inserted, dup: result.dup,
        status: result.status, jobId: result.jobId, resumeCursor: result.resumeCursor,
      },
    })
  );

  console.log(
    `[harvest] ${source} job#${r.jobId} — fetched ${r.fetched} / new ${r.inserted} / dup ${r.dup} / ${r.status}` +
      (r.resumeCursor ? ` (resume=${r.resumeCursor})` : "")
  );
}

main();
