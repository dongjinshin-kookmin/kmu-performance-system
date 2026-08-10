/**
 * 마이그레이션 러너 (순수 ESM, tsx 불필요).
 * db/migrations/*.sql 을 숫자 프리픽스 순으로 적용하고 schema_migrations 원장에 기록한다.
 * - 001은 baseline: 기존 스키마(dim_person)가 이미 있으면 실행하지 않고 원장에만 채택 기록한다.
 * - 이미 적용된 버전은 체크섬 불변성을 검사한다(001 제외한 불일치는 치명적 오류).
 * 사용: node scripts/migrate.mjs
 * 테스트용: KMU_DB_PATH 로 대상 DB 경로를 재정의할 수 있다(미설정 시 data/kmu.db).
 */
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const DB_PATH = process.env.KMU_DB_PATH || path.join(process.cwd(), "data", "kmu.db");
const MIGRATIONS_DIR = path.join(process.cwd(), "db", "migrations");

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function main() {
  const db = new Database(DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      checksum   TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // 마이그레이션 파일 수집: 숫자 프리픽스(001, 002…) 오름차순 정렬.
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+.*\.sql$/.test(f))
    .map((f) => {
      const m = f.match(/^(\d+)/);
      return { file: f, version: m[1], order: parseInt(m[1], 10) };
    })
    .sort((a, b) => a.order - b.order);

  // 원장에 이미 적용된 버전 → 체크섬 매핑.
  const appliedRows = db.prepare("SELECT version, checksum FROM schema_migrations").all();
  const appliedChecksums = new Map(appliedRows.map((r) => [r.version, r.checksum]));

  // baseline 판별 키: 코어 테이블 dim_person 이 이미 존재하는가?
  const coreExists =
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dim_person'")
      .get() !== undefined;

  const insertStmt = db.prepare(
    "INSERT INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)"
  );

  let appliedCount = 0;
  let adoptedCount = 0;
  let skippedCount = 0;

  for (const { file, version } of files) {
    const content = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    const checksum = sha256(content);
    const name = file;

    if (appliedChecksums.has(version)) {
      const stored = appliedChecksums.get(version);
      if (checksum !== stored) {
        if (version !== "001") {
          console.error(
            `[migrate] 불변 규율 위반: ${file} 의 체크섬이 원장과 다릅니다.\n` +
              `          stored=${stored}\n          actual=${checksum}\n` +
              `          이미 적용된 마이그레이션은 수정할 수 없습니다.`
          );
          db.close();
          process.exit(1);
        } else {
          console.warn(
            `[migrate] 경고: baseline 001 체크섬이 원장과 다릅니다(무시). ` +
              `stored=${stored} actual=${checksum}`
          );
        }
      }
      skippedCount++;
      continue;
    }

    if (version === "001" && coreExists) {
      // baseline 채택: SQL을 실행하지 않고 원장에만 기록한다.
      insertStmt.run(version, name, checksum);
      console.log(`[migrate] adopt baseline 001 (기존 스키마 감지) — ${file}`);
      adoptedCount++;
      continue;
    }

    // 신규 적용: 트랜잭션으로 감싸 실패 시 롤백.
    try {
      db.exec("BEGIN");
      db.exec(content);
      insertStmt.run(version, name, checksum);
      db.exec("COMMIT");
      console.log(`[migrate] applied ${file}`);
      appliedCount++;
    } catch (err) {
      db.exec("ROLLBACK");
      console.error(`[migrate] 적용 실패: ${file}\n${err && err.stack ? err.stack : err}`);
      db.close();
      process.exit(1);
    }
  }

  db.close();
  console.log(
    `[migrate] 완료 — applied ${appliedCount} / adopted ${adoptedCount} / skipped ${skippedCount} (총 ${files.length}개 파일)`
  );
}

main();
