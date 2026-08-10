-- 003_auth_session.sql — 서버측 세션(app_session). 가산·멱등·기존DB 안전. 001만 참조, 002와 독립.
-- 주의: migrate.mjs가 파일 전체를 BEGIN/COMMIT으로 감싸므로 트랜잭션 제어문 금지.
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS app_session (
  session_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES app_user(user_id),
  impersonated_person_id INTEGER REFERENCES dim_person(person_id),
  active_role TEXT REFERENCES role(role_code),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TEXT, expires_at TEXT NOT NULL, revoked_at TEXT);
CREATE INDEX IF NOT EXISTS idx_session_user ON app_session(user_id);
CREATE INDEX IF NOT EXISTS idx_session_expires ON app_session(expires_at);
CREATE INDEX IF NOT EXISTS idx_appuser_person ON app_user(person_id);
