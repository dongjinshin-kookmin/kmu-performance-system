/**
 * 평가자 배정 백필 (B2, 기존 DB 용). migrate(…005) 후 1회 실행.
 * fresh 경로는 seed 가 generateAssignment 를 호출하므로 불필요. 재실행 멱등(부분유니크 DO NOTHING).
 * 사용: [KMU_DB_PATH=…] npx tsx scripts/assign-backfill.ts
 *   getDb() 는 data/kmu.db 고정이므로 KMU_DB_PATH 존중을 위해 여기서 직접 커넥션을 연다.
 */
import Database from "better-sqlite3";
import path from "node:path";
import { generateAssignment } from "../src/generator/generators/assignment";
import { countUnassigned } from "../src/lib/assignment";

const DB_PATH = process.env.KMU_DB_PATH || path.join(process.cwd(), "data", "kmu.db");

function main() {
  const db = new Database(DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");

  const before = countUnassigned(db, 20252);
  db.exec("BEGIN");
  const rep = generateAssignment(db);
  db.exec("COMMIT");
  const after = countUnassigned(db, 20252);

  console.log(`[backfill] DB=${DB_PATH}`);
  console.log(`[backfill] 승격 처장 ${rep.promotedOffices}·본부장 ${rep.promotedHq}·위원scope ${rep.committeeScopeBackfilled}`);
  console.log(`[backfill] 신규 배정 — STAFF 1차 ${rep.staffFirst}/2차 ${rep.staffSecond}, COMMITTEE ${rep.committee} (재실행 시 0=멱등)`);
  console.log(`[backfill] basis 분포`, rep.basisDist);
  console.log(`[backfill] countUnassigned(20252): ${before} → ${after}`);
  db.close();
}

main();
