-- 006_harvest_staging.sql — 하베스터·스테이징 (Stage 3 수집 MOCK). 순수 DDL·행삽입 0·전부 IF NOT EXISTS.
-- 자동수집은 fact_activity·fact_indicator_score 에 절대 쓰지 않는다 → 신규 테이블(harvest_*·staging_*)에만 적재.
-- 매칭·claim·승격(007)은 다음 단계. match_status CHECK 는 007 계약(CLAIMED/PROMOTED)까지 미리 허용하되
--   006 은 전행 UNMATCHED·person_id NULL 로만 남긴다(006 은 상태전이·매칭을 하지 않음).
-- ⚠ 09 초안의 trg_activity_freeze_insert 트리거(is_retroactive/reg_domain 미존재 컬럼 참조)는 Stage 4 로 제외.
-- ⚠ harvest_source·indicator_source_map 운영행은 여기 넣지 않는다(dim_indicator FK — fresh 시 비어있음) → 전부 seed.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS harvest_source (
  source_key TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('EXTERNAL_API','INTERNAL_SYS','FILE','MOCK')),
  is_enabled INTEGER NOT NULL DEFAULT 0, has_credential INTEGER NOT NULL DEFAULT 0,
  disclosure_profile TEXT NOT NULL DEFAULT 'INSTITUTIONAL' CHECK (disclosure_profile IN ('INSTITUTIONAL','PUBLIC')),
  cursor_kind TEXT, cursor_value TEXT, quota_period TEXT, quota_limit INTEGER,
  quota_used INTEGER NOT NULL DEFAULT 0, quota_reset_at TEXT, rate_tps REAL, last_success_at TEXT, last_error TEXT);

CREATE TABLE IF NOT EXISTS harvest_job (
  job_id INTEGER PRIMARY KEY, source_key TEXT NOT NULL REFERENCES harvest_source(source_key),
  window_from TEXT, window_to TEXT, status TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING','SUCCESS','PARTIAL','FAILED')),
  fetched_n INTEGER NOT NULL DEFAULT 0, new_n INTEGER NOT NULL DEFAULT 0, dup_n INTEGER NOT NULL DEFAULT 0,
  resume_cursor TEXT, started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, ended_at TEXT, error_detail TEXT);
CREATE INDEX IF NOT EXISTS idx_harvest_job_source ON harvest_job(source_key, started_at);

CREATE TABLE IF NOT EXISTS harvest_raw (
  raw_id INTEGER PRIMARY KEY, source_key TEXT NOT NULL REFERENCES harvest_source(source_key),
  source_record_id TEXT NOT NULL, payload TEXT NOT NULL, payload_hash TEXT NOT NULL,
  fetched_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, job_id INTEGER REFERENCES harvest_job(job_id),
  UNIQUE (source_key, source_record_id, payload_hash));

CREATE TABLE IF NOT EXISTS staging_activity (
  staging_id INTEGER PRIMARY KEY, raw_id INTEGER NOT NULL REFERENCES harvest_raw(raw_id),
  source_key TEXT NOT NULL, source_record_id TEXT NOT NULL,
  indicator_id TEXT REFERENCES dim_indicator(indicator_id), person_id INTEGER REFERENCES dim_person(person_id),
  candidate_name TEXT, candidate_affil TEXT, proposed_attributes TEXT,
  dedup_key TEXT, dedup_key_kind TEXT, cluster_id INTEGER,
  match_status TEXT NOT NULL DEFAULT 'UNMATCHED' CHECK (match_status IN
    ('UNMATCHED','AMBIGUOUS','MATCHED','DUP_OF_EXISTING','CLAIMED','PROMOTED','EXCLUDED')),
  match_confidence REAL, match_features TEXT, field_conflicts TEXT,
  claimed_by INTEGER REFERENCES app_user(user_id), claimed_at TEXT,
  promoted_activity_id INTEGER REFERENCES fact_activity(activity_id), resolved_by INTEGER REFERENCES app_user(user_id),
  job_id INTEGER REFERENCES harvest_job(job_id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT,
  UNIQUE (source_key, source_record_id));
CREATE INDEX IF NOT EXISTS idx_staging_person ON staging_activity(person_id, match_status);
CREATE INDEX IF NOT EXISTS idx_staging_dedup ON staging_activity(dedup_key);
CREATE INDEX IF NOT EXISTS idx_staging_cluster ON staging_activity(cluster_id);
CREATE INDEX IF NOT EXISTS idx_staging_status ON staging_activity(match_status);

CREATE TABLE IF NOT EXISTS indicator_source_map (
  indicator_id TEXT NOT NULL REFERENCES dim_indicator(indicator_id), source_key TEXT NOT NULL REFERENCES harvest_source(source_key),
  role TEXT NOT NULL DEFAULT 'PRIMARY' CHECK (role IN ('PRIMARY','SECONDARY','VERIFY')),
  is_authoritative INTEGER NOT NULL DEFAULT 0, lag_months INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (indicator_id, source_key));
