-- 011_strategy_reward_admin.sql
-- 직원 성과관리 관리자 원장:
--   KMU VISION 2035 → 실행과제/KPI → 부서 → 실제 수행자
--   부서평가 표준화점수 → BND(직무연구비 기준표 매핑) → 10/80/10 보상정책
--
-- 주의
-- - 기존 합성 KPI·업무일지 JSON을 공식 원장으로 승격하지 않는다.
-- - 공식 부서평가 표준화점수는 별도 원장(dept_eval_result)으로만 받는다.
-- - 게시된 정책/계획은 애플리케이션 계층에서 직접수정하지 않고 새 버전으로 복제한다.
-- - 이 파일 안에는 BEGIN/COMMIT을 두지 않는다(migrate.mjs가 파일 단위 트랜잭션을 담당).

PRAGMA foreign_keys = ON;

-- -----------------------------------------------------------------------------
-- A. 발전계획과 KPI registry
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS strategy_plan (
  plan_id          INTEGER PRIMARY KEY,
  plan_code        TEXT NOT NULL,
  name             TEXT NOT NULL,
  version_label    TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'DRAFT'
                   CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  effective_from   TEXT,
  effective_to     TEXT,
  source_name      TEXT,
  source_ref       TEXT,
  source_checksum  TEXT,
  source_verified_at TEXT,
  note             TEXT,
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (plan_code, version_label)
);

