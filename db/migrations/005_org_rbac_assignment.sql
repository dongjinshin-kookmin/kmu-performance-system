-- 005_org_rbac_assignment.sql — E2 위계·E1 직위·U-S3 역할·D10 권한·D11 배정테이블(스키마만).
-- 규율: 트랜잭션문 금지(러너가 BEGIN/COMMIT). 전부 IF NOT EXISTS/가산 ALTER/INSERT OR IGNORE/IS NULL 가드 → 양경로(기존DB·fresh) 멱등.
-- 주의: 러너가 커넥션에 foreign_keys=ON 을 이미 세팅하므로 FK 는 이 마이그레이션 실행 중 강제된다.
--       fresh 경로에선 seed 前이라 대학본부(HQ)·팀이 아직 없다 → OFFICE 행은 parent_id=NULL 로 넣고 뒤에서 해소(하드코딩 FK 금지).
PRAGMA foreign_keys = ON;

-- (A) 조직위계 표식 -------------------------------------------------------------
ALTER TABLE dim_org ADD COLUMN org_class TEXT;   -- HQ/OFFICE/TEAM/DISPATCH/ATTACHED
CREATE INDEX IF NOT EXISTS idx_org_class ON dim_org(org_class);
UPDATE dim_org SET org_class='HQ'   WHERE org_class IS NULL AND org_kind='ADMIN' AND level='본부';
UPDATE dim_org SET org_class='TEAM' WHERE org_class IS NULL AND org_kind='ADMIN' AND level='부서';

-- (B) 처(OFFICE) 10행 — dept_type 별 1개. 부모(대학본부)는 아래 UPDATE 로 해소(fresh 에선 seed 가 재확정).
--     parent_id 를 리터럴로 박으면 fresh 경로에서 HQ 부재 → FK 위반으로 실패하므로 NULL 삽입.
INSERT OR IGNORE INTO dim_org (org_id,org_code,name,org_kind,level,parent_id,dept_type,org_class,sort_order,is_active) VALUES
 (901,'OFF-ACAD_AFF','교무처','ADMIN','처',NULL,'ACAD_AFF','OFFICE',101,1),
 (902,'OFF-ADMISSION','입학홍보처','ADMIN','처',NULL,'ADMISSION','OFFICE',102,1),
 (903,'OFF-RESEARCH_SUP','연구산학처','ADMIN','처',NULL,'RESEARCH_SUP','OFFICE',103,1),
 (904,'OFF-CAREER','취업지원처','ADMIN','처',NULL,'CAREER','OFFICE',104,1),
 (905,'OFF-GENERAL_FIN','총무처','ADMIN','처',NULL,'GENERAL_FIN','OFFICE',105,1),
 (906,'OFF-FACILITY','시설안전처','ADMIN','처',NULL,'FACILITY','OFFICE',106,1),
 (907,'OFF-STUDENT_SUP','학생지원처','ADMIN','처',NULL,'STUDENT_SUP','OFFICE',107,1),
 (908,'OFF-IT','정보전산처','ADMIN','처',NULL,'IT','OFFICE',108,1),
 (909,'OFF-INTL','국제교류처','ADMIN','처',NULL,'INTL','OFFICE',109,1),
 (910,'OFF-PLANNING','기획처','ADMIN','처',NULL,'PLANNING','OFFICE',110,1);
-- 처의 부모 = 대학본부(HQ). 기존DB: HQ(66) 로 해소. fresh: 서브쿼리가 NULL → 그대로 NULL(seed 가 재확정).
UPDATE dim_org SET parent_id=(SELECT h.org_id FROM dim_org h WHERE h.org_kind='ADMIN' AND h.level='본부' LIMIT 1)
 WHERE org_class='OFFICE' AND parent_id IS NULL;
-- 팀(TEAM)을 dept_type 이 일치하는 처(OFFICE) 밑으로 재부모화. 기존DB 에서만 매칭(fresh 는 팀 부재로 0행).
UPDATE dim_org SET parent_id=(SELECT o.org_id FROM dim_org o WHERE o.org_class='OFFICE' AND o.dept_type=dim_org.dept_type)
 WHERE org_class='TEAM'
   AND parent_id=(SELECT h.org_id FROM dim_org h WHERE h.org_kind='ADMIN' AND h.level='본부' LIMIT 1)
   AND EXISTS (SELECT 1 FROM dim_org o WHERE o.org_class='OFFICE' AND o.dept_type=dim_org.dept_type);
-- 산학협력단은 팀이 아니라 파견(DISPATCH) 조직으로 재분류(처 밑에 매달림).
UPDATE dim_org SET org_class='DISPATCH' WHERE name='산학협력단' AND org_class='TEAM';

