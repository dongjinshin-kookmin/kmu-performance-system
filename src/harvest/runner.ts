/**
 * 하베스트 러너 (Stage 3 수집 MOCK) — seed·CLI 공용.
 * ⚠ BEGIN 없음(순수 statement): seed 의 바깥 트랜잭션 / CLI 의 withWrite(BEGIN IMMEDIATE) 안에서 그대로 합성.
 * 파이프라인: job 개시 → adapter.fetch(예산=쿼터 잔여) → 각 record:
 *   harvest_raw INSERT OR IGNORE(payload_hash=sha256) → raw_id 확보 → normalize → computeDedupKey →
 *   staging_activity INSERT ON CONFLICT(source_key,source_record_id) DO UPDATE WHERE match_status='UNMATCHED'
 *     (007 이 해소한 행은 미변경) → cluster_id 재계산(dedup_key 그룹 MIN(staging_id), UNMATCHED만) →
 *   harvest_source 커서/quota_used 갱신 → harvest_job 마감(exhausted?SUCCESS:PARTIAL).
 * ★불변식: staging 은 전행 UNMATCHED·person_id NULL(006 은 매칭/승격/claim 을 하지 않는다).
 * 자동수집은 fact_activity·fact_indicator_score 에 절대 쓰지 않는다.
 */
import type BetterSqlite3 from "better-sqlite3";
import crypto from "node:crypto";
import { asOfISO } from "../lib/asof";
import { Rng } from "../generator/rng";
import { computeDedupKey } from "../core/dedup";
import { makeMockAdapters } from "./adapters/mock";
import { makeNormalizer } from "./normalizers";

export interface RunHarvestOpts {
  sourceKey: string;
  from: string | null;
  to: string | null;
  quotaOverride?: number;
  ignoreQuota?: boolean;
  rng: Rng;
}

export interface RunHarvestResult {
  jobId: number;
  fetched: number;
  inserted: number; // new_n: 신규 harvest_raw
  dup: number; // dup_n: UNIQUE 흡수(재수집)
  status: "SUCCESS" | "PARTIAL";
  resumeCursor: string | null;
}

const BIG = Number.MAX_SAFE_INTEGER;

const CLUSTER_SQL = `
  UPDATE staging_activity SET cluster_id = (
    SELECT MIN(s2.staging_id) FROM staging_activity s2
    WHERE s2.dedup_key = staging_activity.dedup_key AND s2.match_status='UNMATCHED')
  WHERE dedup_key IS NOT NULL AND match_status='UNMATCHED';
  UPDATE staging_activity SET cluster_id = staging_id
  WHERE dedup_key IS NULL AND match_status='UNMATCHED';`;

const sha256 = (t: string) => crypto.createHash("sha256").update(t, "utf8").digest("hex");

export function runHarvest(db: BetterSqlite3.Database, opts: RunHarvestOpts): RunHarvestResult {
  const { sourceKey, from, to } = opts;
  const src = db.prepare(`SELECT * FROM harvest_source WHERE source_key=?`).get(sourceKey) as
    | { quota_limit: number | null; quota_used: number; cursor_value: string | null }
    | undefined;
  if (!src) throw new Error(`[harvest] 알 수 없는 소스: ${sourceKey}`);

  const adapters = makeMockAdapters(db, opts.rng);
  const adapter = adapters[sourceKey];
  if (!adapter) throw new Error(`[harvest] 어댑터 없음: ${sourceKey}`);
  const normalizer = makeNormalizer(db);
  const now = asOfISO();

  const jobId = Number(
    db.prepare(
      `INSERT INTO harvest_job (source_key, window_from, window_to, status, started_at) VALUES (?,?,?,'RUNNING',?)`
    ).run(sourceKey, from, to, now).lastInsertRowid
  );

  // 예산(budget) = 쿼터 잔여. ignoreQuota → 무제한. quotaOverride → 이번 실행 한도 재정의.
  const effLimit = opts.ignoreQuota ? BIG : opts.quotaOverride ?? src.quota_limit ?? BIG;
  const budget = opts.ignoreQuota ? BIG : Math.max(0, effLimit - (src.quota_used ?? 0));
  const startCursor = src.cursor_value ?? null;

  const insRaw = db.prepare(
    `INSERT OR IGNORE INTO harvest_raw (source_key, source_record_id, payload, payload_hash, fetched_at, job_id)
     VALUES (?,?,?,?,?,?)`
  );
  const selRaw = db.prepare(
    `SELECT raw_id FROM harvest_raw WHERE source_key=? AND source_record_id=? AND payload_hash=?`
  );
  const insStaging = db.prepare(
    `INSERT INTO staging_activity
       (raw_id, source_key, source_record_id, indicator_id, candidate_name, candidate_affil,
        proposed_attributes, dedup_key, dedup_key_kind, job_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(source_key, source_record_id) DO UPDATE SET
       raw_id=excluded.raw_id, indicator_id=excluded.indicator_id, candidate_name=excluded.candidate_name,
       candidate_affil=excluded.candidate_affil, proposed_attributes=excluded.proposed_attributes,
       dedup_key=excluded.dedup_key, dedup_key_kind=excluded.dedup_key_kind, job_id=excluded.job_id,
       updated_at=excluded.created_at
     WHERE staging_activity.match_status='UNMATCHED'`
  );

  const fr = adapter.fetch({ from, to }, startCursor, budget);
  let fetched = 0, inserted = 0, dup = 0;

  for (const rec of fr.records) {
    fetched++;
    const payloadStr = JSON.stringify(rec.payload);
    const hash = sha256(`${sourceKey}|${rec.sourceRecordId}|${payloadStr}`);
    const rr = insRaw.run(sourceKey, rec.sourceRecordId, payloadStr, hash, now, jobId);
    if (rr.changes === 1) inserted++; else dup++;
    const rawId = (selRaw.get(sourceKey, rec.sourceRecordId, hash) as { raw_id: number }).raw_id;

    const nr = normalizer.normalize(sourceKey, rec);
    const dk = computeDedupKey(nr.attrs);
    insStaging.run(
      rawId, sourceKey, rec.sourceRecordId, nr.indicatorId, nr.candidateName, nr.candidateAffil,
      JSON.stringify(nr.attrs), dk?.key ?? null, dk?.kind ?? null, jobId, now
    );
  }

  // cluster_id 재계산(UNMATCHED만). 이번 소스 뿐 아니라 소스간 dedup_key 공유를 반영.
  db.exec(CLUSTER_SQL);

  // harvest_source 커서·쿼터 갱신
  if (fr.exhausted) {
    db.prepare(
      `UPDATE harvest_source SET cursor_kind='OFFSET', cursor_value=NULL, quota_used=quota_used+?,
         last_success_at=?, last_error=NULL WHERE source_key=?`
    ).run(fetched, now, sourceKey);
  } else {
    db.prepare(
      `UPDATE harvest_source SET cursor_kind='OFFSET', cursor_value=?, quota_used=quota_used+?,
         last_success_at=? WHERE source_key=?`
    ).run(fr.nextCursor, fetched, now, sourceKey);
  }

  const status: "SUCCESS" | "PARTIAL" = fr.exhausted ? "SUCCESS" : "PARTIAL";
  const resumeCursor = fr.exhausted ? null : fr.nextCursor;
  db.prepare(
    `UPDATE harvest_job SET status=?, fetched_n=?, new_n=?, dup_n=?, resume_cursor=?, ended_at=? WHERE job_id=?`
  ).run(status, fetched, inserted, dup, resumeCursor, now, jobId);

  return { jobId, fetched, inserted, dup, status, resumeCursor };
}
