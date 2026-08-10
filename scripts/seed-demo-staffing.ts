/**
 * Phase 2A: 공식 조직 raw와 기존 합성 직원 사이드카에 가상 배치계획만 생성한다.
 * dim_org/dim_person/staff_profile/성과 fact/app_user에는 쓰지 않는다.
 */
import Database from "better-sqlite3";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildDemoOrgPlans,
  DEMO_SIZE_BANDS,
  DEMO_STAFFING_RULE_VERSION,
  OFFICIAL_ORG_RECORD_COUNT,
  OFFICIAL_ORG_SOURCE_CHECKSUM,
  OFFICIAL_ORG_SOURCE_CODE,
  type OfficialOrgRawNode,
} from "../src/generator/demoStaffingPlan";

export const PUBLIC_SCENARIO_CODE = "DEMO_ORG_2026_H2_V1";
export const LEGACY_SCENARIO_CODE = "LEGACY_SYNTHETIC_2026";
const AS_OF_DATE = "2026-08-10";
const FIXED_EVENT_AT = "2026-08-10T00:00:00+09:00";

type ScenarioRow = {
  scenario_id: number;
  scenario_code: string;
  source_snapshot_id: number | null;
  seed_key: string;
  generator_version: string;
  status: string;
  row_version: number;
};

type SnapshotRow = {
  snapshotId: number;
  sourceChecksum: string;
  recordCount: number;
};

