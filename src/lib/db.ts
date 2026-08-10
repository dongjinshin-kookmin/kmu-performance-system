import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

// KMU_DB_PATH seam(Stage5): 비식별 스냅샷(data/kmu-demo.db) 대상 검증·export 를 위한 재정의.
// 미설정 시 기본 data/kmu.db 불변(Docker/dev 무영향). migrate.mjs 도 동일 env 를 존중.
export const DB_PATH = process.env.KMU_DB_PATH || path.join(process.cwd(), "data", "kmu.db");

let _db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (_db) return _db;
  _db = new Database(DB_PATH);
  _db.pragma("journal_mode = WAL");
  _db.pragma("foreign_keys = ON");
  _db.pragma("busy_timeout = 5000");    // F6: 동시 쓰기 SQLITE_BUSY 완화
  _db.pragma("synchronous = NORMAL");   // WAL 권장 조합
  return _db;
}

export function dbExists(): boolean {
  return fs.existsSync(DB_PATH);
}

export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}
