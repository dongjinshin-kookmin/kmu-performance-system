-- 009_param_gov_journal.sql — Stage 4-B1 파라미터 거버넌스·캘리브레이션 원장·저널 등급 마스터.
-- 규율: 트랜잭션문 금지(migrate.mjs 가 파일 전체를 BEGIN/COMMIT). CREATE TRIGGER 의 BEGIN…END 는 없음.
-- A(008) 계약: 008 뒤 · INSERT-only(가산 ALTER/CREATE) → 감사불변 트리거(UPDATE/DELETE 차단)와 무충돌.
-- 멱등: 신규 적용은 schema_migrations 원장 스킵으로 보장. IF NOT EXISTS/INSERT OR IGNORE 가드 사용.
PRAGMA foreign_keys = ON;

-- ── D22 param_version 거버넌스(DRAFT/ACTIVE/ARCHIVED) ──
ALTER TABLE param_version ADD COLUMN status TEXT NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE param_version ADD COLUMN derived_from INTEGER REFERENCES param_version(param_version_id);
ALTER TABLE param_version ADD COLUMN created_by INTEGER REFERENCES app_user(user_id);
ALTER TABLE param_version ADD COLUMN created_at TEXT;
ALTER TABLE param_version ADD COLUMN activated_at TEXT;
ALTER TABLE param_version ADD COLUMN archived_at TEXT;
ALTER TABLE param_version ADD COLUMN benchmark_stale INTEGER NOT NULL DEFAULT 0;

-- ── F5 benchmark origin + 캘리브레이션 원장 ──
ALTER TABLE param_benchmark ADD COLUMN origin TEXT NOT NULL DEFAULT 'CALIBRATED';
ALTER TABLE param_benchmark ADD COLUMN calibration_run_id INTEGER;
CREATE TABLE IF NOT EXISTS param_calibration_run (
  run_id INTEGER PRIMARY KEY, param_version_id INTEGER NOT NULL REFERENCES param_version(param_version_id),
  target_type TEXT NOT NULL DEFAULT 'FACULTY', target_mean REAL NOT NULL, achieved_mean REAL, scale_factor REAL,
  cohort_n INTEGER, run_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, note TEXT);
CREATE TABLE IF NOT EXISTS param_version_event (
  event_id INTEGER PRIMARY KEY, param_version_id INTEGER NOT NULL REFERENCES param_version(param_version_id),
  from_status TEXT, to_status TEXT NOT NULL, actor_user_id INTEGER REFERENCES app_user(user_id), reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

-- ── D24 저널 등급 마스터 ──
CREATE TABLE IF NOT EXISTS journal_metric (
  jm_id INTEGER PRIMARY KEY, master_version INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('JCR','SCOPUS_JM','KCI')),
  issn TEXT, journal_title TEXT NOT NULL, journal_norm TEXT NOT NULL, metric_year INTEGER NOT NULL, published_at TEXT,
  category TEXT, percentile REAL, if_value REAL, quartile TEXT, if_band TEXT,
  UNIQUE (master_version, source, issn, metric_year, category));
CREATE INDEX IF NOT EXISTS idx_jm_norm ON journal_metric(journal_norm, metric_year);
CREATE INDEX IF NOT EXISTS idx_jm_master ON journal_metric(master_version);
ALTER TABLE act_paper ADD COLUMN jm_id INTEGER REFERENCES journal_metric(jm_id);
ALTER TABLE act_paper ADD COLUMN journal_match TEXT;

INSERT OR IGNORE INTO system_setting (key,value,value_kind,is_unresolved,note) VALUES
  ('jcr_version_rule','PUB_YEAR_LATEST_AT_PUB','ENUM',1,'D24 게재연도 최신IF 유권해석 前 잠정'),
  ('journal_master_version','1','INT',0,'현행 저널마스터 버전');