export interface DemoStaffingSeedResult {
  publicScenarioId: number;
  legacyScenarioId: number;
  publicRawPlans: number;
  publicIncludedPlans: number;
  publicPreviewPeople: number;
  legacyPlans: number;
  legacyPreviewPeople: number;
  insertedPlans: number;
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function requireSchema(db: Database.Database): void {
  const names = ["demo_scenario", "demo_org_size_band", "demo_org_plan", "v_demo_staffing_preview"];
  const found = new Set((db.prepare(
    `SELECT name FROM sqlite_master WHERE name IN (${names.map(() => "?").join(",")})`,
  ).all(...names) as { name: string }[]).map((row) => row.name));
  const missing = names.filter((name) => !found.has(name));
  if (missing.length) throw new Error(`[demo-staffing-seed] 013 migration이 필요합니다: ${missing.join(", ")}`);
}

function latestOfficialSnapshot(db: Database.Database): SnapshotRow {
  const row = db.prepare(
    `SELECT s.snapshot_id AS snapshotId,s.source_checksum AS sourceChecksum,s.record_count AS recordCount
       FROM org_source_snapshot s
       JOIN org_source_catalog c ON c.source_id=s.source_id
      WHERE c.source_code=? AND s.status IN ('IMPORTED','VALIDATED')
      ORDER BY s.captured_at DESC,s.snapshot_id DESC LIMIT 1`,
  ).get(OFFICIAL_ORG_SOURCE_CODE) as SnapshotRow | undefined;
  if (!row) throw new Error("[demo-staffing-seed] 공식 조직 snapshot이 없습니다. importer를 먼저 실행하세요.");
  if (row.sourceChecksum !== OFFICIAL_ORG_SOURCE_CHECKSUM || row.recordCount !== OFFICIAL_ORG_RECORD_COUNT) {
    throw new Error(
      `[demo-staffing-seed] 공식 조직 snapshot 기준선 불일치 — checksum=${row.sourceChecksum}, count=${row.recordCount}`,
    );
  }
  return row;
}

function scenarioByCode(db: Database.Database, code: string): ScenarioRow | undefined {
  return db.prepare(
    `SELECT scenario_id,scenario_code,source_snapshot_id,seed_key,generator_version,status,row_version
       FROM demo_scenario WHERE scenario_code=?`,
  ).get(code) as ScenarioRow | undefined;
}

function ensurePublicScenario(
  db: Database.Database,
  code: string,
  name: string,
  snapshotId: number,
  seedKey: string,
): { row: ScenarioRow; created: boolean } {
  const inserted = db.prepare(
    `INSERT OR IGNORE INTO demo_scenario
      (scenario_code,name,scenario_kind,as_of_date,source_snapshot_id,seed_key,generator_version,status,
       data_class,max_preview_people,note)
     VALUES (?,?, 'PUBLIC_ORG_SYNTHETIC_PERSON',?,?,?,?, 'DRAFT','SYNTHETIC_ONLY',600,?)`,
  ).run(
    code,
    name,
    AS_OF_DATE,
    snapshotId,
    seedKey,
    seedKey,
    "DEMO_ASSUMPTION: 실제 인원 추정·실제 인사 투영이 아닌 가상 직원 blueprint",
  );
  const row = scenarioByCode(db, code)!;
  if (row.source_snapshot_id !== snapshotId) {
    throw new Error(`[demo-staffing-seed] ${code}가 최신 공식 snapshot과 다릅니다.`);
  }
  if (row.seed_key !== seedKey || row.generator_version !== seedKey) {
    throw new Error(`[demo-staffing-seed] ${code}의 seed/generator 버전이 기준선과 다릅니다.`);
  }
  return { row, created: inserted.changes === 1 };
}

function insertPublicBands(db: Database.Database, scenario: ScenarioRow): void {
  if (scenario.status !== "DRAFT") return;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO demo_org_size_band
      (scenario_id,band_code,label,min_headcount,default_headcount,max_headcount,assumption_note)
     VALUES (?,?,?,?,?,?,?)`,
  );
  for (const band of DEMO_SIZE_BANDS) {
    insert.run(
      scenario.scenario_id,
      band.code,
      band.label,
      band.minHeadcount,
      band.baseHeadcount,
      band.maxHeadcount,
      band.note,
    );
  }
}

function ensureLegacyScenario(
  db: Database.Database,
  legacyRows: { orgId: number; orgCode: string; name: string; deptType: string | null; staffN: number }[],
): { row: ScenarioRow; insertedPlans: number } {
  const checksum = sha256(JSON.stringify(legacyRows));
  let row = scenarioByCode(db, LEGACY_SCENARIO_CODE);
  let created = false;
  if (!row) {
    db.prepare(
      `INSERT INTO demo_scenario
        (scenario_code,name,scenario_kind,as_of_date,source_snapshot_id,seed_key,generator_version,status,
         data_class,max_preview_people,note)
       VALUES (?,?, 'LEGACY_SYNTHETIC',?,NULL,?,?,'DRAFT','SYNTHETIC_ONLY',200,?)`,
    ).run(
      LEGACY_SCENARIO_CODE,
      "기존 합성 직원 100명 기준선",
      AS_OF_DATE,
      LEGACY_SCENARIO_CODE,
      "LEGACY_SIDECAR_V1",
      "기존 dim/fact/user를 수정하지 않고 25개 소속·100명을 읽기전용 미리보기로 보존",
    );
    row = scenarioByCode(db, LEGACY_SCENARIO_CODE)!;
    created = true;
  }
  if (!created) {
    if (row.status !== "ACTIVE") throw new Error("[demo-staffing-seed] 기존 legacy 시나리오는 ACTIVE여야 합니다.");
    const storedChecksum = db.prepare(`SELECT input_checksum value FROM demo_scenario WHERE scenario_id=?`).get(row.scenario_id) as { value: string | null };
    if (storedChecksum.value !== checksum) throw new Error("[demo-staffing-seed] legacy 25개 조직·100명 기준선이 변경되었습니다.");
    return { row, insertedPlans: 0 };
  }

  db.prepare(
    `INSERT INTO demo_org_size_band
      (scenario_id,band_code,label,min_headcount,default_headcount,max_headcount,assumption_note)
     VALUES (?,'LEGACY_4','기존 합성 4명',4,4,4,?)`,
  ).run(row.scenario_id, "DEMO_ASSUMPTION: 기존 seed의 부서별 4명을 sidecar로만 재현");
  const insertPlan = db.prepare(
    `INSERT INTO demo_org_plan
      (scenario_id,org_plan_code,source_kind,raw_node_id,legacy_dim_org_id,display_name,candidate_group,
       plan_status,band_code,headcount_adjustment,evaluation_group_code,dept_type,
       legal_employer_assumption,assumption_basis,effective_from)
     VALUES (?,?,'LEGACY_DIM_ORG',NULL,?,?,'PRIMARY','INCLUDED','LEGACY_4',0,
             'DEMO_CENTRAL',?,'UNCONFIRMED',?,?)`,
  );
  let insertedPlans = 0;
  for (const legacy of legacyRows) {
    insertedPlans += insertPlan.run(
      row.scenario_id,
      `LEGACY-${legacy.orgCode}`,
      legacy.orgId,
      legacy.name,
      legacy.deptType,
      "DEMO_ASSUMPTION: 기존 합성 직원 소속을 읽기전용 blueprint로만 보존; 공식 조직·실제 인원 아님",
      AS_OF_DATE,
    ).changes;
  }
  db.prepare(
    `UPDATE demo_scenario
        SET status='LOCKED',input_checksum=?,preview_checksum=?,previewed_at=?,locked_at=?,
            row_version=row_version+1,updated_at=CURRENT_TIMESTAMP
      WHERE scenario_id=? AND status='DRAFT'`,
  ).run(checksum, checksum, FIXED_EVENT_AT, FIXED_EVENT_AT, row.scenario_id);
  db.prepare(
    `UPDATE demo_scenario
        SET status='ACTIVE',activated_at=?,row_version=row_version+1,
            updated_at=CURRENT_TIMESTAMP
      WHERE scenario_id=? AND status='LOCKED'`,
  ).run(FIXED_EVENT_AT, row.scenario_id);
  row = scenarioByCode(db, LEGACY_SCENARIO_CODE)!;
  return { row, insertedPlans };
}

export function seedDemoStaffing(db: Database.Database): DemoStaffingSeedResult {
  db.pragma("foreign_keys = ON");
  requireSchema(db);
  const snapshot = latestOfficialSnapshot(db);
  const rawNodes = db.prepare(
    `SELECT n.raw_node_id AS rawNodeId,n.source_node_key AS sourceNodeKey,n.name_raw AS nameRaw
       FROM org_source_raw_node n
      WHERE n.snapshot_id=? ORDER BY n.source_ordinal,n.raw_node_id`,
  ).all(snapshot.snapshotId) as OfficialOrgRawNode[];
  const publicPlans = buildDemoOrgPlans(rawNodes);

  const legacyRows = db.prepare(
    `SELECT o.org_id AS orgId,o.org_code AS orgCode,o.name,o.dept_type AS deptType,COUNT(*) AS staffN
       FROM dim_person p JOIN dim_org o ON o.org_id=p.org_id
      WHERE p.person_type='STAFF'
      GROUP BY o.org_id,o.org_code,o.name,o.dept_type ORDER BY o.org_id`,
  ).all() as { orgId: number; orgCode: string; name: string; deptType: string | null; staffN: number }[];
  if (legacyRows.length !== 25 || legacyRows.reduce((sum, row) => sum + row.staffN, 0) !== 100 || legacyRows.some((row) => row.staffN !== 4)) {
    throw new Error("[demo-staffing-seed] legacy 기준선은 25개 조직·조직별 4명·총 100명이어야 합니다.");
  }

  let insertedPlans = 0;
  const result = db.transaction(() => {
    const publicScenarioResult = ensurePublicScenario(
      db,
      PUBLIC_SCENARIO_CODE,
      "공식 조직 기반 가상 직원 배치 V1",
      snapshot.snapshotId,
      DEMO_STAFFING_RULE_VERSION,
    );
    const publicCreated = publicScenarioResult.created;
    const publicScenario = publicScenarioResult.row;
    insertPublicBands(db, publicScenario);

    if (publicScenario.status === "DRAFT") {
      const reviews = new Map((db.prepare(
        `SELECT r.raw_node_id AS rawNodeId,r.review_status AS reviewStatus,r.row_version AS rowVersion
           FROM org_source_review r JOIN org_source_raw_node n ON n.raw_node_id=r.raw_node_id
          WHERE n.snapshot_id=?`,
      ).all(snapshot.snapshotId) as { rawNodeId: number; reviewStatus: string; rowVersion: number }[])
        .map((row) => [row.rawNodeId, row]));
      const insertPlan = db.prepare(
        `INSERT OR IGNORE INTO demo_org_plan
          (scenario_id,org_plan_code,source_kind,raw_node_id,legacy_dim_org_id,display_name,candidate_group,
           plan_status,band_code,headcount_adjustment,evaluation_group_code,dept_type,
           legal_employer_assumption,assumption_basis,source_review_status,source_review_row_version,effective_from)
         VALUES (?,?,'OFFICIAL_RAW',?,NULL,?,?,?,?,?,?,?,'UNCONFIRMED',?,?,?,?)`,
      );
      for (const plan of publicPlans) {
        const review = reviews.get(plan.rawNodeId);
        if (!review) throw new Error(`[demo-staffing-seed] 공식 검수행이 없습니다: ${plan.sourceNodeKey}`);
        insertedPlans += insertPlan.run(
          publicScenario.scenario_id,
          `ORG-${plan.sourceNodeKey}`,
          plan.rawNodeId,
          plan.nameRaw,
          plan.candidateClass,
          plan.inclusionStatus,
          plan.sizeBandCode,
          plan.adjustment,
          plan.evaluationGroup,
          plan.category,
          plan.note,
          review.reviewStatus,
          review.rowVersion,
          AS_OF_DATE,
        ).changes;
      }
      if (publicCreated) {
        const checksum = sha256(JSON.stringify(publicPlans.map((plan) => ({
          code: plan.sourceNodeKey,
          candidateClass: plan.candidateClass,
          inclusionStatus: plan.inclusionStatus,
          band: plan.sizeBandCode,
          adjustment: plan.adjustment,
          evaluationGroup: plan.evaluationGroup,
        }))));
        db.prepare(
          `UPDATE demo_scenario
              SET input_checksum=?,preview_checksum=?,previewed_at=?,updated_at=CURRENT_TIMESTAMP
            WHERE scenario_id=? AND status='DRAFT'`,
        ).run(checksum, checksum, FIXED_EVENT_AT, publicScenario.scenario_id);
      }
    }
    const legacy = ensureLegacyScenario(db, legacyRows);
    insertedPlans += legacy.insertedPlans;
    return { publicScenario, legacy: legacy.row };
  })();

  const count = (sql: string, ...params: unknown[]) => Number((db.prepare(sql).get(...params) as { n: number }).n);
  const publicRawPlans = count(`SELECT COUNT(*) n FROM demo_org_plan WHERE scenario_id=?`, result.publicScenario.scenario_id);
  const publicIncludedPlans = count(
    `SELECT COUNT(*) n FROM demo_org_plan WHERE scenario_id=? AND plan_status='INCLUDED'`,
    result.publicScenario.scenario_id,
  );
  const publicPreviewPeople = count(
    `SELECT COUNT(*) n FROM v_demo_staffing_preview WHERE scenario_id=?`,
    result.publicScenario.scenario_id,
  );
  const legacyPlans = count(`SELECT COUNT(*) n FROM demo_org_plan WHERE scenario_id=?`, result.legacy.scenario_id);
  const legacyPreviewPeople = count(
    `SELECT COUNT(*) n FROM v_demo_staffing_preview WHERE scenario_id=?`,
    result.legacy.scenario_id,
  );
  return {
    publicScenarioId: result.publicScenario.scenario_id,
    legacyScenarioId: result.legacy.scenario_id,
    publicRawPlans,
    publicIncludedPlans,
    publicPreviewPeople,
    legacyPlans,
    legacyPreviewPeople,
    insertedPlans,
  };
}

function cliArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return Boolean(entry) && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  const dbPath = path.resolve(cliArg("db") ?? process.env.KMU_DB_PATH ?? path.join(process.cwd(), "data", "kmu.db"));
  const db = new Database(dbPath);
  try {
    const result = seedDemoStaffing(db);
    console.log(
      `[demo-staffing-seed] 완료 — official ${result.publicRawPlans}계획/${result.publicIncludedPlans}후보/${result.publicPreviewPeople}명` +
        ` · legacy ${result.legacyPlans}계획/${result.legacyPreviewPeople}명 · 신규계획 ${result.insertedPlans}`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
