/**
 * 국민대학교 공식 조직도 raw snapshot importer.
 *
 * 기본 실행:
 *   npx tsx scripts/import-official-org.ts
 * 경로 재정의:
 *   npx tsx scripts/import-official-org.ts --db=/tmp/kmu.db --file=data/org.json
 *
 * 보장:
 * - 입력과 snapshot key가 같으면 반복 실행해도 행 수가 변하지 않는다.
 * - 기존 검수 결정을 덮어쓰거나 이름으로 정본/dim_org에 자동 연결하지 않는다.
 * - 최초 검수행은 PENDING, 4개 정책 플래그는 모두 REVIEW로 생성한다.
 */
import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE_CODE = "KMU_OFFICIAL_ORG_WEB";
const DEFAULT_SOURCE_FILE = path.join(process.cwd(), "data", "kmu-official-org-nodes-20260810.json");
const DEFAULT_DB_FILE = path.join(process.cwd(), "data", "kmu.db");

type JsonObject = Record<string, unknown>;

interface OfficialOrgNode {
  sourceNodeKey: string;
  parentSourceNodeKey: string | null;
  nameRaw: string;
  detailUrl: string | null;
  sourceOrdinal: number;
}
interface OfficialOrgDocument {
  schemaVersion: string;
  capturedAt: string;
  sourceTitle: string;
  sourceUrl: string;
  sourceChecksum: string;
  extractionMethod: string | null;
  recordCount: number;
  nodes: OfficialOrgNode[];
}

export interface ImportOfficialOrgOptions {
  dbPath?: string;
  filePath?: string;
  actorUserId?: number | null;
}

export interface ImportOfficialOrgResult {
  dbPath: string;
  filePath: string;
  sourceId: number;
  snapshotId: number;
  snapshotKey: string;
  sourceCreated: number;
  snapshotCreated: number;
  rawNodesCreated: number;
  reviewsCreated: number;
  rawNodeTotal: number;
  pendingReviewTotal: number;
  changed: boolean;
}

function sha256(value: string | Buffer): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`[org-import] ${label}이(가) 비어 있거나 문자열이 아닙니다.`);
  }
  return value;
}

function nullableString(value: unknown, label: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  return requiredString(value, label);
}

function parseDocument(input: unknown): OfficialOrgDocument {
  if (!isObject(input)) throw new Error("[org-import] 최상위 JSON은 object여야 합니다.");

  const schemaVersion = requiredString(input.schema_version, "schema_version");
  const capturedAt = requiredString(input.captured_at, "captured_at");
  if (Number.isNaN(Date.parse(capturedAt))) {
    throw new Error(`[org-import] captured_at을 날짜로 해석할 수 없습니다: ${capturedAt}`);
  }

  if (!isObject(input.source)) throw new Error("[org-import] source object가 필요합니다.");
  const sourceTitle = requiredString(input.source.title, "source.title");
  const sourceUrl = requiredString(input.source.url, "source.url");
  try {
    new URL(sourceUrl);
  } catch {
    throw new Error(`[org-import] source.url이 유효한 URL이 아닙니다: ${sourceUrl}`);
  }
  const sourceChecksum = requiredString(input.source.sha256, "source.sha256").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sourceChecksum)) {
    throw new Error("[org-import] source.sha256는 64자 소문자 16진수여야 합니다.");
  }
  const extractionMethod = nullableString(input.source.extraction, "source.extraction");

  if (!Number.isInteger(input.record_count) || (input.record_count as number) < 0) {
    throw new Error("[org-import] record_count는 0 이상 정수여야 합니다.");
  }
  if (!Array.isArray(input.nodes)) throw new Error("[org-import] nodes는 array여야 합니다.");
  if (input.nodes.length !== input.record_count) {
    throw new Error(
      `[org-import] record_count(${input.record_count})와 nodes.length(${input.nodes.length})가 다릅니다.`,
    );
  }

  const keys = new Set<string>();
  const nodes = input.nodes.map((value, sourceOrdinal): OfficialOrgNode => {
    if (!isObject(value)) throw new Error(`[org-import] nodes[${sourceOrdinal}]는 object여야 합니다.`);
    const sourceNodeKey = requiredString(value.source_dept_cd, `nodes[${sourceOrdinal}].source_dept_cd`);
    if (keys.has(sourceNodeKey)) {
      throw new Error(`[org-import] 중복 source_dept_cd입니다: ${sourceNodeKey}`);
    }
    keys.add(sourceNodeKey);
    const nameRaw = requiredString(value.name_raw, `nodes[${sourceOrdinal}].name_raw`);
    const detailUrl = nullableString(value.detail_url, `nodes[${sourceOrdinal}].detail_url`);
    if (detailUrl !== null) {
      try {
        new URL(detailUrl);
      } catch {
        throw new Error(`[org-import] detail_url이 유효한 URL이 아닙니다: ${detailUrl}`);
      }
    }
    const parentSourceNodeKey = nullableString(
      value.parent_source_dept_cd,
      `nodes[${sourceOrdinal}].parent_source_dept_cd`,
    );
    if (parentSourceNodeKey === sourceNodeKey) {
      throw new Error(`[org-import] 조직이 자기 자신을 부모로 가리킵니다: ${sourceNodeKey}`);
    }
    return { sourceNodeKey, parentSourceNodeKey, nameRaw, detailUrl, sourceOrdinal };
  });

  for (const node of nodes) {
    if (node.parentSourceNodeKey !== null && !keys.has(node.parentSourceNodeKey)) {
      throw new Error(
        `[org-import] parent_source_dept_cd가 같은 snapshot에 없습니다: ${node.parentSourceNodeKey}`,
      );
    }
  }

  return {
    schemaVersion,
    capturedAt,
    sourceTitle,
    sourceUrl,
    sourceChecksum,
    extractionMethod,
    recordCount: input.record_count as number,
    nodes,
  };
}