-- (C) 직위 사다리 카탈로그 -----------------------------------------------------
CREATE TABLE IF NOT EXISTS dim_staff_grade (
  job_grade TEXT PRIMARY KEY, family_top TEXT NOT NULL, grade_rank INTEGER NOT NULL,
  position_code TEXT, is_lead_position INTEGER NOT NULL DEFAULT 0,
  min_promotion_years INTEGER, is_unresolved INTEGER NOT NULL DEFAULT 0);
INSERT OR IGNORE INTO dim_staff_grade (job_grade,family_top,grade_rank,position_code,is_lead_position,min_promotion_years,is_unresolved) VALUES
 ('2급','GENERAL',2,'선임실장',1,NULL,0),('3급','GENERAL',3,'실장',1,3,0),('4급','GENERAL',4,'부장',1,3,0),
 ('5급','GENERAL',5,'차장',1,4,0),('6급','GENERAL',6,'과장',0,6,0),('7급','GENERAL',7,'대리',0,3,0),
 ('8급','GENERAL',8,'직원',0,3,0),('9급','GENERAL',9,'직원',0,3,0),
 ('6등급','FUNCTIONAL',16,NULL,0,4,0),('7등급','FUNCTIONAL',17,NULL,0,4,0),
 ('8등급','FUNCTIONAL',18,NULL,0,4,1),('9등급','FUNCTIONAL',19,NULL,0,4,0);

-- (D) 직위 투영 (staff_profile) ------------------------------------------------
ALTER TABLE staff_profile ADD COLUMN position_code TEXT;
ALTER TABLE staff_profile ADD COLUMN is_team_lead INTEGER NOT NULL DEFAULT 0;
UPDATE staff_profile SET position_code=(SELECT g.position_code FROM dim_staff_grade g WHERE g.job_grade=staff_profile.job_grade) WHERE position_code IS NULL;
UPDATE staff_profile SET is_team_lead=1 WHERE is_team_lead=0 AND mgr_role IN ('DEPT_HEAD','TEAM_LEAD');

-- (E) 상위역할 + 권한 JSON -----------------------------------------------------
ALTER TABLE role ADD COLUMN permissions TEXT NOT NULL DEFAULT '[]';
INSERT OR IGNORE INTO role (role_id,role_code,role_name,scope) VALUES (9,'OFFICE_HEAD','처장','DEPT'),(10,'HQ_HEAD','본부장(부총장)','ORG_ALL');
UPDATE role SET permissions=CASE role_code
  WHEN 'FACULTY' THEN '["SEE_RAW"]' WHEN 'DEPT_CHAIR' THEN '["SEE_RAW"]'
  WHEN 'EVAL_COMMITTEE' THEN '["SEE_RAW","SEE_PREDISCLOSURE_GRADE"]'
  WHEN 'HR_TEAM' THEN '["SEE_RAW","SEE_PREDISCLOSURE_GRADE","IMPERSONATE","ORG_ALL_READ","EVAL_STAFF","MANAGE_ASSIGNMENT"]'
  WHEN 'PRESIDENT' THEN '["ORG_ALL_READ"]' WHEN 'STAFF' THEN '["SEE_RAW"]'
  WHEN 'TEAM_LEAD' THEN '["SEE_RAW","EVAL_STAFF"]' WHEN 'DEPT_HEAD' THEN '["SEE_RAW","EVAL_STAFF"]'
  WHEN 'OFFICE_HEAD' THEN '["SEE_RAW","EVAL_STAFF"]' WHEN 'HQ_HEAD' THEN '["SEE_RAW","ORG_ALL_READ"]'
  ELSE permissions END WHERE permissions IN ('[]','');

-- (F) eval_assignment 테이블 (B2가 채움. 여기선 스키마만) -----------------------
CREATE TABLE IF NOT EXISTS eval_assignment (
  assign_id INTEGER PRIMARY KEY, cycle_id INTEGER REFERENCES dim_cycle(cycle_id),
  term_id INTEGER REFERENCES dim_period(period_id),
  subject_person_id INTEGER NOT NULL REFERENCES dim_person(person_id),
  assignee_user_id INTEGER NOT NULL REFERENCES app_user(user_id),
  assignee_role_code TEXT NOT NULL REFERENCES role(role_code),
  role_in_flow TEXT NOT NULL, assign_basis TEXT NOT NULL,
  valid_from TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, valid_to TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS ux_assign_active_cycle ON eval_assignment(subject_person_id, role_in_flow, cycle_id) WHERE valid_to IS NULL AND cycle_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_assign_active_term ON eval_assignment(subject_person_id, role_in_flow, term_id) WHERE valid_to IS NULL AND term_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_assign_subject ON eval_assignment(subject_person_id, cycle_id);
CREATE INDEX IF NOT EXISTS idx_assign_assignee ON eval_assignment(assignee_user_id);
