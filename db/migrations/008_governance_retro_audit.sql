-- 008_governance_retro_audit.sql — Stage 4 소급·증빙·감사불변·정정 스키마(A1).
-- 규율: 트랜잭션문 금지(migrate.mjs 가 파일 전체를 BEGIN/COMMIT). 단 CREATE TRIGGER 의 BEGIN…END 는 허용.
-- 가산 ALTER/IF NOT EXISTS/INSERT OR IGNORE/IS NULL 가드 → 양경로(기존DB·fresh) 성립. 순서 고정.
PRAGMA foreign_keys = ON;
-- (A) reg_domain (소급 정의역 = 규정 3부문)
ALTER TABLE dim_indicator ADD COLUMN reg_domain TEXT;
CREATE INDEX IF NOT EXISTS idx_indicator_regdomain ON dim_indicator(reg_domain);
-- (B) fact_activity 소급 표식
ALTER TABLE fact_activity ADD COLUMN is_retroactive INTEGER NOT NULL DEFAULT 0;
ALTER TABLE fact_activity ADD COLUMN retro_reason TEXT;
ALTER TABLE fact_activity ADD COLUMN retro_approved_by INTEGER REFERENCES app_user(user_id);
ALTER TABLE fact_activity ADD COLUMN retro_approved_at TEXT;
-- (C) fact_evaluation 재집계 표식
ALTER TABLE fact_evaluation ADD COLUMN recalc_needed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE fact_evaluation ADD COLUMN recalc_note TEXT;
-- (D) reg_domain 잠정 백필(기존DB용·멱등·fresh=0행). 확실한 것만, 불확실은 NULL(과차단 방지)
UPDATE dim_indicator SET reg_domain='RESEARCH' WHERE reg_domain IS NULL AND (area='R' OR indicator_id IN ('I01','I02'));
UPDATE dim_indicator SET reg_domain='EDUCATION' WHERE reg_domain IS NULL AND area='E';
UPDATE dim_indicator SET reg_domain='SERVICE' WHERE reg_domain IS NULL AND area='S';
-- (E) 증빙 파일 메타
CREATE TABLE IF NOT EXISTS evidence_file (
  evidence_id INTEGER PRIMARY KEY, sha256 TEXT NOT NULL, byte_size INTEGER NOT NULL, mime TEXT NOT NULL,
  orig_filename TEXT NOT NULL, storage_path TEXT NOT NULL,
  target_table TEXT NOT NULL CHECK (target_table IN ('fact_activity','fact_term_attestation','fact_correction_request','fact_appeal')),
  target_id INTEGER NOT NULL, uploaded_by INTEGER NOT NULL REFERENCES app_user(user_id),
  uploaded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  scan_status TEXT NOT NULL DEFAULT 'UNSCANNED' CHECK (scan_status IN ('UNSCANNED','CLEAN','INFECTED','ERROR')),
  scan_at TEXT, retention_until TEXT, deleted_at TEXT, UNIQUE (sha256, target_table, target_id));
CREATE INDEX IF NOT EXISTS idx_evidence_target ON evidence_file(target_table, target_id);
-- (F) 정정요청
CREATE TABLE IF NOT EXISTS fact_correction_request (
  correction_id INTEGER PRIMARY KEY, subject_person_id INTEGER NOT NULL REFERENCES dim_person(person_id),
  term_id INTEGER REFERENCES dim_period(period_id),
  request_kind TEXT NOT NULL CHECK (request_kind IN ('ADD','EDIT','REMOVE','FIELD_FIX')),
  target_table TEXT NOT NULL DEFAULT 'fact_activity' CHECK (target_table IN ('fact_activity')),
  target_activity_id INTEGER REFERENCES fact_activity(activity_id), indicator_id TEXT REFERENCES dim_indicator(indicator_id),
  reason_code TEXT, proposed_change TEXT,
  status TEXT NOT NULL DEFAULT 'FILED' CHECK (status IN ('FILED','REVIEWING','ACCEPTED','REJECTED','APPLIED')),
  current_step INTEGER NOT NULL DEFAULT 1, filed_by INTEGER REFERENCES app_user(user_id),
  filed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, decided_by INTEGER REFERENCES app_user(user_id), decided_at TEXT,
  applied_activity_id INTEGER REFERENCES fact_activity(activity_id), applied_at TEXT, resolution_note TEXT);