function requireRegistrySchema(db: Database.Database): void {
  const required = [
    "org_source_catalog",
    "org_source_snapshot",
    "org_source_raw_node",
    "org_source_review",
  ];
  const found = new Set(
    (db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${required.map(() => "?").join(",")})`)
      .all(...required) as { name: string }[]).map((row) => row.name),
  );
  const missing = required.filter((name) => !found.has(name));
  if (missing.length > 0) {
    throw new Error(
      `[org-import] 012 migration이 필요합니다. 없는 테이블: ${missing.join(", ")}`,
    );
  }
}

function sameNullable(a: unknown, b: unknown): boolean {
  return (a ?? null) === (b ?? null);
}

export function importOfficialOrg(options: ImportOfficialOrgOptions = {}): ImportOfficialOrgResult {
  const dbPath = path.resolve(options.dbPath ?? process.env.KMU_DB_PATH ?? DEFAULT_DB_FILE);
  const filePath = path.resolve(options.filePath ?? process.env.KMU_ORG_SOURCE_PATH ?? DEFAULT_SOURCE_FILE);
  const actorUserId = options.actorUserId ?? null;
  const fileBuffer = fs.readFileSync(filePath);
  const payloadChecksum = sha256(fileBuffer);

  let parsed: unknown;
  try {
    parsed = JSON.parse(fileBuffer.toString("utf8"));
  } catch (error) {
    throw new Error(`[org-import] JSON 파싱 실패: ${error instanceof Error ? error.message : String(error)}`);
  }
  const document = parseDocument(parsed);
  const snapshotKey = `${SOURCE_CODE}:${sha256(
    `${document.capturedAt}\u0000${document.sourceChecksum}`,
  )}`;
  const sourceBaseUrl = new URL(document.sourceUrl).origin;

  const db = new Database(dbPath);
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  requireRegistrySchema(db);

  let result: ImportOfficialOrgResult;
  try {
    result = db.transaction(() => {
      let sourceCreated = 0;
      let snapshotCreated = 0;
      let rawNodesCreated = 0;
      let reviewsCreated = 0;

      let source = db
        .prepare("SELECT source_id, name, source_type, base_url FROM org_source_catalog WHERE source_code=?")
        .get(SOURCE_CODE) as
        | { source_id: number; name: string; source_type: string; base_url: string | null }
        | undefined;
      if (!source) {
        const inserted = db
          .prepare(
            `INSERT INTO org_source_catalog
               (source_code,name,source_type,base_url,status,note,created_by,updated_by)
             VALUES (?,?, 'PUBLIC_WEB',?,'ACTIVE',?,?,?)`,
          )
          .run(
            SOURCE_CODE,
            document.sourceTitle,
            sourceBaseUrl,
            '공식 대학조직 페이지. 평가단위 여부는 별도 내부검수로 확정한다.',
            actorUserId,
            actorUserId,
          );
        sourceCreated = inserted.changes;
        source = db
          .prepare("SELECT source_id, name, source_type, base_url FROM org_source_catalog WHERE source_code=?")
          .get(SOURCE_CODE) as { source_id: number; name: string; source_type: string; base_url: string | null };
      } else if (source.source_type !== "PUBLIC_WEB" || source.base_url !== sourceBaseUrl) {
        throw new Error("[org-import] 기존 출처 카탈로그가 입력 JSON의 출처와 다릅니다.");
      }

      let snapshot = db
        .prepare(
          `SELECT snapshot_id,schema_version,captured_at,source_url,source_checksum,
                  payload_checksum,record_count,extraction_method
             FROM org_source_snapshot WHERE source_id=? AND snapshot_key=?`,
        )
        .get(source.source_id, snapshotKey) as
        | {
            snapshot_id: number;
            schema_version: string;
            captured_at: string;
            source_url: string;
            source_checksum: string;
            payload_checksum: string;
            record_count: number;
            extraction_method: string | null;
          }
        | undefined;
      if (!snapshot) {
        const inserted = db
          .prepare(
            `INSERT INTO org_source_snapshot
               (source_id,snapshot_key,schema_version,captured_at,source_url,source_checksum,
                payload_checksum,record_count,import_file,extraction_method,status,created_by,updated_by)
             VALUES (?,?,?,?,?,?,?,?,?,?,'IMPORTED',?,?)`,
          )
          .run(
            source.source_id,
            snapshotKey,
            document.schemaVersion,
            document.capturedAt,
            document.sourceUrl,
            document.sourceChecksum,
            payloadChecksum,
            document.recordCount,
            path.relative(process.cwd(), filePath) || path.basename(filePath),
            document.extractionMethod,
            actorUserId,
            actorUserId,
          );
        snapshotCreated = inserted.changes;
        snapshot = db
          .prepare(
            `SELECT snapshot_id,schema_version,captured_at,source_url,source_checksum,
                    payload_checksum,record_count,extraction_method
               FROM org_source_snapshot WHERE source_id=? AND snapshot_key=?`,
          )
          .get(source.source_id, snapshotKey) as typeof snapshot;
      }
      if (!snapshot) throw new Error("[org-import] snapshot 생성/조회에 실패했습니다.");

      const snapshotMatches =
        snapshot.schema_version === document.schemaVersion &&
        snapshot.captured_at === document.capturedAt &&
        snapshot.source_url === document.sourceUrl &&
        snapshot.source_checksum === document.sourceChecksum &&
        snapshot.payload_checksum === payloadChecksum &&
        snapshot.record_count === document.recordCount &&
        sameNullable(snapshot.extraction_method, document.extractionMethod);
      if (!snapshotMatches) {
        throw new Error(
          "[org-import] 같은 snapshot key의 기존 행과 입력이 다릅니다. 원문을 덮어쓰지 않고 수입을 중단합니다.",
        );
      }

      const insertRaw = db.prepare(
        `INSERT OR IGNORE INTO org_source_raw_node
           (snapshot_id,source_node_key,parent_source_node_key,name_raw,detail_url,source_ordinal,payload_checksum)
         VALUES (?,?,?,?,?,?,?)`,
      );
      const selectRaw = db.prepare(
        `SELECT raw_node_id,parent_source_node_key,name_raw,detail_url,source_ordinal,payload_checksum
           FROM org_source_raw_node WHERE snapshot_id=? AND source_node_key=?`,
      );
      const insertReview = db.prepare(
        `INSERT OR IGNORE INTO org_source_review
           (raw_node_id,review_status,legal_employer_code,staffing_unit_status,
            individual_eval_unit_status,dept_performance_unit_status,reward_population_status,
            created_by,updated_by)
         VALUES (?,'PENDING','UNCONFIRMED','REVIEW','REVIEW','REVIEW','REVIEW',?,?)`,
      );

      for (const node of document.nodes) {
        const nodeChecksum = sha256(
          JSON.stringify([
            node.sourceNodeKey,
            node.parentSourceNodeKey,
            node.nameRaw,
            node.detailUrl,
            node.sourceOrdinal,
          ]),
        );
        rawNodesCreated += insertRaw.run(
          snapshot.snapshot_id,
          node.sourceNodeKey,
          node.parentSourceNodeKey,
          node.nameRaw,
          node.detailUrl,
          node.sourceOrdinal,
          nodeChecksum,
        ).changes;
        const raw = selectRaw.get(snapshot.snapshot_id, node.sourceNodeKey) as
          | {
              raw_node_id: number;
              parent_source_node_key: string | null;
              name_raw: string;
              detail_url: string | null;
              source_ordinal: number;
              payload_checksum: string;
            }
          | undefined;
        if (!raw) throw new Error(`[org-import] raw node 생성/조회 실패: ${node.sourceNodeKey}`);
        if (
          !sameNullable(raw.parent_source_node_key, node.parentSourceNodeKey) ||
          raw.name_raw !== node.nameRaw ||
          !sameNullable(raw.detail_url, node.detailUrl) ||
          raw.source_ordinal !== node.sourceOrdinal ||
          raw.payload_checksum !== nodeChecksum
        ) {
          throw new Error(
            `[org-import] 기존 raw node와 입력이 다릅니다(자동 덮어쓰기 금지): ${node.sourceNodeKey}`,
          );
        }
        reviewsCreated += insertReview.run(raw.raw_node_id, actorUserId, actorUserId).changes;
      }

      const rawNodeTotal = (
        db.prepare("SELECT COUNT(*) AS n FROM org_source_raw_node WHERE snapshot_id=?").get(snapshot.snapshot_id) as {
          n: number;
        }
      ).n;
      const pendingReviewTotal = (
        db
          .prepare(
            `SELECT COUNT(*) AS n
               FROM org_source_review r
               JOIN org_source_raw_node n ON n.raw_node_id=r.raw_node_id
              WHERE n.snapshot_id=? AND r.review_status='PENDING'`,
          )
          .get(snapshot.snapshot_id) as { n: number }
      ).n;
      if (rawNodeTotal !== document.recordCount) {
        throw new Error(
          `[org-import] snapshot raw 행 수(${rawNodeTotal})와 record_count(${document.recordCount})가 다릅니다.`,
        );
      }

      const changed = sourceCreated + snapshotCreated + rawNodesCreated + reviewsCreated > 0;
      const auditTableExists =
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='audit_log'").get() !== undefined;
      if (changed && auditTableExists) {
        db.prepare(
          `INSERT INTO audit_log (user_id,action,target_table,target_id,detail)
           VALUES (?,?,?,?,?)`,
        ).run(
          actorUserId,
          "IMPORT_OFFICIAL_ORG_SNAPSHOT",
          "org_source_snapshot",
          String(snapshot.snapshot_id),
          JSON.stringify({
            sourceCode: SOURCE_CODE,
            snapshotKey,
            payloadChecksum,
            recordCount: document.recordCount,
            sourceCreated,
            snapshotCreated,
            rawNodesCreated,
            reviewsCreated,
          }),
        );
      }

      return {
        dbPath,
        filePath,
        sourceId: source.source_id,
        snapshotId: snapshot.snapshot_id,
        snapshotKey,
        sourceCreated,
        snapshotCreated,
        rawNodesCreated,
        reviewsCreated,
        rawNodeTotal,
        pendingReviewTotal,
        changed,
      };
    })();
  } finally {
    db.close();
  }
  return result;
}

function cliArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return Boolean(entry) && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  try {
    const result = importOfficialOrg({ dbPath: cliArg("db"), filePath: cliArg("file") });
    const verb = result.changed ? "수입" : "멱등 재확인";
    console.log(
      `[org-import] ${verb} 완료 — snapshot=${result.snapshotId}, raw=${result.rawNodeTotal}, ` +
        `pending=${result.pendingReviewTotal}, new(raw/review)=${result.rawNodesCreated}/${result.reviewsCreated}`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
