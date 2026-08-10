-- 004_workflow.sql — 상태기계·전이로그·반려. 001·002 참조. BEGIN/COMMIT 금지.
-- 규율: migrate.mjs가 파일 전체를 BEGIN/COMMIT으로 감싸므로 SQL 내 트랜잭션 제어문 금지.
-- 004<005 번호지만 004는 기존 8역할(role)만 참조해 005(B)와 독립. 전이표 seed는 seed 시점(generateCore 이후).
PRAGMA foreign_keys = ON;

-- (A) 전이표(상태기계 정의) — wf_key×wf_version×from_status×action×actor_role_code 유일.
CREATE TABLE IF NOT EXISTS wf_transition (
  wf_key TEXT NOT NULL, wf_version INTEGER NOT NULL, from_status TEXT NOT NULL, to_status TEXT NOT NULL,
  action TEXT NOT NULL, actor_role_code TEXT NOT NULL REFERENCES role(role_code), to_step_no INTEGER NOT NULL,
  guard_key TEXT, requires_comment INTEGER NOT NULL DEFAULT 0, requires_reason_code INTEGER NOT NULL DEFAULT 0,
  is_return INTEGER NOT NULL DEFAULT 0, sort_order INTEGER DEFAULT 0,
  PRIMARY KEY (wf_key, wf_version, from_status, to_status, action, actor_role_code));

-- (B) 전이 이력 로그(엔티티 공통). eval_step_log 를 흡수·일반화.
CREATE TABLE IF NOT EXISTS wf_step_log (
  log_id INTEGER PRIMARY KEY,
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('EVALUATION','TERM_ATTEST','CORRECTION','APPEAL','ASSESSMENT')),
  entity_id INTEGER NOT NULL, wf_key TEXT NOT NULL, step_no INTEGER NOT NULL,
  from_status TEXT, to_status TEXT NOT NULL, action TEXT NOT NULL,
  actor_user_id INTEGER REFERENCES app_user(user_id), actor_role_code TEXT REFERENCES role(role_code),
  is_return INTEGER NOT NULL DEFAULT 0, reason_code TEXT, comment TEXT, acted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_wfsteplog_entity ON wf_step_log(entity_kind, entity_id);

-- (C) 기존 eval_step_log 이관(빈스키마=0행). actor 한글→코드.
INSERT INTO wf_step_log (entity_kind,entity_id,wf_key,step_no,from_status,to_status,action,actor_user_id,actor_role_code,is_return,reason_code,comment,acted_at)
  SELECT 'EVALUATION', l.eval_id, CASE WHEN e.cycle_id > 20000 THEN 'STAFF_EVAL' ELSE 'FACULTY_EVAL' END,
    l.step_no, l.from_status, l.to_status, l.action, l.actor_user_id,
    CASE l.actor_role WHEN '교수' THEN 'FACULTY' WHEN '학과장' THEN 'DEPT_CHAIR' WHEN '평가위원' THEN 'EVAL_COMMITTEE'
      WHEN '직원' THEN 'STAFF' WHEN '팀장' THEN 'TEAM_LEAD' WHEN '부서장' THEN 'DEPT_HEAD' WHEN '인사팀' THEN 'HR_TEAM'
      WHEN '총장' THEN 'PRESIDENT' ELSE NULL END,
    0, NULL, l.comment, l.acted_at
  FROM eval_step_log l JOIN fact_evaluation e ON e.eval_id=l.eval_id ORDER BY l.log_id;
DROP TABLE eval_step_log;

-- (D) 하위호환 VIEW — 기존 workflowSteps 쿼리(eval_step_log)를 그대로 지원(EVALUATION 한정).
CREATE VIEW eval_step_log AS
  SELECT log_id, entity_id AS eval_id, step_no, from_status, to_status, actor_user_id, actor_role_code AS actor_role, action, comment, acted_at
    FROM wf_step_log WHERE entity_kind='EVALUATION';

-- (E) 반려 근거(실적 단위) — fact_activity 가산 컬럼.
ALTER TABLE fact_activity ADD COLUMN reject_reason_code TEXT;
ALTER TABLE fact_activity ADD COLUMN reject_comment TEXT;
ALTER TABLE fact_activity ADD COLUMN rejected_by INTEGER REFERENCES app_user(user_id);
ALTER TABLE fact_activity ADD COLUMN rejected_at TEXT;

-- (F) 사이클→워크플로 라우팅 컬럼(가산). seed 말미에서 멱등 백필(빈스키마=0행 여기선 미해소).
ALTER TABLE dim_cycle ADD COLUMN wf_key TEXT;
ALTER TABLE dim_cycle ADD COLUMN wf_version INTEGER;
UPDATE dim_cycle SET wf_key=CASE WHEN target_type='STAFF' THEN 'STAFF_EVAL' ELSE 'FACULTY_EVAL' END, wf_version=1 WHERE wf_key IS NULL;
