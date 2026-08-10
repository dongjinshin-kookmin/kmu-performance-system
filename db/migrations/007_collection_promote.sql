-- 007_collection_promote.sql — Stage 3 수집 MOCK: 매칭·claim·승격(promote) 계약.
-- 규율: 트랜잭션문 금지(migrate.mjs 가 BEGIN/COMMIT). 가산 ALTER/IF NOT EXISTS/INSERT OR IGNORE → 양경로 멱등.
-- 승격은 fact_activity·fact_indicator_score 의 유일한 collection writer 이며, 기존 42k 행은 provenance NULL(비회귀).
PRAGMA foreign_keys = ON;

-- (A) fact_activity 프로비넌스 3열(승격 유일 writer). 기존행은 전부 NULL → (a)(d)(y) 등 비회귀.
ALTER TABLE fact_activity ADD COLUMN staging_id INTEGER REFERENCES staging_activity(staging_id);
ALTER TABLE fact_activity ADD COLUMN dedup_key TEXT;
ALTER TABLE fact_activity ADD COLUMN dedup_key_kind TEXT;

-- (B) 중복승격 하드방어(강키·약키 공통 부분유니크). NULL(기존행)은 무시=비회귀. 경쟁 승격 시 UNIQUE 에러→롤백.
CREATE UNIQUE INDEX IF NOT EXISTS uq_activity_dedup ON fact_activity(person_id, dedup_key) WHERE dedup_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_activity_staging ON fact_activity(staging_id);

-- (C) 외부식별자 검증대장(매칭 강근거: ORCID·특허고객번호 등). 강매칭 = verify SELF_CONFIRMED/ADMIN_VERIFIED.
CREATE TABLE IF NOT EXISTS person_external_id (
  person_id INTEGER NOT NULL REFERENCES dim_person(person_id), id_type TEXT NOT NULL,
  id_value TEXT NOT NULL, verify_status TEXT NOT NULL DEFAULT 'SELF_CONFIRMED'
    CHECK (verify_status IN ('UNVERIFIED','SELF_CONFIRMED','ADMIN_VERIFIED')),
  is_active INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (id_type, id_value));
CREATE INDEX IF NOT EXISTS idx_extid_person ON person_external_id(person_id);

-- (D) 거절 기억(재수집 시 재부상 차단). scope 별 스코프값으로 매칭을 EXCLUDED 로 우회.
CREATE TABLE IF NOT EXISTS match_exclusion (
  excl_id INTEGER PRIMARY KEY, person_id INTEGER REFERENCES dim_person(person_id),
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('DEDUP_KEY','EXT_AUTHOR_KEY','SOURCE_RECORD')),
  scope_value TEXT NOT NULL, reason_code TEXT, excluded_by INTEGER REFERENCES app_user(user_id),
  excluded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(person_id, scope_kind, scope_value));

-- (E) 매칭 임계·정책(하드코딩 금지 → system_setting 로 주입).
INSERT OR IGNORE INTO system_setting (key,value,value_kind,is_unresolved,note) VALUES
  ('match_confidence_threshold','0.7','FLOAT',1,'D14 θ. 기본 0.7'),
  ('match_homonym_block','1','BOOL',0,'동명이인>1이면 개인 인박스 미노출(프라이버시)');
