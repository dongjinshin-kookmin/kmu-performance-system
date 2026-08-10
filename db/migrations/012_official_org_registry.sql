-- 012_official_org_registry.sql
-- 국민대학교 공식 조직도 원문을 보존하고, 내부 검수를 거쳐 평가단위 정본으로 승격하기 위한 원장.
--
-- 규율
-- - 원문(raw)은 스냅샷별로 불변 보존한다.
-- - 조직명이 같거나 유사하다는 이유로 dim_org/정본에 자동 병합하지 않는다.
-- - 신규 raw node는 항상 PENDING + 4개 REVIEW 상태로 시작한다.
-- - 정본은 선택 사항이며, 수동 검수가 완료된 노드만 crosswalk으로 연결한다.
-- - BEGIN/COMMIT은 migrate.mjs가 파일 단위로 담당한다.

PRAGMA foreign_keys = ON;

-- -----------------------------------------------------------------------------
-- A. 출처 카탈로그와 스냅샷
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS org_source_catalog (
  source_id        INTEGER PRIMARY KEY,
  source_code      TEXT NOT NULL UNIQUE,
  name             TEXT NOT NULL,
  source_type      TEXT NOT NULL DEFAULT 'PUBLIC_WEB'
                   CHECK (source_type IN ('PUBLIC_WEB','INTERNAL_HR','MANUAL_IMPORT')),
  base_url         TEXT,
  status           TEXT NOT NULL DEFAULT 'ACTIVE'
                   CHECK (status IN ('ACTIVE','INACTIVE')),
  note             TEXT,
  row_version      INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS org_source_snapshot (
  snapshot_id      INTEGER PRIMARY KEY,
  source_id        INTEGER NOT NULL REFERENCES org_source_catalog(source_id),
  snapshot_key     TEXT NOT NULL,
  schema_version   TEXT NOT NULL,
  captured_at      TEXT NOT NULL,
  source_url       TEXT NOT NULL,
  source_checksum  TEXT NOT NULL,
  payload_checksum TEXT NOT NULL,
  record_count     INTEGER NOT NULL CHECK (record_count >= 0),
  import_file      TEXT,
  extraction_method TEXT,
  status           TEXT NOT NULL DEFAULT 'IMPORTED'
                   CHECK (status IN ('IMPORTED','VALIDATED','REJECTED','ARCHIVED')),
  row_version      INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (source_id, snapshot_key),
  UNIQUE (source_id, payload_checksum)
);
CREATE INDEX IF NOT EXISTS idx_org_source_snapshot_captured
  ON org_source_snapshot(source_id, captured_at DESC, snapshot_id DESC);

-- -----------------------------------------------------------------------------
-- B. 스냅샷 원문과 검수 결정
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS org_source_raw_node (
  raw_node_id      INTEGER PRIMARY KEY,
  snapshot_id      INTEGER NOT NULL REFERENCES org_source_snapshot(snapshot_id),
  source_node_key  TEXT NOT NULL,
  parent_source_node_key TEXT,
  name_raw         TEXT NOT NULL CHECK (length(trim(name_raw)) > 0),
  detail_url       TEXT,
  source_ordinal   INTEGER NOT NULL CHECK (source_ordinal >= 0),
  payload_checksum TEXT NOT NULL,
  imported_at      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (parent_source_node_key IS NULL OR parent_source_node_key <> source_node_key),
  UNIQUE (snapshot_id, source_node_key),
  UNIQUE (snapshot_id, source_ordinal),
  FOREIGN KEY (snapshot_id, parent_source_node_key)
    REFERENCES org_source_raw_node(snapshot_id, source_node_key)
    DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS idx_org_raw_snapshot_name
  ON org_source_raw_node(snapshot_id, name_raw, source_node_key);
CREATE INDEX IF NOT EXISTS idx_org_raw_parent_key
  ON org_source_raw_node(snapshot_id, parent_source_node_key);
CREATE TRIGGER IF NOT EXISTS trg_org_source_raw_no_update
  BEFORE UPDATE ON org_source_raw_node
  BEGIN SELECT RAISE(ABORT, '공식 조직 원문은 수정할 수 없습니다(새 스냅샷을 수입하세요)'); END;
CREATE TRIGGER IF NOT EXISTS trg_org_source_raw_no_delete
  BEFORE DELETE ON org_source_raw_node
  BEGIN SELECT RAISE(ABORT, '공식 조직 원문은 삭제할 수 없습니다(스냅샷 상태를 변경하세요)'); END;

-- review_status는 검수 결과의 분류이다. 정본의 게시/승인 상태와 혼용하지 않는다.
-- 4개 status는 서로 독립적인 정책 질문이므로 하나의 disposition으로 축약하지 않는다.
CREATE TABLE IF NOT EXISTS org_source_review (
  review_id        INTEGER PRIMARY KEY,
  raw_node_id      INTEGER NOT NULL UNIQUE REFERENCES org_source_raw_node(raw_node_id),
  review_status    TEXT NOT NULL DEFAULT 'PENDING'
                   CHECK (review_status IN ('PENDING','INCLUDE','CONTAINER','ALIAS','EXCLUDE')),
  canonical_name   TEXT CHECK (canonical_name IS NULL OR length(trim(canonical_name)) > 0),
  alias_target_raw_node_id INTEGER REFERENCES org_source_raw_node(raw_node_id),
  legal_employer_code TEXT NOT NULL DEFAULT 'UNCONFIRMED'
                   CHECK (legal_employer_code IN ('UNCONFIRMED','KMU','KMU_IACF','OTHER')),
  staffing_unit_status TEXT NOT NULL DEFAULT 'REVIEW'
                   CHECK (staffing_unit_status IN ('REVIEW','YES','NO')),
  individual_eval_unit_status TEXT NOT NULL DEFAULT 'REVIEW'
                   CHECK (individual_eval_unit_status IN ('REVIEW','YES','NO')),
  dept_performance_unit_status TEXT NOT NULL DEFAULT 'REVIEW'
                   CHECK (dept_performance_unit_status IN ('REVIEW','YES','NO')),
  reward_population_status TEXT NOT NULL DEFAULT 'REVIEW'
                   CHECK (reward_population_status IN ('REVIEW','YES','NO')),
  review_note      TEXT,
  reviewed_by      INTEGER REFERENCES app_user(user_id),
  reviewed_at      TEXT,
  row_version      INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (alias_target_raw_node_id IS NULL OR alias_target_raw_node_id <> raw_node_id),
  CHECK (
    (review_status = 'ALIAS' AND alias_target_raw_node_id IS NOT NULL) OR
    (review_status <> 'ALIAS' AND alias_target_raw_node_id IS NULL)
  ),
  CHECK (
    review_status NOT IN ('ALIAS','EXCLUDE') OR
    (staffing_unit_status = 'NO' AND
     individual_eval_unit_status = 'NO' AND
     dept_performance_unit_status = 'NO' AND
     reward_population_status = 'NO')
  )
);
CREATE INDEX IF NOT EXISTS idx_org_review_queue
  ON org_source_review(review_status, legal_employer_code, raw_node_id);
CREATE INDEX IF NOT EXISTS idx_org_review_scopes
  ON org_source_review(staffing_unit_status, individual_eval_unit_status,
                       dept_performance_unit_status, reward_population_status);
CREATE INDEX IF NOT EXISTS idx_org_review_alias_target
  ON org_source_review(alias_target_raw_node_id)
  WHERE alias_target_raw_node_id IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS trg_org_review_alias_same_snapshot_insert
  BEFORE INSERT ON org_source_review
  WHEN NEW.alias_target_raw_node_id IS NOT NULL
   AND (SELECT snapshot_id FROM org_source_raw_node WHERE raw_node_id=NEW.alias_target_raw_node_id)
       <> (SELECT snapshot_id FROM org_source_raw_node WHERE raw_node_id=NEW.raw_node_id)
  BEGIN SELECT RAISE(ABORT, '별칭 대상은 같은 원문 스냅샷에 있어야 합니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_org_review_alias_same_snapshot_update
  BEFORE UPDATE OF raw_node_id, alias_target_raw_node_id ON org_source_review
  WHEN NEW.alias_target_raw_node_id IS NOT NULL
   AND (SELECT snapshot_id FROM org_source_raw_node WHERE raw_node_id=NEW.alias_target_raw_node_id)
       <> (SELECT snapshot_id FROM org_source_raw_node WHERE raw_node_id=NEW.raw_node_id)
  BEGIN SELECT RAISE(ABORT, '별칭 대상은 같은 원문 스냅샷에 있어야 합니다'); END;

-- -----------------------------------------------------------------------------
-- C. 검수된 조직 정본(선택) / 유효기간 버전 / 별칭 / 출처 연결
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS org_canonical (
  canonical_org_id INTEGER PRIMARY KEY,
  org_uid          TEXT NOT NULL UNIQUE,
  dim_org_id       INTEGER UNIQUE REFERENCES dim_org(org_id),
  status           TEXT NOT NULL DEFAULT 'DRAFT'
                   CHECK (status IN ('DRAFT','ACTIVE','RETIRED')),
  row_version      INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS org_canonical_version (
  org_version_id   INTEGER PRIMARY KEY,
  canonical_org_id INTEGER NOT NULL REFERENCES org_canonical(canonical_org_id),
  version_no       INTEGER NOT NULL CHECK (version_no >= 1),
  canonical_name   TEXT NOT NULL CHECK (length(trim(canonical_name)) > 0),
  parent_canonical_org_id INTEGER REFERENCES org_canonical(canonical_org_id),
  legal_employer_code TEXT NOT NULL DEFAULT 'UNCONFIRMED'
                   CHECK (legal_employer_code IN ('UNCONFIRMED','KMU','KMU_IACF','OTHER')),
  staffing_unit_status TEXT NOT NULL DEFAULT 'REVIEW'
                   CHECK (staffing_unit_status IN ('REVIEW','YES','NO')),
  individual_eval_unit_status TEXT NOT NULL DEFAULT 'REVIEW'
                   CHECK (individual_eval_unit_status IN ('REVIEW','YES','NO')),
  dept_performance_unit_status TEXT NOT NULL DEFAULT 'REVIEW'
                   CHECK (dept_performance_unit_status IN ('REVIEW','YES','NO')),
  reward_population_status TEXT NOT NULL DEFAULT 'REVIEW'
                   CHECK (reward_population_status IN ('REVIEW','YES','NO')),
  effective_from   TEXT NOT NULL,
  effective_to     TEXT,
  version_status   TEXT NOT NULL DEFAULT 'DRAFT'
                   CHECK (version_status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  decision_note    TEXT,
  row_version      INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (parent_canonical_org_id IS NULL OR parent_canonical_org_id <> canonical_org_id),
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CHECK (
    version_status <> 'PUBLISHED' OR
    (legal_employer_code <> 'UNCONFIRMED' AND
     staffing_unit_status <> 'REVIEW' AND
     individual_eval_unit_status <> 'REVIEW' AND
     dept_performance_unit_status <> 'REVIEW' AND
     reward_population_status <> 'REVIEW')
  ),
  UNIQUE (canonical_org_id, version_no)
);
CREATE INDEX IF NOT EXISTS idx_org_canonical_version_effective
  ON org_canonical_version(canonical_org_id, version_status, effective_from, effective_to);
CREATE INDEX IF NOT EXISTS idx_org_canonical_parent
  ON org_canonical_version(parent_canonical_org_id, version_status);

CREATE TABLE IF NOT EXISTS org_canonical_alias (
  alias_id         INTEGER PRIMARY KEY,
  canonical_org_id INTEGER NOT NULL REFERENCES org_canonical(canonical_org_id),
  alias_name       TEXT NOT NULL CHECK (length(trim(alias_name)) > 0),
  alias_kind       TEXT NOT NULL DEFAULT 'SOURCE_NAME'
                   CHECK (alias_kind IN ('SOURCE_NAME','FORMER_NAME','ABBREVIATION','DISPLAY_NAME','OTHER')),
  source_raw_node_id INTEGER REFERENCES org_source_raw_node(raw_node_id),
  valid_from       TEXT,
  valid_to         TEXT,
  status           TEXT NOT NULL DEFAULT 'ACTIVE'
                   CHECK (status IN ('ACTIVE','INACTIVE')),
  row_version      INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from),
  UNIQUE (canonical_org_id, alias_name, valid_from)
);
CREATE INDEX IF NOT EXISTS idx_org_alias_lookup
  ON org_canonical_alias(alias_name, status, canonical_org_id);

-- match_method에 자동 이름매칭 코드를 의도적으로 두지 않는다.
CREATE TABLE IF NOT EXISTS org_source_crosswalk (
  crosswalk_id     INTEGER PRIMARY KEY,
  raw_node_id      INTEGER NOT NULL UNIQUE REFERENCES org_source_raw_node(raw_node_id),
  canonical_org_id INTEGER NOT NULL REFERENCES org_canonical(canonical_org_id),
  match_method     TEXT NOT NULL
                   CHECK (match_method IN ('MANUAL_REVIEW','SOURCE_KEY_VERIFIED','INTERNAL_MASTER')),
  status           TEXT NOT NULL DEFAULT 'PROPOSED'
                   CHECK (status IN ('PROPOSED','APPROVED','REJECTED','RETIRED')),
  decision_note    TEXT,
  approved_by      INTEGER REFERENCES app_user(user_id),
  approved_at      TEXT,
  row_version      INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_org_crosswalk_canonical
  ON org_source_crosswalk(canonical_org_id, status, raw_node_id);
