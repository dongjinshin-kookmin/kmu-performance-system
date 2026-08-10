import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

type SourceNode = {
  source_dept_cd: string;
  name_raw: string;
  detail_url: string;
};

type SourcePayload = {
  schema_version: string;
  captured_at: string;
  record_count: number;
  source: { url: string; sha256: string };
  nodes: SourceNode[];
};

type ReviewRow = {
  review_id: number;
  raw_node_id: number;
  review_status: string;
  canonical_name: string | null;
  alias_target_raw_node_id: number | null;
  legal_employer_code: string;
  staffing_unit_status: string;
  individual_eval_unit_status: string;
  dept_performance_unit_status: string;
  reward_population_status: string;
  review_note: string | null;
  row_version: number;
};

const ROOT = path.resolve(import.meta.dirname, "..");
const SOURCE_FILE = path.join(ROOT, "data", "kmu-official-org-nodes-20260810.json");
const IMPORTER = path.join(ROOT, "scripts", "import-official-org.ts");
const MIGRATOR = path.join(ROOT, "scripts", "migrate.mjs");
const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");
const TEMP_PREFIX = path.join(os.tmpdir(), "kmu-official-org-registry-");

function run(command: string, args: string[], dbPath: string): string {
  return execFileSync(command, args, {
    cwd: ROOT,
    env: { ...process.env, KMU_DB_PATH: dbPath },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function importOfficialOrg(dbPath: string): string {
  assert.ok(fs.existsSync(IMPORTER), "공식 조직 importer가 있어야 합니다.");
  return run(TSX, [IMPORTER, `--file=${SOURCE_FILE}`], dbPath);
}

function scalar(db: Database.Database, sql: string, ...params: unknown[]): number {
  return Number((db.prepare(sql).get(...params) as { value: number }).value);
}

function expectConstraint(label: string, fn: () => unknown, expected?: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof Error, `${label}: Error가 발생해야 합니다.`);
    const sqliteCode = (error as Error & { code?: string }).code ?? "";
    assert.match(sqliteCode, /^SQLITE_CONSTRAINT/, `${label}: SQLite 제약조건 오류여야 합니다.`);
    if (expected) assert.match(error.message, expected, `${label}: 예상한 제약조건이 아닙니다.`);
    return true;
  }, label);
}

function getReview(db: Database.Database, rawNodeId: number): ReviewRow {
  return db.prepare(
    `SELECT review_id,raw_node_id,review_status,canonical_name,alias_target_raw_node_id,
            legal_employer_code,staffing_unit_status,individual_eval_unit_status,
            dept_performance_unit_status,reward_population_status,review_note,row_version
       FROM org_source_review
      WHERE raw_node_id=?`,
  ).get(rawNodeId) as ReviewRow;
}

