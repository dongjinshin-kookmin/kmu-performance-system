-- 014_demo_staffing_preview_guard.sql
-- 013 적용 후 발견된 stale preview 잠금 우회와 규모등급 시나리오 이동을 차단한다.
-- BEGIN/COMMIT은 migrate.mjs가 파일 단위로 담당한다.

PRAGMA foreign_keys = ON;

CREATE TRIGGER IF NOT EXISTS trg_demo_band_scenario_immutable
  BEFORE UPDATE OF scenario_id ON demo_org_size_band
  WHEN NEW.scenario_id <> OLD.scenario_id
  BEGIN SELECT RAISE(ABORT, 'DEMO 규모등급은 다른 시나리오로 이동할 수 없습니다'); END;

-- 관리자 action뿐 아니라 직접 SQL·후속 seed 경로에서도 입력 변경 즉시 기존
-- checksum/preview를 무효화한다. 이미 STALE이면 불필요한 scenario 버전 증가는 하지 않는다.
CREATE TRIGGER IF NOT EXISTS trg_demo_band_insert_stale
  AFTER INSERT ON demo_org_size_band
  WHEN EXISTS (
    SELECT 1 FROM demo_scenario s WHERE s.scenario_id=NEW.scenario_id AND s.status='DRAFT'
      AND (s.input_checksum IS NOT NULL OR s.preview_checksum IS NOT NULL OR s.previewed_at IS NOT NULL)
  )
  BEGIN
    UPDATE demo_scenario
       SET input_checksum=NULL, preview_checksum=NULL, previewed_at=NULL,
           row_version=row_version+1, updated_at=CURRENT_TIMESTAMP
     WHERE scenario_id=NEW.scenario_id AND status='DRAFT';
  END;
CREATE TRIGGER IF NOT EXISTS trg_demo_band_update_stale
  AFTER UPDATE ON demo_org_size_band
  WHEN EXISTS (
    SELECT 1 FROM demo_scenario s WHERE s.scenario_id=NEW.scenario_id AND s.status='DRAFT'
      AND (s.input_checksum IS NOT NULL OR s.preview_checksum IS NOT NULL OR s.previewed_at IS NOT NULL)
  )
  BEGIN
    UPDATE demo_scenario
       SET input_checksum=NULL, preview_checksum=NULL, previewed_at=NULL,
           row_version=row_version+1, updated_at=CURRENT_TIMESTAMP
     WHERE scenario_id=NEW.scenario_id AND status='DRAFT';
  END;
CREATE TRIGGER IF NOT EXISTS trg_demo_band_delete_stale
  AFTER DELETE ON demo_org_size_band
  WHEN EXISTS (
    SELECT 1 FROM demo_scenario s WHERE s.scenario_id=OLD.scenario_id AND s.status='DRAFT'
      AND (s.input_checksum IS NOT NULL OR s.preview_checksum IS NOT NULL OR s.previewed_at IS NOT NULL)
  )
  BEGIN
    UPDATE demo_scenario
       SET input_checksum=NULL, preview_checksum=NULL, previewed_at=NULL,
           row_version=row_version+1, updated_at=CURRENT_TIMESTAMP
     WHERE scenario_id=OLD.scenario_id AND status='DRAFT';
  END;
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_insert_stale
  AFTER INSERT ON demo_org_plan
  WHEN EXISTS (
    SELECT 1 FROM demo_scenario s WHERE s.scenario_id=NEW.scenario_id AND s.status='DRAFT'
      AND (s.input_checksum IS NOT NULL OR s.preview_checksum IS NOT NULL OR s.previewed_at IS NOT NULL)
  )
  BEGIN
    UPDATE demo_scenario
       SET input_checksum=NULL, preview_checksum=NULL, previewed_at=NULL,
           row_version=row_version+1, updated_at=CURRENT_TIMESTAMP
     WHERE scenario_id=NEW.scenario_id AND status='DRAFT';
  END;
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_update_stale
  AFTER UPDATE ON demo_org_plan
  WHEN EXISTS (
    SELECT 1 FROM demo_scenario s WHERE s.scenario_id=NEW.scenario_id AND s.status='DRAFT'
      AND (s.input_checksum IS NOT NULL OR s.preview_checksum IS NOT NULL OR s.previewed_at IS NOT NULL)
  )
  BEGIN
    UPDATE demo_scenario
       SET input_checksum=NULL, preview_checksum=NULL, previewed_at=NULL,
           row_version=row_version+1, updated_at=CURRENT_TIMESTAMP
     WHERE scenario_id=NEW.scenario_id AND status='DRAFT';
  END;
CREATE TRIGGER IF NOT EXISTS trg_demo_plan_delete_stale
  AFTER DELETE ON demo_org_plan
  WHEN EXISTS (
    SELECT 1 FROM demo_scenario s WHERE s.scenario_id=OLD.scenario_id AND s.status='DRAFT'
      AND (s.input_checksum IS NOT NULL OR s.preview_checksum IS NOT NULL OR s.previewed_at IS NOT NULL)
  )
  BEGIN
    UPDATE demo_scenario
       SET input_checksum=NULL, preview_checksum=NULL, previewed_at=NULL,
           row_version=row_version+1, updated_at=CURRENT_TIMESTAMP
     WHERE scenario_id=OLD.scenario_id AND status='DRAFT';
  END;

-- 013의 잠금 게이트를 공식 검수 drift까지 확인하는 강화 버전으로 교체한다.
DROP TRIGGER IF EXISTS trg_demo_scenario_lock_gate;
CREATE TRIGGER trg_demo_scenario_lock_gate
  BEFORE UPDATE OF status ON demo_scenario
  WHEN NEW.status='LOCKED' AND OLD.status='DRAFT'
   AND (
     NEW.input_checksum IS NULL OR NEW.preview_checksum IS NULL OR
     NEW.input_checksum <> NEW.preview_checksum OR NEW.previewed_at IS NULL OR NEW.locked_at IS NULL OR
     (SELECT COUNT(*) FROM v_demo_staffing_preview v WHERE v.scenario_id=NEW.scenario_id) > NEW.max_preview_people OR
     EXISTS (
       SELECT 1 FROM demo_org_plan p
       JOIN org_source_review r ON r.raw_node_id=p.raw_node_id
       WHERE p.scenario_id=NEW.scenario_id AND p.source_kind='OFFICIAL_RAW'
         AND (p.source_review_status<>r.review_status OR p.source_review_row_version<>r.row_version
              OR (p.plan_status='INCLUDED' AND r.review_status IN ('ALIAS','EXCLUDE')))
     )
   )
  BEGIN SELECT RAISE(ABORT, '현재 checksum·공식검수·안전상한을 검증한 DEMO preview만 잠글 수 있습니다'); END;
