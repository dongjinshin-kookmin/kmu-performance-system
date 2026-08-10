-- 013_demo_staffing_scenario.sql
-- 공식 조직도 원문을 변경하지 않고 가상 직원 배치 규모를 설계하는 DEMO sidecar.
--
-- Phase 2A 규율
-- - org_source_* / org_canonical / dim_org / dim_person / staff_profile에는 쓰지 않는다.
-- - 홈페이지 조직은 원문 raw_node_id로만 참조하고, 이름으로 자동 병합하지 않는다.
-- - v_demo_staffing_preview는 계획 인원만큼 명백한 가상 인물 blueprint를 계산한다.
-- - 실제 dim_* 투영, 로그인 계정, 평가/MBO fact 생성은 후속 단계에서만 수행한다.
-- - BEGIN/COMMIT은 migrate.mjs가 파일 단위로 담당한다.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS demo_scenario (
  scenario_id       INTEGER PRIMARY KEY,
  scenario_code     TEXT NOT NULL UNIQUE CHECK (length(trim(scenario_code)) > 0),
  name              TEXT NOT NULL CHECK (length(trim(name)) > 0),
  scenario_kind     TEXT NOT NULL
                    CHECK (scenario_kind IN ('LEGACY_SYNTHETIC','PUBLIC_ORG_SYNTHETIC_PERSON')),
  as_of_date        TEXT NOT NULL,
  source_snapshot_id INTEGER REFERENCES org_source_snapshot(snapshot_id),
  seed_key          TEXT NOT NULL CHECK (length(trim(seed_key)) > 0),
  generator_version TEXT NOT NULL CHECK (length(trim(generator_version)) > 0),
  status            TEXT NOT NULL DEFAULT 'DRAFT'
                    CHECK (status IN ('DRAFT','LOCKED','ACTIVE','ARCHIVED')),
  data_class        TEXT NOT NULL DEFAULT 'SYNTHETIC_ONLY'
                    CHECK (data_class = 'SYNTHETIC_ONLY'),
  max_preview_people INTEGER NOT NULL DEFAULT 600
                    CHECK (max_preview_people BETWEEN 1 AND 5000),
  input_checksum    TEXT,
  preview_checksum  TEXT,
  previewed_at      TEXT,
  locked_at         TEXT,
  locked_by         INTEGER REFERENCES app_user(user_id),
  activated_at      TEXT,
  activated_by      INTEGER REFERENCES app_user(user_id),
  note              TEXT,
  row_version       INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  created_by        INTEGER REFERENCES app_user(user_id),
  created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by        INTEGER REFERENCES app_user(user_id),
  updated_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (date(as_of_date) IS NOT NULL AND date(as_of_date) = as_of_date),
  CHECK (scenario_kind <> 'PUBLIC_ORG_SYNTHETIC_PERSON' OR source_snapshot_id IS NOT NULL),
  CHECK (input_checksum IS NULL OR
         (length(input_checksum)=64 AND input_checksum NOT GLOB '*[^0-9a-f]*')),
  CHECK (preview_checksum IS NULL OR
         (length(preview_checksum)=64 AND preview_checksum NOT GLOB '*[^0-9a-f]*')),
  CHECK (status NOT IN ('LOCKED','ACTIVE') OR
         (input_checksum IS NOT NULL AND preview_checksum=input_checksum AND
          previewed_at IS NOT NULL AND locked_at IS NOT NULL)),
  CHECK (status <> 'ACTIVE' OR activated_at IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_demo_scenario_single_active
  ON demo_scenario(status) WHERE status='ACTIVE';
CREATE INDEX IF NOT EXISTS idx_demo_scenario_source
  ON demo_scenario(source_snapshot_id, status, scenario_id);

CREATE TABLE IF NOT EXISTS demo_org_size_band (
  scenario_id       INTEGER NOT NULL REFERENCES demo_scenario(scenario_id),
  band_code         TEXT NOT NULL CHECK (length(trim(band_code)) > 0),
  label             TEXT NOT NULL CHECK (length(trim(label)) > 0),
  min_headcount     INTEGER NOT NULL CHECK (min_headcount >= 1),
  default_headcount INTEGER NOT NULL CHECK (default_headcount >= 1),
  max_headcount     INTEGER NOT NULL CHECK (max_headcount >= 1),
  assumption_note   TEXT NOT NULL CHECK (length(trim(assumption_note)) > 0),
  row_version       INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  created_by        INTEGER REFERENCES app_user(user_id),
  created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by        INTEGER REFERENCES app_user(user_id),
  updated_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (min_headcount <= default_headcount AND default_headcount <= max_headcount),
  CHECK (max_headcount <= 50),
  PRIMARY KEY (scenario_id, band_code)
);

CREATE TABLE IF NOT EXISTS demo_org_plan (
  scenario_org_id   INTEGER PRIMARY KEY,
  scenario_id       INTEGER NOT NULL REFERENCES demo_scenario(scenario_id),
  org_plan_code     TEXT NOT NULL CHECK (length(trim(org_plan_code)) > 0),
  source_kind       TEXT NOT NULL
                    CHECK (source_kind IN ('OFFICIAL_RAW','LEGACY_DIM_ORG','MANUAL_DEMO')),
  raw_node_id       INTEGER REFERENCES org_source_raw_node(raw_node_id),
  legacy_dim_org_id INTEGER REFERENCES dim_org(org_id),
  parent_scenario_org_id INTEGER REFERENCES demo_org_plan(scenario_org_id),
  display_name      TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
  candidate_group   TEXT NOT NULL
                    CHECK (candidate_group IN ('PRIMARY','REVIEW_REQUIRED','CONTAINER_LOCATION','DEFAULT_EXCLUDED')),
  plan_status       TEXT NOT NULL
                    CHECK (plan_status IN ('INCLUDED','EXCLUDED')),
  band_code         TEXT,
  headcount_adjustment INTEGER NOT NULL DEFAULT 0 CHECK (headcount_adjustment BETWEEN -20 AND 20),
  evaluation_group_code TEXT,
  dept_type         TEXT,
  legal_employer_assumption TEXT NOT NULL DEFAULT 'UNCONFIRMED'
                    CHECK (legal_employer_assumption IN ('UNCONFIRMED','KMU','KMU_IACF','OTHER')),
  assumption_basis  TEXT NOT NULL CHECK (length(trim(assumption_basis)) > 0),
  source_review_status TEXT
                    CHECK (source_review_status IS NULL OR source_review_status IN ('PENDING','INCLUDE','CONTAINER','ALIAS','EXCLUDE')),
  source_review_row_version INTEGER CHECK (source_review_row_version IS NULL OR source_review_row_version >= 1),
  effective_from    TEXT,
  effective_to      TEXT,
  row_version       INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  created_by        INTEGER REFERENCES app_user(user_id),
  created_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by        INTEGER REFERENCES app_user(user_id),
  updated_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (scenario_id, org_plan_code),
  UNIQUE (scenario_org_id, scenario_id),
  FOREIGN KEY (scenario_id, band_code)
    REFERENCES demo_org_size_band(scenario_id, band_code),
  CHECK (parent_scenario_org_id IS NULL OR parent_scenario_org_id <> scenario_org_id),
  CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from),
  CHECK (
    (source_kind='OFFICIAL_RAW' AND raw_node_id IS NOT NULL AND legacy_dim_org_id IS NULL) OR
    (source_kind='LEGACY_DIM_ORG' AND raw_node_id IS NULL AND legacy_dim_org_id IS NOT NULL) OR
    (source_kind='MANUAL_DEMO' AND raw_node_id IS NULL AND legacy_dim_org_id IS NULL)
  ),
  CHECK (
    plan_status='EXCLUDED' OR
    (band_code IS NOT NULL AND evaluation_group_code IS NOT NULL AND length(trim(evaluation_group_code)) > 0)
  ),
  CHECK (
    source_kind <> 'OFFICIAL_RAW' OR
    (source_review_status IS NOT NULL AND source_review_row_version IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_demo_org_plan_raw
  ON demo_org_plan(scenario_id, raw_node_id) WHERE raw_node_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_demo_org_plan_legacy
  ON demo_org_plan(scenario_id, legacy_dim_org_id) WHERE legacy_dim_org_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_demo_org_plan_queue
  ON demo_org_plan(scenario_id, plan_status, candidate_group, band_code, scenario_org_id);

-- DRAFT 시나리오만 규모·계획을 편집한다. 잠금 이후에는 새 시나리오를 복제해야 한다.
CREATE TRIGGER IF NOT EXISTS trg_demo_band_insert_draft
  BEFORE INSERT ON demo_org_size_band
  WHEN (SELECT status FROM demo_scenario WHERE scenario_id=NEW.scenario_id) <> 'DRAFT'
  BEGIN SELECT RAISE(ABORT, 'DRAFT DEMO 시나리오의 규모등급만 추가할 수 있습니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_band_update_draft
  BEFORE UPDATE ON demo_org_size_band
  WHEN (SELECT status FROM demo_scenario WHERE scenario_id=OLD.scenario_id) <> 'DRAFT'
  BEGIN SELECT RAISE(ABORT, '잠긴 DEMO 시나리오의 규모등급은 수정할 수 없습니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_band_update_plan_range
  BEFORE UPDATE OF min_headcount, default_headcount, max_headcount ON demo_org_size_band
  WHEN EXISTS (
    SELECT 1 FROM demo_org_plan p
    WHERE p.scenario_id=OLD.scenario_id AND p.band_code=OLD.band_code
      AND p.plan_status='INCLUDED'
      AND NEW.default_headcount + p.headcount_adjustment NOT BETWEEN NEW.min_headcount AND NEW.max_headcount
  )
  BEGIN SELECT RAISE(ABORT, '규모등급 변경으로 기존 DEMO 계획인원이 허용범위를 벗어납니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_band_delete_draft
  BEFORE DELETE ON demo_org_size_band
  WHEN (SELECT status FROM demo_scenario WHERE scenario_id=OLD.scenario_id) <> 'DRAFT'
  BEGIN SELECT RAISE(ABORT, '잠긴 DEMO 시나리오의 규모등급은 삭제할 수 없습니다'); END;

CREATE TRIGGER IF NOT EXISTS trg_demo_plan_insert_draft
  BEFORE INSERT ON demo_org_plan
  WHEN (SELECT status FROM demo_scenario WHERE scenario_id=NEW.scenario_id) <> 'DRAFT'
  BEGIN SELECT RAISE(ABORT, 'DRAFT DEMO 시나리오에만 조직계획을 추가할 수 있습니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_update_draft
  BEFORE UPDATE ON demo_org_plan
  WHEN (SELECT status FROM demo_scenario WHERE scenario_id=OLD.scenario_id) <> 'DRAFT'
    OR (SELECT status FROM demo_scenario WHERE scenario_id=NEW.scenario_id) <> 'DRAFT'
  BEGIN SELECT RAISE(ABORT, '잠긴 DEMO 시나리오의 조직계획은 수정할 수 없습니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_scenario_immutable
  BEFORE UPDATE OF scenario_id ON demo_org_plan
  WHEN NEW.scenario_id <> OLD.scenario_id
  BEGIN SELECT RAISE(ABORT, 'DEMO 조직계획은 다른 시나리오로 이동할 수 없습니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_delete_draft
  BEFORE DELETE ON demo_org_plan
  WHEN (SELECT status FROM demo_scenario WHERE scenario_id=OLD.scenario_id) <> 'DRAFT'
  BEGIN SELECT RAISE(ABORT, '잠긴 DEMO 시나리오의 조직계획은 삭제할 수 없습니다'); END;

-- 공식 raw는 시나리오가 참조하는 바로 그 스냅샷에 속해야 한다.
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_source_snapshot_insert
  BEFORE INSERT ON demo_org_plan
  WHEN NEW.source_kind='OFFICIAL_RAW'
   AND NOT EXISTS (
     SELECT 1 FROM demo_scenario s
     JOIN org_source_raw_node n ON n.snapshot_id=s.source_snapshot_id
     WHERE s.scenario_id=NEW.scenario_id AND n.raw_node_id=NEW.raw_node_id
   )
  BEGIN SELECT RAISE(ABORT, 'DEMO 조직계획의 공식 raw가 시나리오 원문 스냅샷과 다릅니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_source_snapshot_update
  BEFORE UPDATE OF scenario_id, source_kind, raw_node_id ON demo_org_plan
  WHEN NEW.source_kind='OFFICIAL_RAW'
   AND NOT EXISTS (
     SELECT 1 FROM demo_scenario s
     JOIN org_source_raw_node n ON n.snapshot_id=s.source_snapshot_id
     WHERE s.scenario_id=NEW.scenario_id AND n.raw_node_id=NEW.raw_node_id
   )
  BEGIN SELECT RAISE(ABORT, 'DEMO 조직계획의 공식 raw가 시나리오 원문 스냅샷과 다릅니다'); END;

-- 공식 raw 계획을 처음 만들거나 출처 스냅샷을 갱신할 때 현재 검수행 버전을
-- 반드시 함께 스냅샷한다. 이후 공식 검수 변경은 drift로 표시하고 자동 덮어쓰지 않는다.
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_review_snapshot_insert
  BEFORE INSERT ON demo_org_plan
  WHEN NEW.source_kind='OFFICIAL_RAW'
   AND NOT EXISTS (
     SELECT 1 FROM org_source_review r
     WHERE r.raw_node_id=NEW.raw_node_id
       AND r.review_status=NEW.source_review_status
       AND r.row_version=NEW.source_review_row_version
   )
  BEGIN SELECT RAISE(ABORT, 'DEMO 조직계획의 공식 검수 스냅샷이 현재 원장과 다릅니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_review_snapshot_update
  BEFORE UPDATE OF source_kind, raw_node_id, source_review_status, source_review_row_version ON demo_org_plan
  WHEN NEW.source_kind='OFFICIAL_RAW'
   AND NOT EXISTS (
     SELECT 1 FROM org_source_review r
     WHERE r.raw_node_id=NEW.raw_node_id
       AND r.review_status=NEW.source_review_status
       AND r.row_version=NEW.source_review_row_version
   )
  BEGIN SELECT RAISE(ABORT, 'DEMO 조직계획의 공식 검수 스냅샷이 현재 원장과 다릅니다'); END;

-- INCLUDED 계획의 가감값은 해당 규모등급의 min~max 범위를 벗어나지 못한다.
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_headcount_insert
  BEFORE INSERT ON demo_org_plan
  WHEN NEW.plan_status='INCLUDED' AND NOT EXISTS (
    SELECT 1 FROM demo_org_size_band b
    WHERE b.scenario_id=NEW.scenario_id AND b.band_code=NEW.band_code
      AND b.default_headcount + NEW.headcount_adjustment BETWEEN b.min_headcount AND b.max_headcount
  )
  BEGIN SELECT RAISE(ABORT, 'DEMO 계획인원이 규모등급 허용범위를 벗어났습니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_headcount_update
  BEFORE UPDATE OF scenario_id, plan_status, band_code, headcount_adjustment ON demo_org_plan
  WHEN NEW.plan_status='INCLUDED' AND NOT EXISTS (
    SELECT 1 FROM demo_org_size_band b
    WHERE b.scenario_id=NEW.scenario_id AND b.band_code=NEW.band_code
      AND b.default_headcount + NEW.headcount_adjustment BETWEEN b.min_headcount AND b.max_headcount
  )
  BEGIN SELECT RAISE(ABORT, 'DEMO 계획인원이 규모등급 허용범위를 벗어났습니다'); END;

-- 부모계획은 같은 시나리오에만 둘 수 있다. 홈페이지 원문에는 부모값이 없으므로
-- 자동 계층 추론 대신 관리자 DEMO 그룹을 우선 사용한다.
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_parent_same_scenario_insert
  BEFORE INSERT ON demo_org_plan
  WHEN NEW.parent_scenario_org_id IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM demo_org_plan p
     WHERE p.scenario_org_id=NEW.parent_scenario_org_id AND p.scenario_id=NEW.scenario_id
   )
  BEGIN SELECT RAISE(ABORT, 'DEMO 상위조직은 같은 시나리오에 있어야 합니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_parent_same_scenario_update
  BEFORE UPDATE OF scenario_id, parent_scenario_org_id ON demo_org_plan
  WHEN NEW.parent_scenario_org_id IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM demo_org_plan p
     WHERE p.scenario_org_id=NEW.parent_scenario_org_id AND p.scenario_id=NEW.scenario_id
   )
  BEGIN SELECT RAISE(ABORT, 'DEMO 상위조직은 같은 시나리오에 있어야 합니다'); END;

-- stable UID와 원문 계보를 무효화하는 시나리오 식별정보 변경을 막는다.
CREATE TRIGGER IF NOT EXISTS trg_demo_scenario_identity_immutable
  BEFORE UPDATE OF scenario_code, scenario_kind, as_of_date, source_snapshot_id, seed_key, generator_version
  ON demo_scenario
  WHEN NEW.scenario_code <> OLD.scenario_code
    OR NEW.scenario_kind <> OLD.scenario_kind
    OR NEW.as_of_date <> OLD.as_of_date
    OR NEW.source_snapshot_id IS NOT OLD.source_snapshot_id
    OR NEW.seed_key <> OLD.seed_key
    OR NEW.generator_version <> OLD.generator_version
  BEGIN SELECT RAISE(ABORT, 'DEMO 시나리오 식별·원문·seed 정보는 변경할 수 없습니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_scenario_state_transition
  BEFORE UPDATE OF status ON demo_scenario
  WHEN NEW.status <> OLD.status AND NOT (
    (OLD.status='DRAFT' AND NEW.status IN ('LOCKED','ARCHIVED')) OR
    (OLD.status='LOCKED' AND NEW.status IN ('ACTIVE','ARCHIVED')) OR
    (OLD.status='ACTIVE' AND NEW.status='ARCHIVED')
  )
  BEGIN SELECT RAISE(ABORT, '허용되지 않은 DEMO 시나리오 상태전이입니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_scenario_locked_content_immutable
  BEFORE UPDATE ON demo_scenario
  WHEN OLD.status IN ('LOCKED','ACTIVE','ARCHIVED')
   AND (NEW.input_checksum IS NOT OLD.input_checksum
        OR NEW.preview_checksum IS NOT OLD.preview_checksum
        OR NEW.previewed_at IS NOT OLD.previewed_at
        OR NEW.max_preview_people <> OLD.max_preview_people
        OR NEW.locked_at IS NOT OLD.locked_at
        OR NEW.locked_by IS NOT OLD.locked_by)
  BEGIN SELECT RAISE(ABORT, '잠긴 DEMO 시나리오의 입력·미리보기 스냅샷은 변경할 수 없습니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_scenario_activation_immutable
  BEFORE UPDATE OF activated_at, activated_by ON demo_scenario
  WHEN OLD.status IN ('ACTIVE','ARCHIVED')
   AND (NEW.activated_at IS NOT OLD.activated_at OR NEW.activated_by IS NOT OLD.activated_by)
  BEGIN SELECT RAISE(ABORT, '활성화된 DEMO 시나리오의 활성화 기록은 변경할 수 없습니다'); END;
CREATE TRIGGER IF NOT EXISTS trg_demo_scenario_delete_draft_only
  BEFORE DELETE ON demo_scenario
  WHEN OLD.status <> 'DRAFT'
  BEGIN SELECT RAISE(ABORT, '잠기거나 활성화된 DEMO 시나리오는 삭제할 수 없습니다'); END;

-- INCLUDED 조직을 계획인원만큼 확장한 읽기전용 blueprint.
-- staff_ordinal은 조직 내부 순번이며, 실제 사번/이메일/생년/성별을 만들지 않는다.
CREATE VIEW IF NOT EXISTS v_demo_staffing_preview AS
WITH RECURSIVE staff_no(n) AS (
  SELECT 1
  UNION ALL
  SELECT n + 1 FROM staff_no WHERE n < 50
), expanded AS (
  SELECT s.scenario_id, s.scenario_code, s.name AS scenario_name,
         s.status AS scenario_status, s.as_of_date,
         p.scenario_org_id, p.org_plan_code, p.raw_node_id,
         p.legacy_dim_org_id, p.display_name AS org_display_name,
         p.candidate_group, p.band_code, p.headcount_adjustment,
         p.evaluation_group_code, p.dept_type,
         b.default_headcount,
         b.default_headcount + p.headcount_adjustment AS planned_headcount,
         staff_no.n AS staff_ordinal
    FROM demo_scenario s
    JOIN demo_org_plan p ON p.scenario_id=s.scenario_id AND p.plan_status='INCLUDED'
    JOIN demo_org_size_band b ON b.scenario_id=p.scenario_id AND b.band_code=p.band_code
    JOIN staff_no ON staff_no.n <= b.default_headcount + p.headcount_adjustment
)
SELECT e.*,
       'D2-' || e.scenario_code || '-S-' || e.org_plan_code || '-' || printf('%03d',e.staff_ordinal)
         AS person_uid,
       '[가상] 직원-' || e.org_display_name || '-' || printf('%03d',e.staff_ordinal)
         AS display_name,
       CASE e.staff_ordinal
         WHEN 1 THEN 'UNIT_LEAD'
         WHEN 2 THEN 'SENIOR'
         WHEN 4 THEN 'FUNCTIONAL'
         WHEN 6 THEN 'NEW_HIRE'
         ELSE 'STAFF'
       END AS synthetic_role,
       CASE e.staff_ordinal
         WHEN 1 THEN '5급'
         WHEN 2 THEN '6급'
         WHEN 3 THEN '7급'
         WHEN 4 THEN '7등급'
         WHEN 5 THEN '8급'
         ELSE '9급'
       END AS job_grade,
       CASE WHEN e.staff_ordinal=4 THEN 'FUNCTIONAL' ELSE 'GENERAL' END AS job_family_top,
       CASE e.staff_ordinal
         WHEN 1 THEN '차장'
         WHEN 2 THEN '과장'
         WHEN 3 THEN '대리'
         ELSE '직원'
       END AS position_code,
       CASE WHEN e.staff_ordinal=1 THEN 1 ELSE 0 END AS is_manager,
       CASE WHEN e.staff_ordinal=1 THEN 'TEAM_LEAD' ELSE NULL END AS mgr_role,
       'PERF' AS eval_type,
       CASE WHEN e.staff_ordinal=1 THEN NULL
            ELSE 'D2-' || e.scenario_code || '-S-' || e.org_plan_code || '-001'
       END AS manager_person_uid,
       CASE e.staff_ordinal
         WHEN 1 THEN date(e.as_of_date,'-12 years')
         WHEN 2 THEN date(e.as_of_date,'-8 years')
         WHEN 3 THEN date(e.as_of_date,'-4 years')
         WHEN 4 THEN date(e.as_of_date,'-6 years')
         WHEN 5 THEN date(e.as_of_date,'-2 years')
         ELSE date(e.as_of_date,'-1 year')
       END AS synthetic_hire_date,
       'SYNTHETIC_ONLY' AS data_class,
       'PREVIEW_NOT_PROJECTED' AS projection_status
  FROM expanded e;

-- 잠금은 현재 preview가 입력 checksum과 일치하고 안전상한 이내일 때만 허용한다.
CREATE TRIGGER IF NOT EXISTS trg_demo_scenario_lock_gate
  BEFORE UPDATE OF status ON demo_scenario
  WHEN NEW.status='LOCKED' AND OLD.status='DRAFT'
   AND (
     NEW.input_checksum IS NULL OR NEW.preview_checksum IS NULL OR
     NEW.input_checksum <> NEW.preview_checksum OR NEW.previewed_at IS NULL OR NEW.locked_at IS NULL OR
     (SELECT COUNT(*) FROM v_demo_staffing_preview v WHERE v.scenario_id=NEW.scenario_id) > NEW.max_preview_people
   )
  BEGIN SELECT RAISE(ABORT, '현재 checksum과 안전상한을 검증한 DEMO preview만 잠글 수 있습니다'); END;