function main(): void {
  const source = JSON.parse(fs.readFileSync(SOURCE_FILE, "utf8")) as SourcePayload;
  assert.equal(source.record_count, 330, "원문 선언 건수는 330이어야 합니다.");
  assert.equal(source.nodes.length, source.record_count, "원문 선언 건수와 노드 수가 같아야 합니다.");
  assert.equal(new Set(source.nodes.map((node) => node.source_dept_cd)).size, 330, "원문 deptCd는 모두 고유해야 합니다.");
  assert.ok(source.nodes.every((node) => /^\d+$/.test(node.source_dept_cd)), "deptCd는 숫자 문자열이어야 합니다.");
  assert.ok(source.nodes.every((node) => node.name_raw.trim().length > 0), "모든 원문 명칭이 있어야 합니다.");
  assert.ok(source.nodes.every((node) => node.detail_url.startsWith("https://www.kookmin.ac.kr/")), "모든 상세 URL은 국민대학교 공식 도메인이어야 합니다.");

  const tempDir = fs.mkdtempSync(TEMP_PREFIX);
  const dbPath = path.join(tempDir, "official-org-registry.db");
  let db: Database.Database | null = null;

  try {
    run(process.execPath, [MIGRATOR], dbPath);
    importOfficialOrg(dbPath);

    db = new Database(dbPath);
    db.pragma("foreign_keys = ON");

    assert.equal(
      scalar(db, `SELECT COUNT(*) value FROM schema_migrations WHERE version BETWEEN '001' AND '012'`),
      12,
      "빈 DB에 001~012 마이그레이션이 모두 적용되어야 합니다.",
    );
    assert.equal(
      scalar(db, `SELECT COUNT(*) value FROM schema_migrations WHERE version='012' AND name='012_official_org_registry.sql'`),
      1,
      "012 조직원장 마이그레이션이 기록되어야 합니다.",
    );
    assert.equal(scalar(db, `SELECT COUNT(*) value FROM org_source_catalog`), 1, "공식 홈페이지 출처는 한 건이어야 합니다.");
    assert.equal(scalar(db, `SELECT COUNT(*) value FROM org_source_snapshot`), 1, "동일 payload는 하나의 스냅샷이어야 합니다.");
    assert.equal(scalar(db, `SELECT COUNT(*) value FROM org_source_raw_node`), 330, "raw 노드 330개를 보존해야 합니다.");
    assert.equal(scalar(db, `SELECT COUNT(DISTINCT source_node_key) value FROM org_source_raw_node`), 330, "스냅샷 내 deptCd는 고유해야 합니다.");
    assert.equal(scalar(db, `SELECT COUNT(*) value FROM org_source_review`), 330, "raw 노드마다 검수행이 있어야 합니다.");

    assert.equal(
      scalar(
        db,
        `SELECT COUNT(*) value FROM org_source_review
          WHERE review_status='PENDING'
            AND legal_employer_code='UNCONFIRMED'
            AND staffing_unit_status='REVIEW'
            AND individual_eval_unit_status='REVIEW'
            AND dept_performance_unit_status='REVIEW'
            AND reward_population_status='REVIEW'
            AND row_version=1`,
      ),
      330,
      "신규 노드는 PENDING·법인 미확인·4개 REVIEW·row_version 1로 시작해야 합니다.",
    );

    for (const table of ["org_canonical", "org_canonical_version", "org_canonical_alias", "org_source_crosswalk"]) {
      assert.equal(scalar(db, `SELECT COUNT(*) value FROM ${table}`), 0, `${table}은 importer가 자동 생성하면 안 됩니다.`);
    }

    // 같은 이름을 자동 병합하지 않는다는 것을 공개 원문의 실제 중복명으로 확인한다.
    for (const name of ["공학교육혁신센터", "KMU International Business School", "교직과정부"]) {
      assert.equal(
        scalar(db, `SELECT COUNT(*) value FROM org_source_raw_node WHERE name_raw=?`, name),
        2,
        `${name}의 서로 다른 두 deptCd를 그대로 보존해야 합니다.`,
      );
    }

    const firstTwo = db.prepare(
      `SELECT raw_node_id AS id,source_node_key AS sourceKey
         FROM org_source_raw_node
        ORDER BY source_ordinal
        LIMIT 2`,
    ).all() as { id: number; sourceKey: string }[];
    assert.equal(firstTwo.length, 2);
    const [first, second] = firstTwo;

    expectConstraint("동일 스냅샷 deptCd 중복 차단", () => {
      db!.prepare(
        `INSERT INTO org_source_raw_node
          (snapshot_id,source_node_key,parent_source_node_key,name_raw,detail_url,source_ordinal,payload_checksum)
         SELECT snapshot_id,source_node_key,parent_source_node_key,name_raw,detail_url,999999,payload_checksum
           FROM org_source_raw_node WHERE raw_node_id=?`,
      ).run(first.id);
    }, /UNIQUE constraint failed/);

    expectConstraint("검수상태 enum 차단", () => {
      db!.prepare(`UPDATE org_source_review SET review_status='APPROVED' WHERE raw_node_id=?`).run(first.id);
    }, /CHECK constraint failed/);
    expectConstraint("범위 플래그 enum 차단", () => {
      db!.prepare(`UPDATE org_source_review SET staffing_unit_status='MAYBE' WHERE raw_node_id=?`).run(first.id);
    }, /CHECK constraint failed/);
    expectConstraint("고용법인 enum 차단", () => {
      db!.prepare(`UPDATE org_source_review SET legal_employer_code='UNKNOWN' WHERE raw_node_id=?`).run(first.id);
    }, /CHECK constraint failed/);
    expectConstraint("ALIAS 대상 필수", () => {
      db!.prepare(
        `UPDATE org_source_review
            SET review_status='ALIAS',staffing_unit_status='NO',individual_eval_unit_status='NO',
                dept_performance_unit_status='NO',reward_population_status='NO'
          WHERE raw_node_id=?`,
      ).run(first.id);
    }, /CHECK constraint failed/);
    expectConstraint("ALIAS 자기참조 차단", () => {
      db!.prepare(
        `UPDATE org_source_review
            SET review_status='ALIAS',alias_target_raw_node_id=?,
                staffing_unit_status='NO',individual_eval_unit_status='NO',
                dept_performance_unit_status='NO',reward_population_status='NO'
          WHERE raw_node_id=?`,
      ).run(first.id, first.id);
    }, /CHECK constraint failed/);
    expectConstraint("ALIAS 존재하지 않는 대상 차단", () => {
      db!.prepare(
        `UPDATE org_source_review
            SET review_status='ALIAS',alias_target_raw_node_id=?,
                staffing_unit_status='NO',individual_eval_unit_status='NO',
                dept_performance_unit_status='NO',reward_population_status='NO'
          WHERE raw_node_id=?`,
      ).run(9_999_999, first.id);
    }, /FOREIGN KEY constraint failed/);
    expectConstraint("ALIAS의 REVIEW 범위 차단", () => {
      db!.prepare(
        `UPDATE org_source_review
            SET review_status='ALIAS',alias_target_raw_node_id=?,
                staffing_unit_status='REVIEW',individual_eval_unit_status='NO',
                dept_performance_unit_status='NO',reward_population_status='NO'
          WHERE raw_node_id=?`,
      ).run(second.id, first.id);
    }, /CHECK constraint failed/);
    expectConstraint("EXCLUDE의 YES 범위 차단", () => {
      db!.prepare(
        `UPDATE org_source_review
            SET review_status='EXCLUDE',staffing_unit_status='NO',individual_eval_unit_status='NO',
                dept_performance_unit_status='NO',reward_population_status='YES'
          WHERE raw_node_id=?`,
      ).run(first.id);
    }, /CHECK constraint failed/);
    expectConstraint("비ALIAS의 대상 지정 차단", () => {
      db!.prepare(
        `UPDATE org_source_review SET review_status='INCLUDE',alias_target_raw_node_id=? WHERE raw_node_id=?`,
      ).run(second.id, first.id);
    }, /CHECK constraint failed/);

    // 실제 관리자 명령이 사용하는 WHERE row_version=? 패턴을 독립적으로 검증한다.
    const optimisticUpdate = db.prepare(
      `UPDATE org_source_review
          SET review_status=?,canonical_name=?,alias_target_raw_node_id=?,legal_employer_code=?,
              staffing_unit_status=?,individual_eval_unit_status=?,dept_performance_unit_status=?,
              reward_population_status=?,review_note=?,row_version=row_version+1,updated_at=CURRENT_TIMESTAMP
        WHERE raw_node_id=? AND row_version=?`,
    );
    const accepted = optimisticUpdate.run(
      "INCLUDE", "[검증] 경력개발지원단", null, "KMU",
      "YES", "YES", "NO", "NO", "테스트 검수값", first.id, 1,
    );
    assert.equal(accepted.changes, 1, "현재 rowVersion의 수정은 한 건 성공해야 합니다.");
    const acceptedRow = getReview(db, first.id);
    assert.equal(acceptedRow.row_version, 2, "성공한 검수 수정은 rowVersion을 1 증가시켜야 합니다.");
    assert.equal(acceptedRow.review_status, "INCLUDE");

    const stale = optimisticUpdate.run(
      "EXCLUDE", null, null, "OTHER",
      "NO", "NO", "NO", "NO", "낡은 화면의 덮어쓰기", first.id, 1,
    );
    assert.equal(stale.changes, 0, "낡은 rowVersion은 저장되지 않아야 합니다.");
    assert.deepEqual(getReview(db, first.id), acceptedRow, "낡은 수정은 기존 검수값을 바꾸면 안 됩니다.");

    const aliasSaved = optimisticUpdate.run(
      "ALIAS", null, first.id, "UNCONFIRMED",
      "NO", "NO", "NO", "NO", "명시적 alias 검수", second.id, 1,
    );
    assert.equal(aliasSaved.changes, 1, "정상 alias 대상은 저장되어야 합니다.");
    assert.equal(getReview(db, second.id).alias_target_raw_node_id, first.id);

    // importer 재실행은 raw ID와 사람이 판정한 review를 덮어쓰지 않는다.
    const rawIdentityBefore = db.prepare(
      `SELECT raw_node_id,source_node_key,name_raw,detail_url,source_ordinal,payload_checksum
         FROM org_source_raw_node ORDER BY raw_node_id`,
    ).all();
    const reviewedBefore = [getReview(db, first.id), getReview(db, second.id)];
    db.close();
    db = null;

    importOfficialOrg(dbPath);

    db = new Database(dbPath);
    db.pragma("foreign_keys = ON");
    assert.equal(scalar(db, `SELECT COUNT(*) value FROM org_source_snapshot`), 1, "재실행 시 스냅샷이 중복되면 안 됩니다.");
    assert.equal(scalar(db, `SELECT COUNT(*) value FROM org_source_raw_node`), 330, "재실행 시 raw가 중복되면 안 됩니다.");
    assert.equal(scalar(db, `SELECT COUNT(*) value FROM org_source_review`), 330, "재실행 시 review가 중복되면 안 됩니다.");
    assert.equal(
      scalar(db, `SELECT COUNT(*) value FROM audit_log WHERE action='IMPORT_OFFICIAL_ORG_SNAPSHOT'`),
      1,
      "멱등 재실행은 수입 audit를 중복 생성하면 안 됩니다.",
    );
    for (const table of ["org_canonical", "org_canonical_version", "org_canonical_alias", "org_source_crosswalk"]) {
      assert.equal(scalar(db, `SELECT COUNT(*) value FROM ${table}`), 0, `재실행 후에도 ${table}을 자동 생성하면 안 됩니다.`);
    }
    assert.deepEqual(
      db.prepare(
        `SELECT raw_node_id,source_node_key,name_raw,detail_url,source_ordinal,payload_checksum
           FROM org_source_raw_node ORDER BY raw_node_id`,
      ).all(),
      rawIdentityBefore,
      "재실행은 원문과 raw ID를 바꾸면 안 됩니다.",
    );
    assert.deepEqual(
      [getReview(db, first.id), getReview(db, second.id)],
      reviewedBefore,
      "재실행은 사람이 입력한 검수·alias·rowVersion을 보존해야 합니다.",
    );

    expectConstraint("raw UPDATE 불변성", () => {
      db!.prepare(`UPDATE org_source_raw_node SET name_raw='변조' WHERE raw_node_id=?`).run(first.id);
    }, /공식 조직 원문은 수정할 수 없습니다/);
    expectConstraint("raw DELETE 불변성", () => {
      db!.prepare(`DELETE FROM org_source_raw_node WHERE raw_node_id=?`).run(first.id);
    }, /공식 조직 원문은 삭제할 수 없습니다/);

    console.log("[official-org-registry] 001~012 · 330 raw · idempotency · review 보존 · enum/FK/alias/rowVersion 검증 통과");
  } finally {
    db?.close();
    assert.ok(tempDir.startsWith(TEMP_PREFIX), "임시 테스트 경로만 정리할 수 있습니다.");
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main();
