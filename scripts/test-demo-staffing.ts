import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  buildDemoOrgPlans,
  classificationCounts,
  DEMO_SIZE_BANDS,
  OFFICIAL_ORG_SOURCE_CHECKSUM,
  type OfficialOrgRawNode,
} from "../src/generator/demoStaffingPlan";
import {
  LEGACY_SCENARIO_CODE,
  PUBLIC_SCENARIO_CODE,
  seedDemoStaffing,
} from "./seed-demo-staffing";

const ROOT = path.resolve(import.meta.dirname, "..");
const TSX = path.join(ROOT, "node_modules", ".bin", "tsx");
const MIGRATOR = path.join(ROOT, "scripts", "migrate.mjs");
const MAIN_SEED = path.join(ROOT, "scripts", "seed.ts");
const ORG_IMPORTER = path.join(ROOT, "scripts", "import-official-org.ts");
const ORG_SOURCE = path.join(ROOT, "data", "kmu-official-org-nodes-20260810.json");
const TEMP_PREFIX = path.join(os.tmpdir(), "kmu-demo-staffing-test-");

function run(command: string, args: string[], dbPath: string): string {
  return execFileSync(command, args, {
    cwd: ROOT,
    env: { ...process.env, KMU_DB_PATH: dbPath },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function scalar(db: Database.Database, sql: string, ...params: unknown[]): number {
  return Number((db.prepare(sql).get(...params) as { n: number }).n);
}

function tableHash(db: Database.Database, table: string): string {
  assert.match(table, /^[a-z0-9_]+$/i);
  const digest = crypto.createHash("sha256");
  for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate()) {
    digest.update(JSON.stringify(row));
    digest.update("\n");
  }
  return digest.digest("hex");
}

function protectedHashes(db: Database.Database): Map<string, string> {
  const factTables = (db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'fact\_%' ESCAPE '\\' ORDER BY name`,
  ).all() as { name: string }[]).map((row) => row.name);
  const tables = ["dim_org", "dim_person", "staff_profile", "app_user", ...factTables];
  return new Map(tables.map((table) => [table, tableHash(db, table)]));
}

function scenarioId(db: Database.Database, code: string): number {
  const row = db.prepare(`SELECT scenario_id id FROM demo_scenario WHERE scenario_code=?`).get(code) as { id: number } | undefined;
  assert.ok(row, `${code} 시나리오가 있어야 합니다.`);
  return row.id;
}

function main(): void {
  const tempDir = fs.mkdtempSync(TEMP_PREFIX);
  const dbPath = path.join(tempDir, "demo-staffing.db");
  let db: Database.Database | null = null;
  try {
    run(process.execPath, [MIGRATOR], dbPath);
    run(TSX, [MAIN_SEED, "--seed=kmu-perf-2026"], dbPath);
    run(TSX, [ORG_IMPORTER, `--file=${ORG_SOURCE}`], dbPath);

    db = new Database(dbPath);
    db.pragma("foreign_keys = ON");
    assert.equal(scalar(db, `SELECT COUNT(*) n FROM schema_migrations WHERE version BETWEEN '001' AND '015'`), 15);
    assert.equal(scalar(db, `SELECT COUNT(*) n FROM org_source_raw_node`), 330);
    assert.equal(scalar(db, `SELECT COUNT(*) n FROM org_source_review WHERE review_status='PENDING'`), 330);

    const beforeProtected = protectedHashes(db);
    const beforeProtectedCounts = new Map([...beforeProtected.keys()].map((table) => [table, scalar(db!, `SELECT COUNT(*) n FROM ${table}`)]));
    const first = seedDemoStaffing(db);
    assert.deepEqual(
      {
        publicRawPlans: first.publicRawPlans,
        publicIncludedPlans: first.publicIncludedPlans,
        publicPreviewPeople: first.publicPreviewPeople,
        legacyPlans: first.legacyPlans,
        legacyPreviewPeople: first.legacyPreviewPeople,
        insertedPlans: first.insertedPlans,
      },
      {
        publicRawPlans: 330,
        publicIncludedPlans: 83,
        publicPreviewPeople: 328,
        legacyPlans: 25,
        legacyPreviewPeople: 100,
        insertedPlans: 355,
      },
    );

    const publicId = scenarioId(db, PUBLIC_SCENARIO_CODE);
    const legacyId = scenarioId(db, LEGACY_SCENARIO_CODE);
    assert.equal(scalar(db, `SELECT COUNT(*) n FROM demo_scenario`), 2, "public V1과 legacy만 생성해야 합니다.");
    const publicScenario = db.prepare(
      `SELECT status,input_checksum AS inputChecksum,preview_checksum AS previewChecksum,
              previewed_at AS previewedAt,source_snapshot_id AS snapshotId
         FROM demo_scenario WHERE scenario_id=?`,
    ).get(publicId) as { status: string; inputChecksum: string | null; previewChecksum: string | null; previewedAt: string | null; snapshotId: number };
    assert.equal(publicScenario.status, "DRAFT");
    assert.match(publicScenario.inputChecksum ?? "", /^[0-9a-f]{64}$/);
    assert.equal(publicScenario.previewChecksum, publicScenario.inputChecksum);
    assert.ok(publicScenario.previewedAt);
    const legacyScenario = db.prepare(
      `SELECT status,input_checksum AS inputChecksum,preview_checksum AS previewChecksum,
              previewed_at AS previewedAt,locked_at AS lockedAt,activated_at AS activatedAt
         FROM demo_scenario WHERE scenario_id=?`,
    ).get(legacyId) as Record<string, string | null>;
    assert.equal(legacyScenario.status, "ACTIVE");
    assert.match(legacyScenario.inputChecksum ?? "", /^[0-9a-f]{64}$/);
    assert.equal(legacyScenario.previewChecksum, legacyScenario.inputChecksum);
    assert.ok(legacyScenario.previewedAt && legacyScenario.lockedAt && legacyScenario.activatedAt);

    assert.deepEqual(classificationCounts(), {
      PRIMARY: 51,
      REVIEW_REQUIRED: 32,
      CONTAINER_LOCATION: 50,
      DEFAULT_EXCLUDED: 197,
    });
    const grouped = Object.fromEntries((db.prepare(
      `SELECT candidate_group AS candidateGroup,COUNT(*) n
         FROM demo_org_plan WHERE scenario_id=? GROUP BY candidate_group`,
    ).all(publicId) as { candidateGroup: string; n: number }[]).map((row) => [row.candidateGroup, row.n]));
    assert.deepEqual(grouped, {
      CONTAINER_LOCATION: 50,
      DEFAULT_EXCLUDED: 197,
      PRIMARY: 51,
      REVIEW_REQUIRED: 32,
    });
    assert.equal(
      scalar(db, `SELECT COUNT(*) n FROM demo_org_plan WHERE scenario_id=? AND plan_status='INCLUDED'`, publicId),
      83,
    );
    assert.equal(
      scalar(db, `SELECT COUNT(*) n FROM demo_org_plan WHERE scenario_id=? AND plan_status='EXCLUDED'`, publicId),
      247,
    );
    assert.equal(
      scalar(
        db,
        `SELECT COUNT(*) n FROM demo_org_plan
          WHERE scenario_id=? AND candidate_group IN ('PRIMARY','REVIEW_REQUIRED')
            AND assumption_basis LIKE 'DEMO_ASSUMPTION%'
            AND assumption_basis LIKE '%내부확인=필수%'`,
        publicId,
      ),
      83,
      "51/32 후보는 근거와 내부확인 필요를 명시해야 합니다.",
    );
    assert.equal(
      scalar(
        db,
        `SELECT COUNT(*) n FROM demo_org_plan
          WHERE scenario_id=? AND evaluation_group_code NOT IN
            ('DEMO_CENTRAL','DEMO_ACADEMIC_ADMIN','DEMO_GRADUATE_ADMIN','DEMO_AFFILIATE_FACILITY','DEMO_NOT_EVALUATED')`,
        publicId,
      ),
      0,
    );

    const bands = db.prepare(
      `SELECT band_code AS code,min_headcount AS min,default_headcount AS base,max_headcount AS max
         FROM demo_org_size_band WHERE scenario_id=? ORDER BY band_code`,
    ).all(publicId) as { code: string; min: number; base: number; max: number }[];
    assert.deepEqual(
      bands,
      DEMO_SIZE_BANDS.map((band) => ({ code: band.code, min: band.minHeadcount, base: band.baseHeadcount, max: band.maxHeadcount }))
        .sort((a, b) => a.code.localeCompare(b.code)),
    );

    const rawNodes = db.prepare(
      `SELECT raw_node_id AS rawNodeId,source_node_key AS sourceNodeKey,name_raw AS nameRaw
         FROM org_source_raw_node WHERE snapshot_id=? ORDER BY source_ordinal,raw_node_id`,
    ).all(publicScenario.snapshotId) as OfficialOrgRawNode[];
    const expected = new Map(buildDemoOrgPlans(rawNodes).map((plan) => [plan.sourceNodeKey, plan]));
    const storedPlans = db.prepare(
      `SELECT n.source_node_key AS sourceNodeKey,p.candidate_group AS candidateGroup,
              p.plan_status AS planStatus,p.band_code AS bandCode,
              p.headcount_adjustment AS adjustment,p.evaluation_group_code AS evaluationGroup
         FROM demo_org_plan p JOIN org_source_raw_node n ON n.raw_node_id=p.raw_node_id
        WHERE p.scenario_id=? ORDER BY n.source_node_key`,
    ).all(publicId) as {
      sourceNodeKey: string;
      candidateGroup: string;
      planStatus: string;
      bandCode: string | null;
      adjustment: number;
      evaluationGroup: string;
    }[];
    assert.equal(storedPlans.length, 330);
    for (const stored of storedPlans) {
      const plan = expected.get(stored.sourceNodeKey)!;
      assert.deepEqual(stored, {
        sourceNodeKey: plan.sourceNodeKey,
        candidateGroup: plan.candidateClass,
        planStatus: plan.inclusionStatus,
        bandCode: plan.sizeBandCode,
        adjustment: plan.adjustment,
        evaluationGroup: plan.evaluationGroup,
      });
    }
    assert.equal(
      scalar(
        db,
        `SELECT COUNT(*) n FROM demo_org_plan p
          JOIN demo_org_size_band b ON b.scenario_id=p.scenario_id AND b.band_code=p.band_code
         WHERE p.scenario_id=? AND p.plan_status='INCLUDED'
           AND b.default_headcount+p.headcount_adjustment NOT BETWEEN b.min_headcount AND b.max_headcount`,
        publicId,
      ),
      0,
      "모든 결정론적 가감값은 규모등급 범위 안이어야 합니다.",
    );

    for (const [name, expectedRows] of [["교직과정부", 2], ["공학교육혁신센터", 2], ["KMU International Business School", 2]] as const) {
      assert.equal(
        scalar(
          db,
          `SELECT COUNT(*) n FROM demo_org_plan p JOIN org_source_raw_node n ON n.raw_node_id=p.raw_node_id
            WHERE p.scenario_id=? AND n.name_raw=?`,
          publicId,
          name,
        ),
        expectedRows,
        `${name} 동명이름 raw를 자동 병합하면 안 됩니다.`,
      );
    }

    assert.equal(scalar(db, `SELECT COUNT(*) n FROM demo_org_plan WHERE scenario_id=? AND source_kind='LEGACY_DIM_ORG'`, legacyId), 25);
    assert.equal(scalar(db, `SELECT COUNT(*) n FROM v_demo_staffing_preview WHERE scenario_id=?`, legacyId), 100);
    assert.equal(
      scalar(db, `SELECT COUNT(*) n FROM v_demo_staffing_preview WHERE scenario_id=? AND projection_status<>'PREVIEW_NOT_PROJECTED'`, legacyId),
      0,
    );
    assert.equal(scalar(db, `SELECT COUNT(*) n FROM dim_person WHERE person_code LIKE 'D2-%'`), 0, "preview를 실제 인물로 투영하면 안 됩니다.");
    assert.equal(scalar(db, `SELECT COUNT(*) n FROM org_source_review WHERE review_status='PENDING' AND row_version=1`), 330);

    for (const [table, beforeHash] of beforeProtected) {
      assert.equal(tableHash(db, table), beforeHash, `${table} 기존행이 demo sidecar seed로 변경됐습니다.`);
      assert.equal(scalar(db, `SELECT COUNT(*) n FROM ${table}`), beforeProtectedCounts.get(table));
    }

    const edited = db.prepare(
      `SELECT scenario_org_id AS id,row_version AS rowVersion
         FROM demo_org_plan WHERE scenario_id=? AND candidate_group='PRIMARY' ORDER BY scenario_org_id LIMIT 1`,
    ).get(publicId) as { id: number; rowVersion: number };
    const adminNote = "ADMIN_OVERRIDE: 내부 조직명부 확인 대기";
    db.prepare(
      `UPDATE demo_org_plan SET assumption_basis=?,row_version=row_version+1,updated_at=CURRENT_TIMESTAMP
        WHERE scenario_org_id=? AND row_version=?`,
    ).run(adminNote, edited.id, edited.rowVersion);
    const autoStale = db.prepare(
      `SELECT input_checksum AS inputChecksum,preview_checksum AS previewChecksum,previewed_at AS previewedAt
         FROM demo_scenario WHERE scenario_id=?`,
    ).get(publicId) as Record<string, string | null>;
    assert.deepEqual(autoStale, { inputChecksum: null, previewChecksum: null, previewedAt: null }, "014가 직접 plan 변경 즉시 preview checksum을 무효화해야 합니다.");

    const second = seedDemoStaffing(db);
    assert.equal(second.insertedPlans, 0, "재실행은 계획을 중복 생성하면 안 됩니다.");
    const preserved = db.prepare(
      `SELECT assumption_basis AS note,row_version AS rowVersion FROM demo_org_plan WHERE scenario_org_id=?`,
    ).get(edited.id) as { note: string; rowVersion: number };
    assert.deepEqual(preserved, { note: adminNote, rowVersion: edited.rowVersion + 1 });
    const stalePreview = db.prepare(
      `SELECT input_checksum AS inputChecksum,preview_checksum AS previewChecksum,previewed_at AS previewedAt
         FROM demo_scenario WHERE scenario_id=?`,
    ).get(publicId) as Record<string, string | null>;
    assert.deepEqual(stalePreview, { inputChecksum: null, previewChecksum: null, previewedAt: null }, "재seed가 관리자 편집 후 stale 표식을 되돌리면 안 됩니다.");

    const publicBand = db.prepare(
      `SELECT band_code AS code FROM demo_org_size_band WHERE scenario_id=? ORDER BY band_code LIMIT 1`,
    ).get(publicId) as { code: string };
    assert.throws(
      () => db!.prepare(`UPDATE demo_org_size_band SET scenario_id=? WHERE scenario_id=? AND band_code=?`).run(legacyId, publicId, publicBand.code),
      /다른 시나리오로 이동할 수 없습니다/,
    );

    const driftPlan = db.prepare(
      `SELECT p.raw_node_id AS rawNodeId
         FROM demo_org_plan p
        WHERE p.scenario_id=? AND p.plan_status='INCLUDED' AND p.raw_node_id IS NOT NULL
        ORDER BY p.scenario_org_id LIMIT 1`,
    ).get(publicId) as { rawNodeId: number };
    db.exec("BEGIN");
    try {
      const checksum = "a".repeat(64);
      db.prepare(
        `UPDATE demo_scenario
            SET input_checksum=?,preview_checksum=?,previewed_at=?,row_version=row_version+1
          WHERE scenario_id=? AND status='DRAFT'`,
      ).run(checksum, checksum, "2026-08-10T00:00:00+09:00", publicId);
      db.prepare(
        `UPDATE org_source_review
            SET review_status='INCLUDE',row_version=row_version+1,updated_at=CURRENT_TIMESTAMP
          WHERE raw_node_id=?`,
      ).run(driftPlan.rawNodeId);
      assert.throws(
        () => db!.prepare(`DELETE FROM org_source_review WHERE raw_node_id=?`).run(driftPlan.rawNodeId),
        /삭제할 수 없습니다/,
      );
      assert.throws(
        () => db!.prepare(
          `UPDATE demo_scenario SET status='LOCKED',locked_at=? WHERE scenario_id=? AND status='DRAFT'`,
        ).run("2026-08-10T00:00:00+09:00", publicId),
        /공식검수/,
      );
    } finally {
      db.exec("ROLLBACK");
    }

    const snapshotId = publicScenario.snapshotId;
    db.prepare(`UPDATE org_source_snapshot SET source_checksum=? WHERE snapshot_id=?`).run("0".repeat(64), snapshotId);
    assert.throws(() => seedDemoStaffing(db!), /공식 조직 snapshot 기준선 불일치/);
    db.prepare(`UPDATE org_source_snapshot SET source_checksum=? WHERE snapshot_id=?`).run(OFFICIAL_ORG_SOURCE_CHECKSUM, snapshotId);

    assert.equal((db.pragma("foreign_key_check") as unknown[]).length, 0);
    assert.equal(scalar(db, `SELECT COUNT(*) n FROM org_source_review WHERE review_status='PENDING'`), 330);
    for (const [table, beforeHash] of beforeProtected) assert.equal(tableHash(db, table), beforeHash, `${table} 불변성 재실행 실패`);

    console.log("[demo-staffing] 330=51/32/50/197 · 포함83 · preview328 · legacy25/100 · 014/015 stale·검수삭제/drift·멱등·편집보존·FK·기존데이터 불변 통과");
  } finally {
    db?.close();
    assert.ok(tempDir.startsWith(TEMP_PREFIX), "임시 테스트 경로만 정리할 수 있습니다.");
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main();
