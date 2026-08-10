-- 015_demo_staffing_review_guard.sql
-- 공식 조직 검수행 삭제 및 검수행 누락 상태에서의 DEMO 잠금을 차단한다.
-- BEGIN/COMMIT은 migrate.mjs가 파일 단위로 담당한다.

PRAGMA foreign_keys = ON;

CREATE TRIGGER IF NOT EXISTS trg_org_source_review_no_delete
  BEFORE DELETE ON org_source_review
  BEGIN SELECT RAISE(ABORT, '공식 조직 검수행은 삭제할 수 없습니다(검수상태를 변경하세요)'); END;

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
       LEFT JOIN org_source_review r ON r.raw_node_id=p.raw_node_id
       WHERE p.scenario_id=NEW.scenario_id AND p.source_kind='OFFICIAL_RAW'
         AND (r.raw_node_id IS NULL OR p.source_review_status<>r.review_status
              OR p.source_review_row_version<>r.row_version
              OR (p.plan_status='INCLUDED' AND r.review_status IN ('ALIAS','EXCLUDE')))
     )
   )
  BEGIN SELECT RAISE(ABORT, '현재 checksum·공식검수·안전상한을 검증한 DEMO preview만 잠글 수 있습니다'); END;
