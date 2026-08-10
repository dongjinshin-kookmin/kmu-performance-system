-- 002_timeaxis.sql — term_id/date_basis · as-of 운영행 (Stage 1). 양경로(빈스키마/기존DB) 성립·멱등.
PRAGMA foreign_keys = ON;
-- (A) 가산 컬럼
ALTER TABLE fact_activity ADD COLUMN term_id INTEGER REFERENCES dim_period(period_id);
ALTER TABLE fact_activity ADD COLUMN date_basis TEXT;
ALTER TABLE dim_cycle ADD COLUMN layer_mode TEXT NOT NULL DEFAULT 'REG_ONLY';
CREATE INDEX IF NOT EXISTS idx_activity_term ON fact_activity(term_id);
CREATE INDEX IF NOT EXISTS idx_activity_person_term ON fact_activity(person_id, term_id);
-- (B) 신규 테이블
CREATE TABLE IF NOT EXISTS system_setting (
  key TEXT PRIMARY KEY, value TEXT, value_kind TEXT NOT NULL DEFAULT 'STRING',
  is_unresolved INTEGER NOT NULL DEFAULT 0, note TEXT,
  updated_by INTEGER REFERENCES app_user(user_id), updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS term_window (
  term_id INTEGER NOT NULL REFERENCES dim_period(period_id),
  target_type TEXT NOT NULL CHECK (target_type IN ('FACULTY','STAFF')),
  wf_key TEXT NOT NULL, wf_version INTEGER NOT NULL,
  input_open_at TEXT, input_close_at TEXT, attest_due_at TEXT,
  status TEXT NOT NULL DEFAULT 'PLANNED', closed_at TEXT, closed_by INTEGER REFERENCES app_user(user_id),
  PRIMARY KEY (term_id, target_type));
CREATE TABLE IF NOT EXISTS fact_term_attestation (
  attest_id INTEGER PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES dim_person(person_id),
  term_id INTEGER NOT NULL REFERENCES dim_period(period_id),
  status TEXT NOT NULL DEFAULT 'OPEN', current_step INTEGER NOT NULL DEFAULT 1,
  activity_digest TEXT, submitted_at TEXT, frozen_at TEXT,
  chair_user_id INTEGER REFERENCES app_user(user_id), dean_user_id INTEGER REFERENCES app_user(user_id),
  UNIQUE (person_id, term_id));
CREATE INDEX IF NOT EXISTS idx_attest_term ON fact_term_attestation(term_id, status);
-- (C) 경계 period (FK 대상 선삽입)
INSERT OR IGNORE INTO dim_period (period_id,year,half,semester,label) VALUES
  (20202,2020,2,2,'2020-2학기'),(2026,2026,NULL,NULL,'2026'),
  (20261,2026,1,1,'2026-1학기'),(20262,2026,2,2,'2026-2학기');
-- (D) 운영 설정 (U3 미결 플래그 포함, 기본 PUBLISHED)
INSERT OR IGNORE INTO system_setting (key,value,value_kind,is_unresolved,note) VALUES
  ('as_of_override', NULL, 'DATE', 0, '비면 서버시계. getAsOf() 단일 진입'),
  ('paper_term_basis','PUBLISHED','STRING',1,'U3 논문 학기귀속 기준일 미결(게재확정 기본)');
-- (E) 백필 (기존데이터만, IS NULL 가드=멱등)
UPDATE fact_activity SET term_id = CASE
    WHEN CAST(substr(occurred_on,6,2) AS INTEGER) BETWEEN 3 AND 8  THEN CAST(substr(occurred_on,1,4) AS INTEGER)*10+1
    WHEN CAST(substr(occurred_on,6,2) AS INTEGER) BETWEEN 9 AND 12 THEN CAST(substr(occurred_on,1,4) AS INTEGER)*10+2
    ELSE (CAST(substr(occurred_on,1,4) AS INTEGER)-1)*10+2 END
  WHERE term_id IS NULL AND period_id < 10000 AND occurred_on IS NOT NULL;
UPDATE fact_activity SET term_id = period_id WHERE term_id IS NULL AND period_id >= 10000;
UPDATE fact_activity SET date_basis = CASE
    WHEN occurred_on IS NULL THEN 'UNKNOWN'
    WHEN activity_type='PAPER' THEN 'PUBLISHED' WHEN activity_type='GRANT' THEN 'AWARDED'
    WHEN activity_type IN ('IP','TECH_TRANSFER') THEN 'REGISTERED' ELSE 'UNKNOWN' END
  WHERE date_basis IS NULL;
-- (F) 운영행 (부모 부재 시 자동 스킵, 멱등)
INSERT OR IGNORE INTO dim_cycle (cycle_id,target_type,year,half,param_version_id,score_model,grade_mode,layer_mode,open_at,close_at,status)
  SELECT 2026,'FACULTY',2026,NULL,pv.param_version_id,'ABSOLUTE','BOTH','REG_ONLY','2026-02-01','2027-03-31','PLANNED'
  FROM param_version pv WHERE pv.is_default=1 LIMIT 1;
INSERT OR IGNORE INTO term_window (term_id,target_type,wf_key,wf_version,input_open_at,input_close_at,attest_due_at,status)
  SELECT v.term_id,'FACULTY','FACULTY_TERM_ATTEST',1,v.io,v.ic,v.ad,'PLANNED'
  FROM (SELECT 20252 term_id,'2025-09-01' io,'2026-02-28' ic,'2026-03-15' ad
        UNION ALL SELECT 20261,'2026-03-01','2026-09-15','2026-09-30') v
  JOIN dim_period p ON p.period_id=v.term_id;
