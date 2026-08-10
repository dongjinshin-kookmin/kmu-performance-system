/**
 * 수집 스테이징 시드 (Stage 3 수집 MOCK) — harvest_source/indicator_source_map 확정 + 러너 다회 호출.
 * seed.ts 에서 generateWorklog 다음·finalizeOrgRbac 앞에 삽입. 마스터 rng 미접촉(독립 Rng 주입).
 * ★러너는 fact_* 를 조회만 하고 신규 테이블(harvest_*·staging_*)에만 적재 → 교수/직원 40종 검증 비회귀.
 * ★staging 은 전행 UNMATCHED·person_id NULL(006 은 매칭/승격/claim 을 하지 않는다).
 */
import type BetterSqlite3 from "better-sqlite3";
import { Rng } from "../rng";
import { runHarvest, type RunHarvestResult } from "../../harvest/runner";

/** harvest_source 4행 + indicator_source_map. dim_indicator FK 대상이라 마이그레이션이 아닌 seed 에서 확정. */
export function seedHarvestSources(db: BetterSqlite3.Database): void {
  const insSrc = db.prepare(
    `INSERT OR IGNORE INTO harvest_source
       (source_key, kind, is_enabled, has_credential, disclosure_profile, quota_period, quota_limit, rate_tps)
     VALUES (?, 'MOCK', 1, ?, ?, 'DAY', ?, ?)`
  );
  insSrc.run("MOCK_KCI", 1, "INSTITUTIONAL", 100000, 5.0);
  insSrc.run("MOCK_OPENALEX", 0, "PUBLIC", 100000, 10.0); // has_credential=0(공개 API)
  // 나머지 인자 순서: source_key, has_credential, disclosure_profile, quota_limit, rate_tps
  insSrc.run("MOCK_NTIS", 1, "INSTITUTIONAL", 100000, 3.0);
  insSrc.run("MOCK_KIPRIS", 1, "INSTITUTIONAL", 100000, 2.0);

  const insMap = db.prepare(
    `INSERT OR IGNORE INTO indicator_source_map (indicator_id, source_key, role, is_authoritative, lag_months)
     VALUES (?,?,?,?,?)`
  );
  insMap.run("R01", "MOCK_KCI", "PRIMARY", 1, 0); // 논문 국내(KCI) — 정본
  insMap.run("R01", "MOCK_OPENALEX", "SECONDARY", 0, 1); // 논문 국제(OpenAlex) — 보조·1개월 지연
  insMap.run("R04", "MOCK_NTIS", "PRIMARY", 1, 0); // 연구비 — 정본
  insMap.run("I01", "MOCK_KIPRIS", "PRIMARY", 1, 0); // 특허 — 정본
}

export interface HarvestSeedReport {
  runs: { label: string; source: string; result: RunHarvestResult }[];
  stagingTotal: number;
  clusters: number;
  strongClusters: number; // 강키(DOI/IP_NO/PROJECT_NO/BIBLIO) size>=2 클러스터 수
  crossSourceClusters: number; // 2개 이상 소스가 얽힌 클러스터 수
  nonUnmatched: number; // 006 불변식: 0 이어야 함
  personNotNull: number; // 006 불변식: 0 이어야 함
  bySource: Record<string, number>;
}

/** 러너 다회 호출: KCI → OpenAlex(소스간 클러스터+신규) → NTIS → KIPRIS(PARTIAL) → KIPRIS(재개) → KCI(멱등). */
export function seedHarvest(db: BetterSqlite3.Database, rng: Rng): HarvestSeedReport {
  seedHarvestSources(db);
  const runs: HarvestSeedReport["runs"] = [];
  const run = (label: string, source: string, opts: { from: string | null; to: string | null; quotaOverride?: number; ignoreQuota?: boolean; sub: string }) => {
    const result = runHarvest(db, { sourceKey: source, from: opts.from, to: opts.to, quotaOverride: opts.quotaOverride, ignoreQuota: opts.ignoreQuota, rng: rng.derive(opts.sub) });
    runs.push({ label, source, result });
    return result;
  };

  run("KCI 2021-2025", "MOCK_KCI", { from: "2021-01-01", to: "2025-12-31", sub: "kci" });
  run("OpenAlex full(소스간클러스터+신규)", "MOCK_OPENALEX", { from: null, to: null, sub: "openalex" });
  run("NTIS full", "MOCK_NTIS", { from: null, to: null, sub: "ntis" });
  run("KIPRIS quota=20(PARTIAL)", "MOCK_KIPRIS", { from: null, to: null, quotaOverride: 20, sub: "kipris1" });
  run("KIPRIS resume(SUCCESS)", "MOCK_KIPRIS", { from: null, to: null, ignoreQuota: true, sub: "kipris2" });
  run("KCI full 재실행(멱등)", "MOCK_KCI", { from: null, to: null, sub: "kci-idem" });

  const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const stagingTotal = one(`SELECT COUNT(*) n FROM staging_activity`);
  const clusters = one(`SELECT COUNT(*) n FROM (SELECT cluster_id FROM staging_activity GROUP BY cluster_id)`);
  const strongClusters = one(
    `SELECT COUNT(*) n FROM (SELECT dedup_key FROM staging_activity
       WHERE dedup_key_kind IN ('DOI','IP_NO','PROJECT_NO','BIBLIO') GROUP BY dedup_key HAVING COUNT(*)>=2)`
  );
  const crossSourceClusters = one(
    `SELECT COUNT(*) n FROM (SELECT cluster_id FROM staging_activity WHERE cluster_id IS NOT NULL
       GROUP BY cluster_id HAVING COUNT(DISTINCT source_key)>=2)`
  );
  const nonUnmatched = one(`SELECT COUNT(*) n FROM staging_activity WHERE match_status<>'UNMATCHED'`);
  const personNotNull = one(`SELECT COUNT(*) n FROM staging_activity WHERE person_id IS NOT NULL`);
  const bySource: Record<string, number> = {};
  for (const r of db.prepare(`SELECT source_key s, COUNT(*) n FROM staging_activity GROUP BY source_key`).all() as { s: string; n: number }[])
    bySource[r.s] = r.n;

  return { runs, stagingTotal, clusters, strongClusters, crossSourceClusters, nonUnmatched, personNotNull, bySource };
}