CREATE INDEX IF NOT EXISTS idx_correction_subject ON fact_correction_request(subject_person_id, status);
CREATE INDEX IF NOT EXISTS idx_correction_status ON fact_correction_request(status);
-- (G) 소급 freeze 트리거 3개 (강화판)
CREATE TRIGGER IF NOT EXISTS trg_activity_freeze_insert
BEFORE INSERT ON fact_activity FOR EACH ROW
WHEN NEW.term_id IS NOT NULL
 AND EXISTS (SELECT 1 FROM fact_term_attestation a WHERE a.person_id=NEW.person_id AND a.term_id=NEW.term_id AND a.frozen_at IS NOT NULL)
 AND ( (SELECT reg_domain FROM dim_indicator WHERE indicator_id=NEW.indicator_id) IN ('EDUCATION','SERVICE')
    OR ((SELECT reg_domain FROM dim_indicator WHERE indicator_id=NEW.indicator_id)='RESEARCH' AND NEW.is_retroactive=0) )
BEGIN SELECT RAISE(ABORT, '제29조: 확인 종료 학기 소급 입력 차단(연구는 is_retroactive=1 승인, 교육·봉사는 불가)'); END;
CREATE TRIGGER IF NOT EXISTS trg_activity_freeze_update
BEFORE UPDATE ON fact_activity FOR EACH ROW
WHEN OLD.term_id IS NOT NULL
 AND EXISTS (SELECT 1 FROM fact_term_attestation a WHERE a.person_id=OLD.person_id AND a.term_id=OLD.term_id AND a.frozen_at IS NOT NULL)
 AND ( (SELECT reg_domain FROM dim_indicator WHERE indicator_id=OLD.indicator_id) IN ('EDUCATION','SERVICE')
    OR ((SELECT reg_domain FROM dim_indicator WHERE indicator_id=OLD.indicator_id)='RESEARCH' AND NEW.is_retroactive=0) )
BEGIN SELECT RAISE(ABORT, '제29조: 확인 종료 학기 실적 수정 차단'); END;
CREATE TRIGGER IF NOT EXISTS trg_activity_freeze_delete
BEFORE DELETE ON fact_activity FOR EACH ROW
WHEN OLD.term_id IS NOT NULL
 AND EXISTS (SELECT 1 FROM fact_term_attestation a WHERE a.person_id=OLD.person_id AND a.term_id=OLD.term_id AND a.frozen_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT, '확인 종료 학기 실적은 삭제 불가'); END;
-- (H) 감사 불변 + 스냅샷 컬럼
ALTER TABLE audit_log ADD COLUMN before_snapshot TEXT;
ALTER TABLE audit_log ADD COLUMN after_snapshot TEXT;
ALTER TABLE audit_log ADD COLUMN session_id TEXT;
CREATE TRIGGER IF NOT EXISTS trg_audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log는 수정할 수 없습니다(append-only)'); END;
CREATE TRIGGER IF NOT EXISTS trg_audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log는 삭제할 수 없습니다(append-only)'); END;
CREATE TRIGGER IF NOT EXISTS trg_wfsteplog_no_update BEFORE UPDATE ON wf_step_log BEGIN SELECT RAISE(ABORT, 'wf_step_log는 수정할 수 없습니다(append-only)'); END;
CREATE TRIGGER IF NOT EXISTS trg_wfsteplog_no_delete BEFORE DELETE ON wf_step_log BEGIN SELECT RAISE(ABORT, 'wf_step_log는 삭제할 수 없습니다(append-only)'); END;
-- (I) 규정 공백 신호
INSERT OR IGNORE INTO system_setting (key,value,value_kind,is_unresolved,note) VALUES
  ('reg_domain_mapping_status','PROVISIONAL','STRING',1,'U2: 산학 I03·I04·C·직원 미분류'),
  ('evidence_retention_years', NULL, 'INT', 1, 'U5: 증빙 보존기한 규정 공백'),
  ('evidence_allowed_mime', NULL, 'JSON', 1, 'U5: 허용 MIME 미확정'),
  ('retro_max_terms', NULL, 'INT', 1, 'U6: 소급 상한 미설정=경고만'),
  ('retro_approver_role', NULL, 'STRING', 1, 'U6: 소급 승인 주체 미확정');