CREATE TABLE IF NOT EXISTS strategy_item (
  item_id          INTEGER PRIMARY KEY,
  plan_id          INTEGER NOT NULL REFERENCES strategy_plan(plan_id),
  parent_item_id   INTEGER REFERENCES strategy_item(item_id),
  item_kind        TEXT NOT NULL CHECK (item_kind IN ('STRATEGY','CORE_TASK','EXECUTION_TASK')),
  item_code        TEXT NOT NULL,
  name             TEXT NOT NULL,
  description      TEXT,
  source_page      INTEGER,
  source_item_code TEXT,
  source_name_raw  TEXT,
  source_page_raw  INTEGER,
  row_origin       TEXT NOT NULL DEFAULT 'ADMIN' CHECK (row_origin IN ('SOURCE','ADMIN')),
  sort_order       INTEGER NOT NULL DEFAULT 0,
  is_active        INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (plan_id, item_code)
);
CREATE INDEX IF NOT EXISTS idx_strategy_item_parent ON strategy_item(parent_item_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_strategy_item_kind ON strategy_item(plan_id, item_kind, is_active);

CREATE TABLE IF NOT EXISTS strategy_kpi (
  kpi_id           INTEGER PRIMARY KEY,
  plan_id          INTEGER NOT NULL REFERENCES strategy_plan(plan_id),
  item_id          INTEGER REFERENCES strategy_item(item_id),
  parent_kpi_id    INTEGER REFERENCES strategy_kpi(kpi_id),
  kpi_code         TEXT NOT NULL,
  name             TEXT NOT NULL,
  kpi_level        TEXT NOT NULL CHECK (kpi_level IN ('UNIVERSITY','DEPARTMENT','INDIVIDUAL')),
  definition       TEXT,
  unit             TEXT,
  direction        TEXT NOT NULL DEFAULT 'UP' CHECK (direction IN ('UP','DOWN','RANGE','TARGET')),
  direction_basis  TEXT NOT NULL DEFAULT 'ADMIN' CHECK (direction_basis IN ('SOURCE','INFERRED','ADMIN')),
  formula          TEXT,
  source_system    TEXT,
  frequency        TEXT,
  is_official      INTEGER NOT NULL DEFAULT 0 CHECK (is_official IN (0,1)),
  source_name_raw  TEXT,
  source_unit_raw  TEXT,
  row_origin       TEXT NOT NULL DEFAULT 'ADMIN' CHECK (row_origin IN ('SOURCE','ADMIN')),
  is_active        INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (plan_id, kpi_code)
);
CREATE INDEX IF NOT EXISTS idx_strategy_kpi_item ON strategy_kpi(item_id, is_active);

CREATE TABLE IF NOT EXISTS strategy_kpi_target (
  target_id        INTEGER PRIMARY KEY,
  kpi_id           INTEGER NOT NULL REFERENCES strategy_kpi(kpi_id),
  target_year      INTEGER,
  period_code      TEXT,
  target_value     REAL,
  min_value        REAL,
  max_value        REAL,
  target_text      TEXT,
  source_target_value REAL,
  source_target_text TEXT,
  row_origin       TEXT NOT NULL DEFAULT 'ADMIN' CHECK (row_origin IN ('SOURCE','ADMIN')),
  status           TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','APPROVED','ARCHIVED')),
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (kpi_id, target_year, period_code)
);

-- 원문은 '관련부서'만 제시하고 주관/협업을 구분하지 않는다. 따라서 RELATED로 먼저 보존한 뒤
-- 관리자가 OWNER/CO_OWNER/CONTRIBUTOR/SUPPORT로 확정한다. 단과대학·전체부서 같은 집합표현도
-- 유실하지 않도록 target_type/target_label을 함께 둔다.
CREATE TABLE IF NOT EXISTS strategy_org_map (
  map_id           INTEGER PRIMARY KEY,
  item_id          INTEGER REFERENCES strategy_item(item_id),
  kpi_id           INTEGER REFERENCES strategy_kpi(kpi_id),
  target_type      TEXT NOT NULL DEFAULT 'ORG'
                   CHECK (target_type IN ('ORG','ORG_GROUP','ALL_ORGS','UNRESOLVED_LABEL')),
  org_id           INTEGER REFERENCES dim_org(org_id),
  target_label     TEXT NOT NULL,
  responsibility  TEXT NOT NULL DEFAULT 'RELATED'
                   CHECK (responsibility IN ('RELATED','OWNER','CO_OWNER','CONTRIBUTOR','SUPPORT','REVIEWER')),
  contribution_weight REAL,
  valid_from       TEXT,
  valid_to         TEXT,
  source_note      TEXT,
  is_active        INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ((item_id IS NOT NULL AND kpi_id IS NULL) OR (item_id IS NULL AND kpi_id IS NOT NULL)),
  CHECK ((target_type='ORG' AND org_id IS NOT NULL) OR target_type<>'ORG')
);
CREATE INDEX IF NOT EXISTS idx_strategy_org_item ON strategy_org_map(item_id, is_active);
CREATE INDEX IF NOT EXISTS idx_strategy_org_kpi ON strategy_org_map(kpi_id, is_active);
CREATE INDEX IF NOT EXISTS idx_strategy_org_org ON strategy_org_map(org_id, is_active);
CREATE UNIQUE INDEX IF NOT EXISTS uq_strategy_org_item_active
  ON strategy_org_map(item_id,org_id,responsibility)
  WHERE is_active=1 AND target_type='ORG' AND item_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_strategy_org_kpi_active
  ON strategy_org_map(kpi_id,org_id,responsibility)
  WHERE is_active=1 AND target_type='ORG' AND kpi_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS strategy_person_assignment (
  assignment_id    INTEGER PRIMARY KEY,
  map_id           INTEGER NOT NULL REFERENCES strategy_org_map(map_id),
  person_id        INTEGER NOT NULL REFERENCES dim_person(person_id),
  assignment_role  TEXT NOT NULL DEFAULT 'EXECUTOR'
                   CHECK (assignment_role IN ('OWNER','EXECUTOR','REVIEWER')),
  allocation_pct   REAL CHECK (allocation_pct IS NULL OR (allocation_pct >= 0 AND allocation_pct <= 100)),
  org_id_snapshot  INTEGER REFERENCES dim_org(org_id),
  valid_from       TEXT NOT NULL,
  valid_to         TEXT,
  status           TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED','CANCELLED')),
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (map_id, person_id, assignment_role, valid_from)
);
CREATE INDEX IF NOT EXISTS idx_strategy_assignment_person ON strategy_person_assignment(person_id, status);
CREATE INDEX IF NOT EXISTS idx_strategy_assignment_map ON strategy_person_assignment(map_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_strategy_assignment_active
  ON strategy_person_assignment(map_id,person_id,assignment_role)
  WHERE status='ACTIVE';

-- 실제 업무일지와 공식 배정의 FK 연결. 기존 attributes JSON은 전환기간 동안 병존한다.
CREATE TABLE IF NOT EXISTS activity_strategy_link (
  activity_id      INTEGER NOT NULL REFERENCES fact_activity(activity_id),
  assignment_id    INTEGER NOT NULL REFERENCES strategy_person_assignment(assignment_id),
  contribution_pct REAL CHECK (contribution_pct IS NULL OR (contribution_pct >= 0 AND contribution_pct <= 100)),
  linked_by        INTEGER REFERENCES app_user(user_id),
  linked_at        TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (activity_id, assignment_id)
);

-- -----------------------------------------------------------------------------
-- B. 공식 부서평가 표준화점수 원장 (기존 합성 unitRanking과 완전히 분리)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS dept_eval_cycle (
  dept_cycle_id    INTEGER PRIMARY KEY,
  cycle_code       TEXT NOT NULL UNIQUE,
  name             TEXT NOT NULL,
  cohort_rule      TEXT,
  score_method_version TEXT,
  status           TEXT NOT NULL DEFAULT 'DRAFT'
                   CHECK (status IN ('DRAFT','CONFIRMED','LOCKED','ARCHIVED')),
  source_name      TEXT,
  source_checksum  TEXT,
  approved_by      INTEGER REFERENCES app_user(user_id),
  approved_at      TEXT,
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 점수가 입력된 부서만을 임의로 모수로 삼지 않도록 평가대상 명부를 별도 동결한다.
CREATE TABLE IF NOT EXISTS dept_eval_cohort_member (
  cohort_member_id INTEGER PRIMARY KEY,
  dept_cycle_id    INTEGER NOT NULL REFERENCES dept_eval_cycle(dept_cycle_id),
  org_id           INTEGER NOT NULL REFERENCES dim_org(org_id),
  eligibility      TEXT NOT NULL DEFAULT 'INCLUDED' CHECK (eligibility IN ('INCLUDED','EXCLUDED')),
  reason           TEXT,
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (dept_cycle_id,org_id)
);
CREATE INDEX IF NOT EXISTS idx_dept_cohort_cycle ON dept_eval_cohort_member(dept_cycle_id,eligibility,org_id);

CREATE TABLE IF NOT EXISTS dept_eval_result (
  dept_result_id   INTEGER PRIMARY KEY,
  dept_cycle_id    INTEGER NOT NULL REFERENCES dept_eval_cycle(dept_cycle_id),
  org_id           INTEGER NOT NULL REFERENCES dim_org(org_id),
  raw_score        REAL,
  standardized_score REAL NOT NULL,
  score_precision  INTEGER NOT NULL DEFAULT 6,
  status           TEXT NOT NULL DEFAULT 'DRAFT'
                   CHECK (status IN ('DRAFT','CONFIRMED','LOCKED','EXCLUDED')),
  exclusion_reason TEXT,
  source_row_ref   TEXT,
  approved_by      INTEGER REFERENCES app_user(user_id),
  approved_at      TEXT,
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (dept_cycle_id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_dept_eval_rank ON dept_eval_result(dept_cycle_id, status, standardized_score DESC);

-- -----------------------------------------------------------------------------
-- C. 직급별 직무연구비 원문표와 보수용 인사 스냅샷
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bnd_rate_table (
  rate_table_id    INTEGER PRIMARY KEY,
  table_code       TEXT NOT NULL,
  version_label    TEXT NOT NULL,
  name             TEXT NOT NULL,
  source_title     TEXT NOT NULL,
  source_ref       TEXT,
  source_checksum  TEXT,
  amount_period    TEXT NOT NULL DEFAULT 'ANNUAL' CHECK (amount_period IN ('ANNUAL','MONTHLY','ONE_TIME')),
  reference_month  INTEGER NOT NULL DEFAULT 4 CHECK (reference_month BETWEEN 1 AND 12),
  reference_day    INTEGER NOT NULL DEFAULT 1 CHECK (reference_day BETWEEN 1 AND 31),
  baseline_mapping TEXT NOT NULL DEFAULT 'PENDING_APPROVAL'
                   CHECK (baseline_mapping IN ('PENDING_APPROVAL','APPROVED_AS_BND','REJECTED')),
  status           TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  effective_from   TEXT,
  effective_to     TEXT,
  note             TEXT,
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (table_code, version_label)
);

-- 원문 18행을 그대로 보존한다. 자동 매칭용 세분규칙은 승인된 보수 HR 이력과 함께 후속 버전에서 둔다.
CREATE TABLE IF NOT EXISTS bnd_rate_source_row (
  rate_id          INTEGER PRIMARY KEY,
  rate_table_id    INTEGER NOT NULL REFERENCES bnd_rate_table(rate_table_id),
  source_row_no    INTEGER NOT NULL,
  occupation_label TEXT NOT NULL,
  grade_label      TEXT,
  annual_amount_krw INTEGER NOT NULL CHECK (annual_amount_krw >= 0),
  source_occupation_label TEXT,
  source_grade_label TEXT,
  source_annual_amount_krw INTEGER CHECK (source_annual_amount_krw IS NULL OR source_annual_amount_krw >= 0),
  row_origin       TEXT NOT NULL DEFAULT 'ADMIN' CHECK (row_origin IN ('SOURCE','ADMIN')),
  match_code       TEXT,
  match_priority   INTEGER NOT NULL DEFAULT 100,
  is_active        INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (rate_table_id, source_row_no)
);

-- 평가용 mgr_role/job_family을 보수상 직종·직급으로 추정하지 않고, 4/1 유효 이력을 별도 보존한다.
CREATE TABLE IF NOT EXISTS staff_pay_assignment (
  pay_assignment_id INTEGER PRIMARY KEY,
  person_id        INTEGER NOT NULL REFERENCES dim_person(person_id),
  occupation_code TEXT NOT NULL,
  grade_code       TEXT,
  pay_position_code TEXT,
  valid_from       TEXT NOT NULL,
  valid_to         TEXT,
  is_primary       INTEGER NOT NULL DEFAULT 1 CHECK (is_primary IN (0,1)),
  source_name      TEXT,
  source_checksum  TEXT,
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_staff_pay_effective ON staff_pay_assignment(person_id, valid_from, valid_to, is_primary);

-- -----------------------------------------------------------------------------
-- D. 성과보상 정책(표준화 부서평가 10/80/10 × BND 300/100/0)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS reward_policy (
  policy_id        INTEGER PRIMARY KEY,
  policy_code      TEXT NOT NULL,
  version_label    TEXT NOT NULL,
  name             TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  score_basis      TEXT NOT NULL DEFAULT 'DEPT_STANDARDIZED_SCORE',
  population_unit TEXT NOT NULL DEFAULT 'DEPARTMENT' CHECK (population_unit IN ('DEPARTMENT')),
  ranking_direction TEXT NOT NULL DEFAULT 'DESC' CHECK (ranking_direction IN ('ASC','DESC')),
  quota_rounding   TEXT NOT NULL DEFAULT 'ROUND_HALF_UP'
                   CHECK (quota_rounding IN ('FLOOR','ROUND_HALF_UP','CEIL')),
  tie_policy       TEXT NOT NULL DEFAULT 'BLOCK_AT_BOUNDARY'
                   CHECK (tie_policy IN ('BLOCK_AT_BOUNDARY','PREDECLARED_SECONDARY_KEY','MANUAL_APPROVAL')),
  minimum_population INTEGER NOT NULL DEFAULT 10 CHECK (minimum_population >= 1),
  baseline_code    TEXT NOT NULL DEFAULT 'BND',
  baseline_semantics TEXT NOT NULL DEFAULT 'TOTAL_ENTITLEMENT'
                   CHECK (baseline_semantics IN ('TOTAL_ENTITLEMENT','ADDITIONAL_AMOUNT')),
  rate_table_id    INTEGER REFERENCES bnd_rate_table(rate_table_id),
  budget_cap_krw   INTEGER,
  clawback_mode    TEXT NOT NULL DEFAULT 'BLOCK'
                   CHECK (clawback_mode IN ('BLOCK','OFFSET_WITH_APPROVAL','NO_CLAWBACK')),
  effective_from   TEXT,
  effective_to     TEXT,
  decision_note    TEXT,
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (policy_code, version_label)
);

CREATE TABLE IF NOT EXISTS reward_policy_band (
  band_id          INTEGER PRIMARY KEY,
  policy_id        INTEGER NOT NULL REFERENCES reward_policy(policy_id),
  band_code        TEXT NOT NULL CHECK (band_code IN ('TOP','MIDDLE','BOTTOM')),
  label            TEXT NOT NULL,
  lower_percentile REAL NOT NULL CHECK (lower_percentile >= 0 AND lower_percentile <= 100),
  upper_percentile REAL NOT NULL CHECK (upper_percentile >= 0 AND upper_percentile <= 100),
  multiplier_bps   INTEGER NOT NULL CHECK (multiplier_bps >= 0),
  sort_order       INTEGER NOT NULL,
  row_version      INTEGER NOT NULL DEFAULT 1,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by       INTEGER REFERENCES app_user(user_id),
  updated_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (lower_percentile < upper_percentile),
  UNIQUE (policy_id, band_code),
  UNIQUE (policy_id, sort_order)
);

-- 산출 결과는 정책/점수/BND 원장을 snapshot으로 고정해 재현한다. 이번 관리자 화면은 SHADOW까지만 허용한다.
CREATE TABLE IF NOT EXISTS reward_run (
  run_id           INTEGER PRIMARY KEY,
  run_code         TEXT NOT NULL UNIQUE,
  policy_id        INTEGER NOT NULL REFERENCES reward_policy(policy_id),
  dept_cycle_id    INTEGER NOT NULL REFERENCES dept_eval_cycle(dept_cycle_id),
  status           TEXT NOT NULL DEFAULT 'DRAFT'
                   CHECK (status IN ('DRAFT','REVIEW_REQUIRED','READY','APPROVED','EXPORTED','CANCELLED')),
  eligible_org_count INTEGER,
  boundary_count   INTEGER,
  policy_snapshot  TEXT NOT NULL,
  score_snapshot_checksum TEXT,
  baseline_snapshot_checksum TEXT,
  total_base_krw   INTEGER,
  total_target_krw INTEGER,
  blocking_reason  TEXT,
  created_by       INTEGER REFERENCES app_user(user_id),
  created_at       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  approved_by      INTEGER REFERENCES app_user(user_id),
  approved_at      TEXT
);

CREATE TABLE IF NOT EXISTS reward_run_org_result (
  run_id           INTEGER NOT NULL REFERENCES reward_run(run_id),
  org_id           INTEGER NOT NULL REFERENCES dim_org(org_id),
  standardized_score REAL NOT NULL,
  ordinal_position INTEGER,
  competition_rank INTEGER,
  band_code        TEXT CHECK (band_code IN ('TOP','MIDDLE','BOTTOM')),
  multiplier_bps   INTEGER,
  tie_group        TEXT,
  resolution_note  TEXT,
  PRIMARY KEY (run_id, org_id)
);

CREATE TABLE IF NOT EXISTS reward_run_person_result (
  run_id           INTEGER NOT NULL REFERENCES reward_run(run_id),
  person_id        INTEGER NOT NULL REFERENCES dim_person(person_id),
  org_id_snapshot  INTEGER NOT NULL REFERENCES dim_org(org_id),
  base_amount_krw  INTEGER,
  target_amount_krw INTEGER,
  prior_paid_krw   INTEGER NOT NULL DEFAULT 0,
  net_payable_krw  INTEGER,
  eligibility      TEXT NOT NULL DEFAULT 'PENDING'
                   CHECK (eligibility IN ('ELIGIBLE','EXCLUDED','PENDING','BLOCKED')),
  reason           TEXT,
  PRIMARY KEY (run_id, person_id)
);

-- -----------------------------------------------------------------------------
-- E. 검수된 기준선 seed
-- -----------------------------------------------------------------------------
INSERT OR IGNORE INTO strategy_plan
  (plan_id,plan_code,name,version_label,status,effective_from,source_name,source_ref,source_checksum,source_verified_at,note)
VALUES
  (1,'KMU-VISION-2035-EDGE','국민대학교 중장기발전계획 KMU VISION 2035: EDGE','2026-06-09','DRAFT','2026-06-09',
   'KMUVISION2035EDGE_20260609.pdf','KMU VISION 2035 EDGE_INDESIGN/KMUVISION2035EDGE_20260609.pdf',
   '4c752f929cc8d105f541f63aa5d803084c1230be1d2c8630f18fc1cef02e767f',datetime('now'),
   '공식 문서의 과제·관련부서를 수입한 운영 매핑 초안. 주관/협업/개인담당은 관리자가 확정한다.');

-- 4대 발전전략
INSERT OR IGNORE INTO strategy_item
  (item_id,plan_id,parent_item_id,item_kind,item_code,name,source_page,sort_order)
VALUES
  (101,1,NULL,'STRATEGY','S1','수요자 중심 교육체계 구축',25,1),
  (102,1,NULL,'STRATEGY','S2','연구역량 강화 및 산학협력 확대',35,2),
  (103,1,NULL,'STRATEGY','S3','글로벌 역량 및 네트워크 강화',44,3),
  (104,1,NULL,'STRATEGY','S4','인프라 확충 및 사회적 책임경영',52,4);

-- 10대 핵심과제
INSERT OR IGNORE INTO strategy_item
  (item_id,plan_id,parent_item_id,item_kind,item_code,name,source_page,sort_order)
VALUES
  (201,1,101,'CORE_TASK','C1','수요자 중심 창의융복합 교육과정 운영',25,1),
  (202,1,101,'CORE_TASK','C2','맞춤형 교육지원 강화',29,2),
  (203,1,101,'CORE_TASK','C3','학생성장 전주기 지원체계 구축',32,3),
  (204,1,102,'CORE_TASK','C4','교내외 연구 활성화를 위한 기반 조성',35,4),
  (205,1,102,'CORE_TASK','C5','학생 연구경쟁력 제고',38,5),
  (206,1,102,'CORE_TASK','C6','산학협력 인프라 구축 및 성과 확산',41,6),
  (207,1,103,'CORE_TASK','C7','글로벌 인재 양성 체계 구축',44,7),
  (208,1,103,'CORE_TASK','C8','글로벌 협력체계 고도화',48,8),
  (209,1,104,'CORE_TASK','C9','성과관리체계 및 지속가능 인프라 구축 통한 경영 혁신',52,9),
  (210,1,104,'CORE_TASK','C10','지역사회 및 대학 간 상생 협력 강화',57,10);

-- 40개 실행과제 (PDF 상세 페이지 25~59)
INSERT OR IGNORE INTO strategy_item
  (item_id,plan_id,parent_item_id,item_kind,item_code,name,source_page,sort_order)
VALUES
  (1001,1,201,'EXECUTION_TASK','1-1','전공역량 강화를 위한 전공 교육과정 혁신',26,1),
  (1002,1,201,'EXECUTION_TASK','1-2','인재상 구현을 위한 핵심역량 기반 교양 교육과정 체계 구축',26,2),
  (1003,1,201,'EXECUTION_TASK','1-3','경계를 넘나드는 실용융합인재 양성 교육체계 고도화',27,3),
  (1004,1,201,'EXECUTION_TASK','1-4','공동체정신 함양을 위한 창의융복합 TEAM교육과정 운영',28,4),
  (1005,1,201,'EXECUTION_TASK','1-5','지역사회 문제해결을 위한 수요자 중심 교육 생태계 조성',28,5),
  (1006,1,202,'EXECUTION_TASK','2-1','교수학습 역량 강화 체계 구축',30,6),
  (1007,1,202,'EXECUTION_TASK','2-2','교육성과 진단 및 수요자 중심 환류체계 구축',30,7),
  (1008,1,202,'EXECUTION_TASK','2-3','미래사회에 대응하는 유연하고 창의적인 학사제도 운영',31,8),
  (1009,1,202,'EXECUTION_TASK','2-4','맞춤형 평생교육 학습 지원 체계 구축',31,9),
  (1010,1,203,'EXECUTION_TASK','3-1','진로 탐색 지원 및 기업가정신 기반 취창업 역량 강화',33,10),
  (1011,1,203,'EXECUTION_TASK','3-2','학생 마음건강 통합관리체계 구축',33,11),
  (1012,1,203,'EXECUTION_TASK','3-3','학생성공 전주기 종합지원체계 구축',34,12),
  (1013,1,204,'EXECUTION_TASK','4-1','연구자 중심의 연구지원 시스템 강화',36,13),
  (1014,1,204,'EXECUTION_TASK','4-2','연구 경쟁력 혁신을 위한 성과 지원 체계 고도화',36,14),
  (1015,1,204,'EXECUTION_TASK','4-3','미래선도형 기초연구 및 융합연구 중점 육성',37,15),
  (1016,1,204,'EXECUTION_TASK','4-4','첨단 연구 인프라 확충 및 연구환경 최적화',37,16),
  (1017,1,205,'EXECUTION_TASK','5-1','대학원 혁신을 통한 연구중심대학 거버넌스 체계 확립',39,17),
  (1018,1,205,'EXECUTION_TASK','5-2','연구중심 대학원 교육체계 고도화',39,18),
  (1019,1,205,'EXECUTION_TASK','5-3','학생 연구역량 함양 프로그램 확대',40,19),
  (1020,1,205,'EXECUTION_TASK','5-4','우수 연구인재 확보 및 지원체계 구축',40,20),
  (1021,1,206,'EXECUTION_TASK','6-1','미래신기술분야 인재양성 체계 고도화',42,21),
  (1022,1,206,'EXECUTION_TASK','6-2','맞춤형 기술사업화 및 창업지원',42,22),
  (1023,1,206,'EXECUTION_TASK','6-3','지속가능한 지산학연 공유 협업 체계 고도화',43,23),
  (1024,1,206,'EXECUTION_TASK','6-4','산학협력 생태계 및 클러스터 고도화',43,24),
  (1025,1,207,'EXECUTION_TASK','7-1','글로벌 경쟁력 강화를 위한 우수 인재 유치',45,25),
  (1026,1,207,'EXECUTION_TASK','7-2','외국인 유학생 교육 및 지원 체계 고도화',45,26),
  (1027,1,207,'EXECUTION_TASK','7-3','글로벌 역량 강화 프로그램 운영',46,27),
  (1028,1,207,'EXECUTION_TASK','7-4','글로벌 캠퍼스 창의융복합 교육모델 혁신',47,28),
  (1029,1,208,'EXECUTION_TASK','8-1','국제 교류협력 인프라 고도화',49,29),
  (1030,1,208,'EXECUTION_TASK','8-2','전략적 글로벌 홍보 및 브랜드 이미지 제고',49,30),
  (1031,1,208,'EXECUTION_TASK','8-3','글로벌 연구협력 활성화',50,31),
  (1032,1,208,'EXECUTION_TASK','8-4','글로벌 산학협력 네트워크 강화',51,32),
  (1033,1,209,'EXECUTION_TASK','9-1','성과중심 혁신 경영체계 구축',53,33),
  (1034,1,209,'EXECUTION_TASK','9-2','대학 브랜드 가치 제고 및 대외 경쟁력 강화',53,34),
  (1035,1,209,'EXECUTION_TASK','9-3','지속가능 성장을 위한 미래형 캠퍼스 구축',54,35),
  (1036,1,209,'EXECUTION_TASK','9-4','대학 네트워크 활성화 및 거버넌스 체계 강화',55,36),
  (1037,1,209,'EXECUTION_TASK','9-5','미래지향 지속가능 대학 발전 체계 확립',55,37),
  (1038,1,210,'EXECUTION_TASK','10-1','지역사회를 위한 교육·문화 프로그램 확대',58,38),
  (1039,1,210,'EXECUTION_TASK','10-2','사회공헌 프로그램 지원 및 개발 확대',58,39),
  (1040,1,210,'EXECUTION_TASK','10-3','지역사회 및 대학 간 공유협력 강화',59,40);

-- 관리자가 운영값을 수정해도 PDF 기준선은 별도 컴럼에 불변 보존한다.
UPDATE strategy_item
   SET source_item_code=item_code,source_name_raw=name,source_page_raw=source_page,row_origin='SOURCE'
 WHERE plan_id=1;

-- PDF의 '과제 및 성과지표 관련부서' 40/40 전사. 원문에는 주관/협업 구분이 없어 RELATED로 적재한다.
-- 정확히 일치하는 조직명은 아래 UPDATE로 FK를 해소하고, 집합표현/미등록 조직은 label 상태로 검수한다.
INSERT INTO strategy_org_map
  (item_id,target_type,target_label,responsibility,source_note)
VALUES
  (1001,'UNRESOLVED_LABEL','교무팀','RELATED','KMU VISION 2035 p26'),
  (1001,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p26'),
  (1001,'UNRESOLVED_LABEL','교직과정부','RELATED','KMU VISION 2035 p26'),
  (1001,'UNRESOLVED_LABEL','RISE사업단','RELATED','KMU VISION 2035 p26'),
  (1001,'UNRESOLVED_LABEL','성과관리팀','RELATED','KMU VISION 2035 p26'),
  (1002,'UNRESOLVED_LABEL','교무팀','RELATED','KMU VISION 2035 p26'),
  (1002,'UNRESOLVED_LABEL','교양대학','RELATED','KMU VISION 2035 p26'),
  (1002,'UNRESOLVED_LABEL','홍보팀','RELATED','KMU VISION 2035 p26'),
  (1002,'UNRESOLVED_LABEL','성과관리팀','RELATED','KMU VISION 2035 p26'),
  (1003,'UNRESOLVED_LABEL','교무팀','RELATED','KMU VISION 2035 p27'),
  (1003,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p27'),
  (1003,'UNRESOLVED_LABEL','교직과정부','RELATED','KMU VISION 2035 p27'),
  (1003,'UNRESOLVED_LABEL','RISE사업단','RELATED','KMU VISION 2035 p27'),
  (1003,'UNRESOLVED_LABEL','성과관리팀','RELATED','KMU VISION 2035 p27'),
  (1004,'UNRESOLVED_LABEL','교무팀','RELATED','KMU VISION 2035 p28'),
  (1004,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p28'),
  (1004,'UNRESOLVED_LABEL','TEAM교육인증센터','RELATED','KMU VISION 2035 p28'),
  (1004,'UNRESOLVED_LABEL','대학혁신추진단','RELATED','KMU VISION 2035 p28'),
  (1004,'UNRESOLVED_LABEL','성과관리팀','RELATED','KMU VISION 2035 p28'),
  (1005,'UNRESOLVED_LABEL','교무팀','RELATED','KMU VISION 2035 p28'),
  (1005,'UNRESOLVED_LABEL','TEAM교육인증센터','RELATED','KMU VISION 2035 p28'),
  (1005,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p28'),
  (1005,'UNRESOLVED_LABEL','대학혁신추진단','RELATED','KMU VISION 2035 p28'),
  (1005,'UNRESOLVED_LABEL','RISE사업단','RELATED','KMU VISION 2035 p28'),
  (1006,'UNRESOLVED_LABEL','교수학습개발센터','RELATED','KMU VISION 2035 p30'),
  (1006,'UNRESOLVED_LABEL','교무팀','RELATED','KMU VISION 2035 p30'),
  (1006,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p30'),
  (1007,'UNRESOLVED_LABEL','성과관리팀','RELATED','KMU VISION 2035 p30'),
  (1007,'UNRESOLVED_LABEL','교무팀','RELATED','KMU VISION 2035 p30'),
  (1007,'UNRESOLVED_LABEL','교원지원팀','RELATED','KMU VISION 2035 p30'),
  (1007,'UNRESOLVED_LABEL','학생생활상담센터','RELATED','KMU VISION 2035 p30'),
  (1007,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p30'),
  (1008,'UNRESOLVED_LABEL','교무팀','RELATED','KMU VISION 2035 p31'),
  (1008,'UNRESOLVED_LABEL','성과관리팀','RELATED','KMU VISION 2035 p31'),
  (1008,'UNRESOLVED_LABEL','교수학습개발센터','RELATED','KMU VISION 2035 p31'),
  (1008,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p31'),
  (1009,'UNRESOLVED_LABEL','미래인재교육원','RELATED','KMU VISION 2035 p31'),
  (1009,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p31'),
  (1009,'UNRESOLVED_LABEL','RISE사업단','RELATED','KMU VISION 2035 p31'),
  (1009,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p31'),
  (1010,'UNRESOLVED_LABEL','경력개발지원단','RELATED','KMU VISION 2035 p33'),
  (1010,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p33'),
  (1010,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p33'),
  (1010,'UNRESOLVED_LABEL','기업가정신창업허브','RELATED','KMU VISION 2035 p33'),
  (1010,'UNRESOLVED_LABEL','RISE사업단','RELATED','KMU VISION 2035 p33'),
  (1011,'UNRESOLVED_LABEL','학생생활상담센터','RELATED','KMU VISION 2035 p33'),
  (1011,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p33'),
  (1011,'UNRESOLVED_LABEL','학생지원팀','RELATED','KMU VISION 2035 p33'),
  (1012,'UNRESOLVED_LABEL','입학팀','RELATED','KMU VISION 2035 p34'),
  (1012,'UNRESOLVED_LABEL','학생지원팀','RELATED','KMU VISION 2035 p34'),
  (1012,'UNRESOLVED_LABEL','생활관','RELATED','KMU VISION 2035 p34'),
  (1012,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p34'),
  (1012,'UNRESOLVED_LABEL','예산팀','RELATED','KMU VISION 2035 p34'),
  (1013,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p36'),
  (1013,'UNRESOLVED_LABEL','국민연구원','RELATED','KMU VISION 2035 p36'),
  (1013,'UNRESOLVED_LABEL','성곡도서관','RELATED','KMU VISION 2035 p36'),
  (1013,'UNRESOLVED_LABEL','교원지원팀','RELATED','KMU VISION 2035 p36'),
  (1014,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p36'),
  (1014,'UNRESOLVED_LABEL','국민연구원','RELATED','KMU VISION 2035 p36'),
  (1014,'UNRESOLVED_LABEL','교원지원팀','RELATED','KMU VISION 2035 p36'),
  (1014,'UNRESOLVED_LABEL','전략기획팀','RELATED','KMU VISION 2035 p36'),
  (1015,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p37'),
  (1016,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p37'),
  (1016,'UNRESOLVED_LABEL','공동기기원','RELATED','KMU VISION 2035 p37'),
  (1016,'UNRESOLVED_LABEL','시설팀','RELATED','KMU VISION 2035 p37'),
  (1016,'UNRESOLVED_LABEL','안전관리팀','RELATED','KMU VISION 2035 p37'),
  (1016,'UNRESOLVED_LABEL','구매관재팀','RELATED','KMU VISION 2035 p37'),
  (1016,'UNRESOLVED_LABEL','정보통신처','RELATED','KMU VISION 2035 p37'),
  (1017,'UNRESOLVED_LABEL','대학원 발전기획팀','RELATED','KMU VISION 2035 p39'),
  (1017,'ORG_GROUP','각 대학원','RELATED','KMU VISION 2035 p39'),
  (1017,'UNRESOLVED_LABEL','국민연구원','RELATED','KMU VISION 2035 p39'),
  (1017,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p39'),
  (1018,'UNRESOLVED_LABEL','대학원 발전기획팀','RELATED','KMU VISION 2035 p39'),
  (1018,'ORG_GROUP','각 대학원','RELATED','KMU VISION 2035 p39'),
  (1018,'UNRESOLVED_LABEL','국민연구원','RELATED','KMU VISION 2035 p39'),
  (1018,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p39'),
  (1019,'UNRESOLVED_LABEL','대학원 발전기획팀','RELATED','KMU VISION 2035 p40'),
  (1019,'ORG_GROUP','각 대학원','RELATED','KMU VISION 2035 p40'),
  (1019,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p40'),
  (1019,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p40'),
  (1020,'UNRESOLVED_LABEL','대학원 발전기획팀','RELATED','KMU VISION 2035 p40'),
  (1020,'ORG_GROUP','각 대학원','RELATED','KMU VISION 2035 p40'),
  (1020,'UNRESOLVED_LABEL','국민연구원','RELATED','KMU VISION 2035 p40'),
  (1020,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p40'),
  (1021,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p42'),
  (1021,'UNRESOLVED_LABEL','RISE사업단','RELATED','KMU VISION 2035 p42'),
  (1021,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p42'),
  (1022,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p42'),
  (1022,'UNRESOLVED_LABEL','RISE사업단','RELATED','KMU VISION 2035 p42'),
  (1022,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p42'),
  (1023,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p43'),
  (1023,'UNRESOLVED_LABEL','RISE사업단','RELATED','KMU VISION 2035 p43'),
  (1024,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p43'),
  (1024,'UNRESOLVED_LABEL','RISE사업단','RELATED','KMU VISION 2035 p43'),
  (1025,'UNRESOLVED_LABEL','국제교류팀','RELATED','KMU VISION 2035 p45'),
  (1025,'UNRESOLVED_LABEL','국제교육원','RELATED','KMU VISION 2035 p45'),
  (1025,'UNRESOLVED_LABEL','외국인유학생지원센터','RELATED','KMU VISION 2035 p45'),
  (1025,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p45'),
  (1026,'UNRESOLVED_LABEL','국제교류팀','RELATED','KMU VISION 2035 p45'),
  (1026,'UNRESOLVED_LABEL','국제교육원','RELATED','KMU VISION 2035 p45'),
  (1026,'UNRESOLVED_LABEL','외국인유학생지원센터','RELATED','KMU VISION 2035 p45'),
  (1026,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p45'),
  (1027,'UNRESOLVED_LABEL','국제교류팀','RELATED','KMU VISION 2035 p46'),
  (1027,'UNRESOLVED_LABEL','국제교육원','RELATED','KMU VISION 2035 p46'),
  (1027,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p46'),
  (1027,'ORG_GROUP','각 대학원','RELATED','KMU VISION 2035 p46'),
  (1028,'UNRESOLVED_LABEL','국제교류팀','RELATED','KMU VISION 2035 p47'),
  (1028,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p47'),
  (1028,'ORG_GROUP','각 대학원','RELATED','KMU VISION 2035 p47'),
  (1028,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p47'),
  (1029,'UNRESOLVED_LABEL','국제교류팀','RELATED','KMU VISION 2035 p49'),
  (1029,'UNRESOLVED_LABEL','국제교육원','RELATED','KMU VISION 2035 p49'),
  (1029,'UNRESOLVED_LABEL','교원지원팀','RELATED','KMU VISION 2035 p49'),
  (1029,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p49'),
  (1030,'UNRESOLVED_LABEL','국제교류팀','RELATED','KMU VISION 2035 p49'),
  (1030,'UNRESOLVED_LABEL','국제교육원','RELATED','KMU VISION 2035 p49'),
  (1030,'UNRESOLVED_LABEL','홍보팀','RELATED','KMU VISION 2035 p49'),
  (1030,'UNRESOLVED_LABEL','대외협력팀','RELATED','KMU VISION 2035 p49'),
  (1030,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p49'),
  (1030,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p49'),
  (1030,'ORG_GROUP','각 대학원','RELATED','KMU VISION 2035 p49'),
  (1031,'ORG_GROUP','각 대학원','RELATED','KMU VISION 2035 p50'),
  (1031,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p50'),
  (1031,'UNRESOLVED_LABEL','국민연구원','RELATED','KMU VISION 2035 p50'),
  (1032,'UNRESOLVED_LABEL','산학협력단','RELATED','KMU VISION 2035 p51'),
  (1033,'ALL_ORGS','대학 전체 부서','RELATED','KMU VISION 2035 p53'),
  (1034,'UNRESOLVED_LABEL','성과관리팀','RELATED','KMU VISION 2035 p53'),
  (1034,'UNRESOLVED_LABEL','홍보팀','RELATED','KMU VISION 2035 p53'),
  (1034,'ALL_ORGS','대학 전체 부서','RELATED','KMU VISION 2035 p53'),
  (1035,'UNRESOLVED_LABEL','시설팀','RELATED','KMU VISION 2035 p54'),
  (1035,'UNRESOLVED_LABEL','정보기획팀','RELATED','KMU VISION 2035 p54'),
  (1035,'UNRESOLVED_LABEL','생활관','RELATED','KMU VISION 2035 p54'),
  (1035,'UNRESOLVED_LABEL','교무팀','RELATED','KMU VISION 2035 p54'),
  (1035,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p54'),
  (1036,'UNRESOLVED_LABEL','홍보팀','RELATED','KMU VISION 2035 p55'),
  (1036,'UNRESOLVED_LABEL','대외협력팀','RELATED','KMU VISION 2035 p55'),
  (1036,'ALL_ORGS','대학 전체 부서','RELATED','KMU VISION 2035 p55'),
  (1037,'UNRESOLVED_LABEL','전략기획팀','RELATED','KMU VISION 2035 p55'),
  (1037,'UNRESOLVED_LABEL','예산팀','RELATED','KMU VISION 2035 p55'),
  (1037,'UNRESOLVED_LABEL','재무팀','RELATED','KMU VISION 2035 p55'),
  (1037,'UNRESOLVED_LABEL','산학지원팀','RELATED','KMU VISION 2035 p55'),
  (1037,'UNRESOLVED_LABEL','산학재무팀','RELATED','KMU VISION 2035 p55'),
  (1037,'UNRESOLVED_LABEL','구매관재팀','RELATED','KMU VISION 2035 p55'),
  (1037,'UNRESOLVED_LABEL','안전관리팀','RELATED','KMU VISION 2035 p55'),
  (1037,'UNRESOLVED_LABEL','대외협력팀','RELATED','KMU VISION 2035 p55'),
  (1037,'ORG_GROUP','각 사업단','RELATED','KMU VISION 2035 p55'),
  (1037,'ALL_ORGS','대학 전체 부서','RELATED','KMU VISION 2035 p55'),
  (1038,'UNRESOLVED_LABEL','명원박물관','RELATED','KMU VISION 2035 p58'),
  (1038,'UNRESOLVED_LABEL','RISE사업단','RELATED','KMU VISION 2035 p58'),
  (1038,'UNRESOLVED_LABEL','정보기획팀','RELATED','KMU VISION 2035 p58'),
  (1038,'ORG_GROUP','예술대학·교육학과 등 관련 단과대학','RELATED','KMU VISION 2035 p58; raw: 예술대학·교육학과 등 관련 단과대학 등'),
  (1039,'UNRESOLVED_LABEL','학생지원팀','RELATED','KMU VISION 2035 p58'),
  (1039,'ORG_GROUP','단과대학','RELATED','KMU VISION 2035 p58'),
  (1039,'ORG_GROUP','대학원','RELATED','KMU VISION 2035 p58'),
  (1040,'ORG_GROUP','사업단','RELATED','KMU VISION 2035 p59; raw: 사업단, 전략기획팀 등 / 대학 전체 부서'),
  (1040,'UNRESOLVED_LABEL','전략기획팀','RELATED','KMU VISION 2035 p59; raw: 전략기획팀 등'),
  (1040,'ALL_ORGS','대학 전체 부서','RELATED','KMU VISION 2035 p59');

-- 현재 dim_org의 정확한 명칭만 자동해소한다. 유사명(교무팀↔교학팀 등)은 임의 매핑하지 않는다.
UPDATE strategy_org_map
   SET org_id=(SELECT MIN(o.org_id) FROM dim_org o WHERE o.name=strategy_org_map.target_label AND o.is_active=1),
       target_type='ORG'
 WHERE target_type='UNRESOLVED_LABEL'
   AND EXISTS (SELECT 1 FROM dim_org o WHERE o.name=strategy_org_map.target_label AND o.is_active=1);

-- 공식 대학계획 기준선 18개 KPI. 계획 상세의 예시 KPI는 실행과제별 관리자가 후속 등록한다.
INSERT OR IGNORE INTO strategy_kpi
  (kpi_id,plan_id,item_id,kpi_code,name,kpi_level,unit,direction,direction_basis,is_official,source_system)
VALUES
  (1,1,101,'U-S1-01','유지충원율','UNIVERSITY','%','UP','INFERRED',1,'KMU VISION 2035 p60'),
  (2,1,101,'U-S1-02','현장실습참여 학생 수','UNIVERSITY','명','UP','INFERRED',1,'KMU VISION 2035 p60'),
  (3,1,101,'U-S1-03','교육만족도 지수','UNIVERSITY','점','UP','INFERRED',1,'KMU VISION 2035 p60'),
  (4,1,101,'U-S1-04','중도탈락 학생 비율','UNIVERSITY','%','DOWN','INFERRED',1,'KMU VISION 2035 p60'),
  (5,1,101,'U-S1-05','취업률','UNIVERSITY','%','UP','INFERRED',1,'KMU VISION 2035 p60'),
  (6,1,102,'U-S2-01','전임교원 확보율','UNIVERSITY','%','UP','INFERRED',1,'KMU VISION 2035 p60'),
  (7,1,102,'U-S2-02','전임교원 1인당 외부연구비','UNIVERSITY','천원','UP','INFERRED',1,'KMU VISION 2035 p60'),
  (8,1,102,'U-S2-03','SCI급 논문 게재 실적','UNIVERSITY','편','UP','INFERRED',1,'KMU VISION 2035 p60'),
  (9,1,102,'U-S2-04','교수 1인당 산학공동 연구비','UNIVERSITY','천원','UP','INFERRED',1,'KMU VISION 2035 p60'),
  (10,1,102,'U-S2-05','대학 창업펀드조성 및 운영','UNIVERSITY','억원','UP','INFERRED',1,'KMU VISION 2035 p60'),
  (11,1,102,'U-S2-06','기술이전 수입료','UNIVERSITY','천원','UP','INFERRED',1,'KMU VISION 2035 p60'),
  (12,1,103,'U-S3-01','학부 외국인 학생 비율','UNIVERSITY','%','UP','INFERRED',1,'KMU VISION 2035 p61'),
  (13,1,103,'U-S3-02','국내방문 외국인 교환 학생 수','UNIVERSITY','명','UP','INFERRED',1,'KMU VISION 2035 p61'),
  (14,1,103,'U-S3-03','해외파견 학부 학생 수','UNIVERSITY','명','UP','INFERRED',1,'KMU VISION 2035 p61'),
  (15,1,104,'U-S4-01','K-SVI','UNIVERSITY',NULL,'UP','INFERRED',1,'KMU VISION 2035 p61'),
  (16,1,104,'U-S4-02','교육비 환원율','UNIVERSITY','%','UP','INFERRED',1,'KMU VISION 2035 p61'),
  (17,1,104,'U-S4-03','기숙사 수용율','UNIVERSITY','%','UP','INFERRED',1,'KMU VISION 2035 p61'),
  (18,1,104,'U-S4-04','교사 확보율','UNIVERSITY','%','UP','INFERRED',1,'KMU VISION 2035 p61');

UPDATE strategy_kpi
   SET source_name_raw=name,source_unit_raw=unit,row_origin='SOURCE'
 WHERE plan_id=1 AND is_official=1;

-- p60~61 공식 연도목표 18×5=90셀. target_text에 표기 원문을 함께 보존한다.
INSERT OR IGNORE INTO strategy_kpi_target
  (kpi_id,target_year,period_code,target_value,target_text,status)
VALUES
  (1,2025,'ANNUAL',99.92,'99.92%','APPROVED'),(1,2026,'ANNUAL',100.42,'100.42%','APPROVED'),(1,2027,'ANNUAL',100.92,'100.92%','APPROVED'),(1,2028,'ANNUAL',101.42,'101.42%','APPROVED'),(1,2029,'ANNUAL',101.93,'101.93%','APPROVED'),
  (2,2025,'ANNUAL',400,'400명','APPROVED'),(2,2026,'ANNUAL',430,'430명','APPROVED'),(2,2027,'ANNUAL',460,'460명','APPROVED'),(2,2028,'ANNUAL',485,'485명','APPROVED'),(2,2029,'ANNUAL',500,'500명','APPROVED'),
  (3,2025,'ANNUAL',3.20,'3.20점','APPROVED'),(3,2026,'ANNUAL',3.23,'3.23점','APPROVED'),(3,2027,'ANNUAL',3.27,'3.27점','APPROVED'),(3,2028,'ANNUAL',3.30,'3.30점','APPROVED'),(3,2029,'ANNUAL',3.33,'3.33점','APPROVED'),
  (4,2025,'ANNUAL',3.12,'3.12%','APPROVED'),(4,2026,'ANNUAL',3.05,'3.05%','APPROVED'),(4,2027,'ANNUAL',2.98,'2.98%','APPROVED'),(4,2028,'ANNUAL',2.941,'2.941%','APPROVED'),(4,2029,'ANNUAL',2.85,'2.85%','APPROVED'),
  (5,2025,'ANNUAL',69.0,'69.0%','APPROVED'),(5,2026,'ANNUAL',69.3,'69.3%','APPROVED'),(5,2027,'ANNUAL',69.6,'69.6%','APPROVED'),(5,2028,'ANNUAL',69.8,'69.8%','APPROVED'),(5,2029,'ANNUAL',70.0,'70.0%','APPROVED'),
  (6,2025,'ANNUAL',73.11,'73.11%','APPROVED'),(6,2026,'ANNUAL',74.57,'74.57%','APPROVED'),(6,2027,'ANNUAL',75.32,'75.32%','APPROVED'),(6,2028,'ANNUAL',76.07,'76.07%','APPROVED'),(6,2029,'ANNUAL',76.83,'76.83%','APPROVED'),
  (7,2025,'ANNUAL',104723.5,'104,723.5천원','APPROVED'),(7,2026,'ANNUAL',105770.7,'105,770.7천원','APPROVED'),(7,2027,'ANNUAL',106828.4,'106,828.4천원','APPROVED'),(7,2028,'ANNUAL',107896.7,'107,896.7천원','APPROVED'),(7,2029,'ANNUAL',108975.7,'108,975.7천원','APPROVED'),
  (8,2025,'ANNUAL',0.36,'0.36편','APPROVED'),(8,2026,'ANNUAL',0.36,'0.36편','APPROVED'),(8,2027,'ANNUAL',0.37,'0.37편','APPROVED'),(8,2028,'ANNUAL',0.38,'0.38편','APPROVED'),(8,2029,'ANNUAL',0.39,'0.39편','APPROVED'),
  (9,2025,'ANNUAL',39591.5,'39,591.5천원','APPROVED'),(9,2026,'ANNUAL',39789.4,'39,789.4천원','APPROVED'),(9,2027,'ANNUAL',39988.4,'39,988.4천원','APPROVED'),(9,2028,'ANNUAL',40188.3,'40,188.3천원','APPROVED'),(9,2029,'ANNUAL',40389.3,'40,389.3천원','APPROVED'),
  (10,2025,'ANNUAL',30.9,'30.9억원','APPROVED'),(10,2026,'ANNUAL',40.0,'40.0억원','APPROVED'),(10,2027,'ANNUAL',50.0,'50.0억원','APPROVED'),(10,2028,'ANNUAL',55.0,'55.0억원','APPROVED'),(10,2029,'ANNUAL',60.0,'60.0억원','APPROVED'),
  (11,2025,'ANNUAL',2222707.0,'2,222,707.0천원','APPROVED'),(11,2026,'ANNUAL',2244934.1,'2,244,934.1천원','APPROVED'),(11,2027,'ANNUAL',2267383.4,'2,267,383.4천원','APPROVED'),(11,2028,'ANNUAL',2290057.2,'2,290,057.2천원','APPROVED'),(11,2029,'ANNUAL',2312957.8,'2,312,957.8천원','APPROVED'),
  (12,2025,'ANNUAL',7.32,'7.32%','APPROVED'),(12,2026,'ANNUAL',7.67,'7.67%','APPROVED'),(12,2027,'ANNUAL',8.01,'8.01%','APPROVED'),(12,2028,'ANNUAL',8.35,'8.35%','APPROVED'),(12,2029,'ANNUAL',8.69,'8.69%','APPROVED'),
  (13,2025,'ANNUAL',1377,'1,377명','APPROVED'),(13,2026,'ANNUAL',1390,'1,390명','APPROVED'),(13,2027,'ANNUAL',1404,'1,404명','APPROVED'),(13,2028,'ANNUAL',1418,'1,418명','APPROVED'),(13,2029,'ANNUAL',1433,'1,433명','APPROVED'),
  (14,2025,'ANNUAL',744,'744명','APPROVED'),(14,2026,'ANNUAL',752,'752명','APPROVED'),(14,2027,'ANNUAL',759,'759명','APPROVED'),(14,2028,'ANNUAL',767,'767명','APPROVED'),(14,2029,'ANNUAL',775,'775명','APPROVED'),
  (15,2025,'ANNUAL',3.90,'3.90','APPROVED'),(15,2026,'ANNUAL',3.94,'3.94','APPROVED'),(15,2027,'ANNUAL',3.98,'3.98','APPROVED'),(15,2028,'ANNUAL',4.02,'4.02','APPROVED'),(15,2029,'ANNUAL',4.06,'4.06','APPROVED'),
  (16,2025,'ANNUAL',218.96,'218.96%','APPROVED'),(16,2026,'ANNUAL',221.15,'221.15%','APPROVED'),(16,2027,'ANNUAL',223.36,'223.36%','APPROVED'),(16,2028,'ANNUAL',225.59,'225.59%','APPROVED'),(16,2029,'ANNUAL',227.85,'227.85%','APPROVED'),
  (17,2025,'ANNUAL',13.67,'13.67%','APPROVED'),(17,2026,'ANNUAL',14.16,'14.16%','APPROVED'),(17,2027,'ANNUAL',14.65,'14.65%','APPROVED'),(17,2028,'ANNUAL',15.14,'15.14%','APPROVED'),(17,2029,'ANNUAL',15.63,'15.63%','APPROVED'),
  (18,2025,'ANNUAL',155.64,'155.64%','APPROVED'),(18,2026,'ANNUAL',157.20,'157.20%','APPROVED'),(18,2027,'ANNUAL',158.77,'158.77%','APPROVED'),(18,2028,'ANNUAL',160.36,'160.36%','APPROVED'),(18,2029,'ANNUAL',161.96,'161.96%','APPROVED');

UPDATE strategy_kpi_target
   SET source_target_value=target_value,source_target_text=target_text,row_origin='SOURCE'
 WHERE kpi_id IN (SELECT kpi_id FROM strategy_kpi WHERE plan_id=1 AND is_official=1);

-- 사진으로 확인한 원문표(변조 방지를 위해 이미지 checksum 보존).
INSERT OR IGNORE INTO bnd_rate_table
  (rate_table_id,table_code,version_label,name,source_title,source_ref,source_checksum,amount_period,reference_month,reference_day,baseline_mapping,status,effective_from,note)
VALUES
  (1,'JOB-RESEARCH-ALLOWANCE','IMG-2287','직무연구비 연간 기준금액',
   '29. 보수규정 제15조의 8 별표 제15-5호(직무연구비)','IMG_2287.JPG',
   'c8639db5bab2dd0d541f53c96a41a95c9ab5fb183d7f93273aaf9815bd5cff06',
   'ANNUAL',4,1,'PENDING_APPROVAL','DRAFT',NULL,
   '원문은 직무연구비 표이다. BND 기준액 사용은 별도 승인 매핑으로 남긴다.');

INSERT OR IGNORE INTO bnd_rate_source_row
  (rate_id,rate_table_id,source_row_no,occupation_label,grade_label,annual_amount_krw,match_code,match_priority)
VALUES
  (1,1,1,'일반직·기술직','2, 3, 4, 5급(실, 부, 팀장)',2050000,'GENERAL_TECH_LEAD_OR_G2_G4',10),
  (2,1,2,'일반직·기술직','5급',1800000,'GENERAL_TECH_G5',20),
  (3,1,3,'일반직·기술직','6급',1600000,'GENERAL_TECH_G6',20),
  (4,1,4,'일반직·기술직','7급',800000,'GENERAL_TECH_G7',20),
  (5,1,5,'일반직·기술직','8급',650000,'GENERAL_TECH_G8',20),
  (6,1,6,'일반직·기술직','9급',500000,'GENERAL_TECH_G9',20),
  (7,1,7,'기술기능직','6등급',800000,'TECH_FUNCTIONAL_F6',20),
  (8,1,8,'기술기능직','7등급',650000,'TECH_FUNCTIONAL_F7',20),
  (9,1,9,'기술기능직','8등급',500000,'TECH_FUNCTIONAL_F8',20),
  (10,1,10,'기술기능직','9등급(A,B)',500000,'TECH_FUNCTIONAL_F9_AB',20),
  (11,1,11,'일반기능직','6등급',500000,'GENERAL_FUNCTIONAL_F6',20),
  (12,1,12,'일반기능직','7등급',500000,'GENERAL_FUNCTIONAL_F7',20),
  (13,1,13,'일반기능직','8등급',500000,'GENERAL_FUNCTIONAL_F8',20),
  (14,1,14,'일반기능직','9등급(A,B)',350000,'GENERAL_FUNCTIONAL_F9_AB',20),
  (15,1,15,'행정기능직',NULL,500000,'ADMIN_FUNCTIONAL_ANY',30),
  (16,1,16,'고용원',NULL,350000,'EMPLOYEE_ANY',30),
  (17,1,17,'수습직원',NULL,350000,'PROBATIONARY_ANY',30),
  (18,1,18,'계약직원',NULL,350000,'CONTRACT_ANY',30);

UPDATE bnd_rate_source_row
   SET source_occupation_label=occupation_label,source_grade_label=grade_label,
       source_annual_amount_krw=annual_amount_krw,row_origin='SOURCE'
 WHERE rate_table_id=1;

-- 사용자 확인값: 부서 표준화점수 기준 상위10%=300%, 중간80%=100%, 하위10%=0%.
-- 동점·quota rounding·직무연구비→BND 매핑은 정식 운영지침 확인 전 DRAFT/SHADOW로 둔다.
INSERT OR IGNORE INTO reward_policy
  (policy_id,policy_code,version_label,name,status,score_basis,population_unit,ranking_direction,
   quota_rounding,tie_policy,minimum_population,baseline_code,baseline_semantics,rate_table_id,
   clawback_mode,decision_note)
VALUES
  (1,'BND-DEPT-STANDARDIZED','2026-DRAFT-1','부서평가 표준화점수 연계 BND 차등보상','DRAFT',
   'DEPT_STANDARDIZED_SCORE','DEPARTMENT','DESC','ROUND_HALF_UP','BLOCK_AT_BOUNDARY',10,
   'BND','TOTAL_ENTITLEMENT',1,'BLOCK',
   '업무 확인값: TOP 300%, MIDDLE 100%, BOTTOM 0%. 동점·10% 인원절사와 직무연구비의 BND 매핑 승인은 미확정.');

INSERT OR IGNORE INTO reward_policy_band
  (band_id,policy_id,band_code,label,lower_percentile,upper_percentile,multiplier_bps,sort_order)
VALUES
  (1,1,'TOP','상위 10%',0,10,30000,1),
  (2,1,'MIDDLE','중간 80%',10,90,10000,2),
  (3,1,'BOTTOM','하위 10%',90,100,0,3);

INSERT OR IGNORE INTO dept_eval_cycle
  (dept_cycle_id,cycle_code,name,cohort_rule,score_method_version,status,source_name)
VALUES
  (1,'2026-BND-SHADOW','2026 부서평가 성과보상 SHADOW','최종 승인 표준화점수가 있는 부서','PASSTHROUGH-v1','DRAFT','성과관리팀 입력 대기');
