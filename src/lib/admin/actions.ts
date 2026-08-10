"use server";

import type BetterSqlite3 from "better-sqlite3";
import { revalidatePath } from "next/cache";
import { requirePerformanceAdmin } from "./access";
import { withWrite } from "@/lib/tx";
import type { AdminCommandResult, PerformanceAdminCommand } from "./performance";

type MutationResult = AdminCommandResult & {
  audit: { action: string; table: string; id?: number; before?: unknown; after?: unknown };
};

const ITEM_KINDS = new Set(["STRATEGY", "CORE_TASK", "EXECUTION_TASK"]);
const KPI_LEVELS = new Set(["UNIVERSITY", "DEPARTMENT", "INDIVIDUAL"]);
const DIRECTIONS = new Set(["UP", "DOWN", "RANGE", "TARGET"]);
const RESPONSIBILITIES = new Set(["RELATED", "OWNER", "CO_OWNER", "CONTRIBUTOR", "SUPPORT", "REVIEWER"]);
const ASSIGNMENT_ROLES = new Set(["OWNER", "EXECUTOR", "REVIEWER"]);
const ORG_REVIEW_STATUSES = new Set(["PENDING", "INCLUDE", "CONTAINER", "ALIAS", "EXCLUDE"]);
const ORG_SCOPE_STATUSES = new Set(["REVIEW", "YES", "NO"]);
const LEGAL_EMPLOYER_CODES = new Set(["UNCONFIRMED", "KMU", "KMU_IACF", "OTHER"]);
const DEMO_INCLUSION_STATUSES = new Set(["INCLUDED", "EXCLUDED"]);
const DEMO_SIZE_BAND_CODES = new Set(["DEMO_S", "DEMO_M", "DEMO_L", "DEMO_V"]);
const DEMO_EVALUATION_GROUPS = new Set([
  "DEMO_CENTRAL",
  "DEMO_ACADEMIC_ADMIN",
  "DEMO_GRADUATE_ADMIN",
  "DEMO_AFFILIATE_FACILITY",
  "DEMO_NOT_EVALUATED",
]);

function requiredText(value: unknown, label: string, max = 200): string {
  const v = String(value ?? "").trim();
  if (!v) throw new Error(`${label}은(는) 필수입니다.`);
  if (v.length > max) throw new Error(`${label}은(는) ${max}자 이하여야 합니다.`);
  return v;
}

function optionalText(value: unknown, max = 1000): string | null {
  const v = String(value ?? "").trim();
  if (!v) return null;
  if (v.length > max) throw new Error(`입력값은 ${max}자 이하여야 합니다.`);
  return v;
}

function int(value: unknown, label: string, min = 1): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new Error(`${label} 값이 올바르지 않습니다.`);
  return n;
}

function finite(value: unknown, label: string, min = -Infinity, max = Infinity): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${label} 값이 올바르지 않습니다.`);
  return n;
}

function nullableFinite(value: unknown, label: string, min = -Infinity, max = Infinity): number | null {
  if (value == null || value === "") return null;
  return finite(value, label, min, max);
}

function date(value: unknown, label: string): string {
  const v = requiredText(value, label, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) {
    throw new Error(`${label}은 YYYY-MM-DD 형식이어야 합니다.`);
  }
  return v;
}

function oneOf<T extends string>(value: unknown, allowed: Set<string>, label: string): T {
  const v = String(value ?? "");
  if (!allowed.has(v)) throw new Error(`${label} 값이 허용 범위를 벗어났습니다.`);
  return v as T;
}

function changed(result: BetterSqlite3.RunResult, label: string): void {
  if (result.changes !== 1) throw new Error(`${label}이(가) 다른 관리자에 의해 변경되었거나 존재하지 않습니다. 새로고침 후 다시 시도하세요.`);
}

function row(db: BetterSqlite3.Database, table: string, key: string, id: number): any {
  // table/key는 아래 switch 내부 상수에서만 전달한다.
  return db.prepare(`SELECT * FROM ${table} WHERE ${key}=?`).get(id);
}

function assertPlanDraft(db: BetterSqlite3.Database, planId: number): void {
  const r = db.prepare(`SELECT status FROM strategy_plan WHERE plan_id=?`).get(planId) as { status: string } | undefined;
  if (!r) throw new Error("발전계획 버전을 찾을 수 없습니다.");
  if (r.status !== "DRAFT") throw new Error("게시된 발전계획은 직접 수정할 수 없습니다. 새 초안 버전을 만드세요.");
}

function assertPolicyDraft(db: BetterSqlite3.Database, policyId: number): void {
  const r = db.prepare(`SELECT status FROM reward_policy WHERE policy_id=?`).get(policyId) as { status: string } | undefined;
  if (!r) throw new Error("보상정책을 찾을 수 없습니다.");
  if (r.status !== "DRAFT") throw new Error("게시된 보상정책은 직접 수정할 수 없습니다. 새 버전을 복제하세요.");
}

function assertRateTableDraft(db: BetterSqlite3.Database, tableId: number): void {
  const r = db.prepare(`SELECT status FROM bnd_rate_table WHERE rate_table_id=?`).get(tableId) as { status: string } | undefined;
  if (!r) throw new Error("BND 기준금액표를 찾을 수 없습니다.");
  if (r.status !== "DRAFT") throw new Error("게시된 기준금액표는 직접 수정할 수 없습니다.");
}

function validateBands(db: BetterSqlite3.Database, policyId: number): void {
  const bands = db.prepare(
    `SELECT band_code AS code, lower_percentile AS lo, upper_percentile AS hi
       FROM reward_policy_band WHERE policy_id=? ORDER BY sort_order`,
  ).all(policyId) as { code: string; lo: number; hi: number }[];
  if (bands.length !== 3 || bands.map((b) => b.code).join(",") !== "TOP,MIDDLE,BOTTOM") {
    throw new Error("보상구간은 TOP/MIDDLE/BOTTOM 3개여야 합니다.");
  }
  if (bands[0].lo !== 0 || bands[2].hi !== 100 || bands[0].hi !== bands[1].lo || bands[1].hi !== bands[2].lo) {
    throw new Error("보상구간은 0~100%를 겹침과 공백 없이 연결해야 합니다.");
  }
}

function execute(db: BetterSqlite3.Database, cmd: PerformanceAdminCommand, userId: number | null): MutationResult {
  switch (cmd.type) {
    case "CREATE_ITEM": {
      const planId = int(cmd.planId, "계획");
      const parentId = int(cmd.parentItemId, "상위과제");
      const kind = oneOf(cmd.itemKind, ITEM_KINDS, "과제유형");
      const code = requiredText(cmd.code, "과제코드", 40);
      const name = requiredText(cmd.name, "과제명", 300);
      const page = nullableFinite(cmd.sourcePage, "원문 페이지", 1, 999);
      assertPlanDraft(db, planId);
      const parent = db.prepare(`SELECT plan_id AS planId, item_kind AS kind FROM strategy_item WHERE item_id=? AND is_active=1`).get(parentId) as any;
      if (!parent || parent.planId !== planId) throw new Error("같은 계획의 활성 상위과제를 선택하세요.");
      if (kind === "STRATEGY" || (kind === "CORE_TASK" && parent.kind !== "STRATEGY") || (kind === "EXECUTION_TASK" && parent.kind !== "CORE_TASK")) {
        throw new Error("과제 계층이 올바르지 않습니다.");
      }
      const order = (db.prepare(`SELECT COALESCE(MAX(sort_order),0)+1 n FROM strategy_item WHERE plan_id=?`).get(planId) as any).n;
      const r = db.prepare(
        `INSERT INTO strategy_item (plan_id,parent_item_id,item_kind,item_code,name,source_page,sort_order,created_by,updated_by)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      ).run(planId, parentId, kind, code, name, page, order, userId, userId);
      const id = Number(r.lastInsertRowid);
      return { ok: true, message: `${code} 과제를 추가했습니다.`, id, audit: { action: "CREATE_STRATEGY_ITEM", table: "strategy_item", id, after: row(db, "strategy_item", "item_id", id) } };
    }
    case "UPDATE_ITEM": {
      const id = int(cmd.id, "과제");
      const version = int(cmd.rowVersion, "행 버전");
      const before = row(db, "strategy_item", "item_id", id);
      if (!before) throw new Error("과제를 찾을 수 없습니다.");
      assertPlanDraft(db, before.plan_id);
      const code = requiredText(cmd.code, "과제코드", 40);
      const name = requiredText(cmd.name, "과제명", 300);
      const page = nullableFinite(cmd.sourcePage, "원문 페이지", 1, 999);
      const r = db.prepare(
        `UPDATE strategy_item SET item_code=?,name=?,source_page=?,row_version=row_version+1,
                updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE item_id=? AND row_version=?`,
      ).run(code, name, page, userId, id, version);
      changed(r, "과제");
      return { ok: true, message: `${code} 과제를 수정했습니다.`, id, audit: { action: "UPDATE_STRATEGY_ITEM", table: "strategy_item", id, before, after: row(db, "strategy_item", "item_id", id) } };
    }
    case "SET_ITEM_ACTIVE": {
      const id = int(cmd.id, "과제");
      const version = int(cmd.rowVersion, "행 버전");
      const before = row(db, "strategy_item", "item_id", id);
      if (!before) throw new Error("과제를 찾을 수 없습니다.");
      assertPlanDraft(db, before.plan_id);
      if (!cmd.active) {
        const activeChild = db.prepare(`SELECT 1 FROM strategy_item WHERE parent_item_id=? AND is_active=1 LIMIT 1`).get(id);
        if (activeChild) throw new Error("활성 하위과제를 먼저 정리해야 합니다.");
        if (db.prepare(`SELECT 1 FROM strategy_kpi WHERE item_id=? AND is_active=1 LIMIT 1`).get(id)) {
          throw new Error("이 과제에 연결된 활성 KPI를 먼저 정리하세요.");
        }
        if (db.prepare(`SELECT 1 FROM strategy_org_map WHERE item_id=? AND is_active=1 LIMIT 1`).get(id)) {
          throw new Error("이 과제에 연결된 활성 부서매핑을 먼저 정리하세요.");
        }
      }
      const r = db.prepare(
        `UPDATE strategy_item SET is_active=?,row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP
          WHERE item_id=? AND row_version=?`,
      ).run(cmd.active ? 1 : 0, userId, id, version);
      changed(r, "과제");
      return { ok: true, message: cmd.active ? "과제를 복원했습니다." : "과제를 비활성화했습니다.", id, audit: { action: cmd.active ? "RESTORE_STRATEGY_ITEM" : "ARCHIVE_STRATEGY_ITEM", table: "strategy_item", id, before, after: row(db, "strategy_item", "item_id", id) } };
    }
    case "CREATE_KPI": {
      const planId = int(cmd.planId, "계획");
      assertPlanDraft(db, planId);
      const itemId = cmd.itemId == null ? null : int(cmd.itemId, "연결과제");
      if (itemId != null && !db.prepare(`SELECT 1 FROM strategy_item WHERE item_id=? AND plan_id=? AND is_active=1`).get(itemId, planId)) throw new Error("같은 계획의 활성 과제를 선택하세요.");
      const code = requiredText(cmd.code, "KPI 코드", 50);
      const name = requiredText(cmd.name, "KPI 명", 300);
      const level = oneOf(cmd.level, KPI_LEVELS, "KPI 수준");
      const direction = oneOf(cmd.direction, DIRECTIONS, "성과방향");
      const r = db.prepare(
        `INSERT INTO strategy_kpi (plan_id,item_id,kpi_code,name,kpi_level,unit,direction,is_official,created_by,updated_by)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ).run(planId, itemId, code, name, level, optionalText(cmd.unit, 40), direction, cmd.official ? 1 : 0, userId, userId);
      const id = Number(r.lastInsertRowid);
      return { ok: true, message: `${code} KPI를 추가했습니다.`, id, audit: { action: "CREATE_STRATEGY_KPI", table: "strategy_kpi", id, after: row(db, "strategy_kpi", "kpi_id", id) } };
    }
    case "UPDATE_KPI": {
      const id = int(cmd.id, "KPI");
      const version = int(cmd.rowVersion, "행 버전");
      const before = row(db, "strategy_kpi", "kpi_id", id);
      if (!before) throw new Error("KPI를 찾을 수 없습니다.");
      assertPlanDraft(db, before.plan_id);
      const itemId = cmd.itemId == null ? null : int(cmd.itemId, "연결과제");
      if (itemId != null && !db.prepare(`SELECT 1 FROM strategy_item WHERE item_id=? AND plan_id=? AND is_active=1`).get(itemId, before.plan_id)) throw new Error("같은 계획의 활성 과제를 선택하세요.");
      const r = db.prepare(
        `UPDATE strategy_kpi SET item_id=?,kpi_code=?,name=?,kpi_level=?,unit=?,direction=?,
                row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP
          WHERE kpi_id=? AND row_version=?`,
      ).run(itemId, requiredText(cmd.code, "KPI 코드", 50), requiredText(cmd.name, "KPI 명", 300), oneOf(cmd.level, KPI_LEVELS, "KPI 수준"), optionalText(cmd.unit, 40), oneOf(cmd.direction, DIRECTIONS, "성과방향"), userId, id, version);
      changed(r, "KPI");
      return { ok: true, message: "KPI를 수정했습니다.", id, audit: { action: "UPDATE_STRATEGY_KPI", table: "strategy_kpi", id, before, after: row(db, "strategy_kpi", "kpi_id", id) } };
    }
    case "UPDATE_KPI_TARGETS": {
      const id = int(cmd.id, "KPI");
      const version = int(cmd.rowVersion, "행 버전");
      const kpi = row(db, "strategy_kpi", "kpi_id", id);
      if (!kpi) throw new Error("KPI를 찾을 수 없습니다.");
      assertPlanDraft(db, kpi.plan_id);
      if (!Array.isArray(cmd.targets) || cmd.targets.length !== 5) throw new Error("2025~2029 목표 5개를 모두 입력하세요.");
      const years = cmd.targets.map((t) => int(t.year, "목표연도", 2025));
      if (years.join(",") !== "2025,2026,2027,2028,2029") throw new Error("목표연도는 2025~2029여야 합니다.");
      const before = db.prepare(`SELECT * FROM strategy_kpi_target WHERE kpi_id=? ORDER BY target_year`).all(id);
      const bump = db.prepare(`UPDATE strategy_kpi SET row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE kpi_id=? AND row_version=?`).run(userId, id, version);
      changed(bump, "KPI 목표");
      const upsert = db.prepare(
        `INSERT INTO strategy_kpi_target
          (kpi_id,target_year,period_code,target_value,target_text,status,created_by,updated_by)
         VALUES (?,?,'ANNUAL',?,?, 'DRAFT',?,?)
         ON CONFLICT(kpi_id,target_year,period_code) DO UPDATE SET
           target_value=excluded.target_value,target_text=excluded.target_text,status='DRAFT',
           row_version=strategy_kpi_target.row_version+1,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`,
      );
      for (const target of cmd.targets) {
        const targetValue = finite(target.value, `${target.year} 목표`, -1e15, 1e15);
        upsert.run(id, target.year, targetValue, String(targetValue), userId, userId);
      }
      const after = db.prepare(`SELECT * FROM strategy_kpi_target WHERE kpi_id=? ORDER BY target_year`).all(id);
      return { ok: true, message: "2025~2029 KPI 목표를 운영 초안으로 저장했습니다.", id, audit: { action: "UPDATE_STRATEGY_KPI_TARGETS", table: "strategy_kpi_target", id, before, after } };
    }
    case "SET_KPI_ACTIVE": {
      const id = int(cmd.id, "KPI");
      const version = int(cmd.rowVersion, "행 버전");
      const before = row(db, "strategy_kpi", "kpi_id", id);
      if (!before) throw new Error("KPI를 찾을 수 없습니다.");
      assertPlanDraft(db, before.plan_id);
      if (!cmd.active && db.prepare(`SELECT 1 FROM strategy_org_map WHERE kpi_id=? AND is_active=1 LIMIT 1`).get(id)) {
        throw new Error("이 KPI에 연결된 활성 부서매핑을 먼저 정리하세요.");
      }
      const r = db.prepare(`UPDATE strategy_kpi SET is_active=?,row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE kpi_id=? AND row_version=?`).run(cmd.active ? 1 : 0, userId, id, version);
      changed(r, "KPI");
      return { ok: true, message: cmd.active ? "KPI를 복원했습니다." : "KPI를 비활성화했습니다.", id, audit: { action: cmd.active ? "RESTORE_STRATEGY_KPI" : "ARCHIVE_STRATEGY_KPI", table: "strategy_kpi", id, before, after: row(db, "strategy_kpi", "kpi_id", id) } };
    }
    case "CREATE_ORG_MAP": {
      const itemId = cmd.itemId == null ? null : int(cmd.itemId, "과제");
      const kpiId = cmd.kpiId == null ? null : int(cmd.kpiId, "KPI");
      if ((itemId == null) === (kpiId == null)) throw new Error("과제 또는 KPI 중 하나만 선택하세요.");
      const orgId = int(cmd.orgId, "부서");
      const org = db.prepare(`SELECT name FROM dim_org WHERE org_id=? AND is_active=1 AND org_kind='ADMIN'`).get(orgId) as { name: string } | undefined;
      if (!org) throw new Error("활성 행정부서를 찾을 수 없습니다.");
      const planId = itemId != null
        ? (db.prepare(`SELECT plan_id FROM strategy_item WHERE item_id=?`).get(itemId) as any)?.plan_id
        : (db.prepare(`SELECT plan_id FROM strategy_kpi WHERE kpi_id=?`).get(kpiId) as any)?.plan_id;
      if (!planId) throw new Error("연결 대상을 찾을 수 없습니다.");
      assertPlanDraft(db, planId);
      const targetIsActive = itemId != null
        ? db.prepare(`SELECT 1 FROM strategy_item WHERE item_id=? AND is_active=1`).get(itemId)
        : db.prepare(`SELECT 1 FROM strategy_kpi WHERE kpi_id=? AND is_active=1`).get(kpiId);
      if (!targetIsActive) throw new Error("활성 과제 또는 KPI에만 부서를 매핑할 수 있습니다.");
      const responsibility = oneOf(cmd.responsibility, RESPONSIBILITIES, "책임유형");
      const weight = nullableFinite(cmd.weight, "기여가중치", 0, 100);
      const duplicate = itemId != null
        ? db.prepare(`SELECT 1 FROM strategy_org_map WHERE item_id=? AND target_type='ORG' AND org_id=? AND responsibility=? AND is_active=1`).get(itemId, orgId, responsibility)
        : db.prepare(`SELECT 1 FROM strategy_org_map WHERE kpi_id=? AND target_type='ORG' AND org_id=? AND responsibility=? AND is_active=1`).get(kpiId, orgId, responsibility);
      if (duplicate) throw new Error("동일한 대상·부서·책임유형의 활성 매핑이 이미 있습니다.");
      const r = db.prepare(
        `INSERT INTO strategy_org_map (item_id,kpi_id,target_type,org_id,target_label,responsibility,contribution_weight,source_note,created_by,updated_by)
         VALUES (?,?, 'ORG',?,?,?,?,?,?,?)`,
      ).run(itemId, kpiId, orgId, org.name, responsibility, weight, optionalText(cmd.sourceNote, 500), userId, userId);
      const id = Number(r.lastInsertRowid);
      return { ok: true, message: `${org.name} 부서를 매핑했습니다.`, id, audit: { action: "CREATE_STRATEGY_ORG_MAP", table: "strategy_org_map", id, after: row(db, "strategy_org_map", "map_id", id) } };
    }
    case "UPDATE_ORG_MAP": {
      const id = int(cmd.id, "부서매핑");
      const version = int(cmd.rowVersion, "행 버전");
      const before = row(db, "strategy_org_map", "map_id", id);
      if (!before) throw new Error("부서매핑을 찾을 수 없습니다.");
      if (before.target_type === "ORG_GROUP" || before.target_type === "ALL_ORGS") {
        throw new Error("조직집합·전체부서는 원문 범위로 보존해야 합니다. 실제 운영 부서는 새 매핑으로 추가하세요.");
      }
      const planId = before.item_id != null
        ? (db.prepare(`SELECT plan_id FROM strategy_item WHERE item_id=?`).get(before.item_id) as any)?.plan_id
        : (db.prepare(`SELECT plan_id FROM strategy_kpi WHERE kpi_id=?`).get(before.kpi_id) as any)?.plan_id;
      assertPlanDraft(db, planId);
      const orgId = int(cmd.orgId, "부서");
      const org = db.prepare(`SELECT name FROM dim_org WHERE org_id=? AND is_active=1 AND org_kind='ADMIN'`).get(orgId) as { name: string } | undefined;
      if (!org) throw new Error("활성 행정부서를 찾을 수 없습니다.");
      const responsibility = oneOf(cmd.responsibility, RESPONSIBILITIES, "책임유형");
      const duplicate = before.item_id != null
        ? db.prepare(`SELECT 1 FROM strategy_org_map WHERE item_id=? AND target_type='ORG' AND org_id=? AND responsibility=? AND is_active=1 AND map_id<>?`).get(before.item_id, orgId, responsibility, id)
        : db.prepare(`SELECT 1 FROM strategy_org_map WHERE kpi_id=? AND target_type='ORG' AND org_id=? AND responsibility=? AND is_active=1 AND map_id<>?`).get(before.kpi_id, orgId, responsibility, id);
      if (duplicate) throw new Error("동일한 대상·부서·책임유형의 활성 매핑이 이미 있습니다.");
      const r = db.prepare(
        `UPDATE strategy_org_map SET target_type='ORG',org_id=?,responsibility=?,contribution_weight=?,
                row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE map_id=? AND row_version=?`,
      ).run(orgId, responsibility, nullableFinite(cmd.weight, "기여가중치", 0, 100), userId, id, version);
      changed(r, "부서매핑");
      return { ok: true, message: "부서매핑을 확정했습니다.", id, audit: { action: "UPDATE_STRATEGY_ORG_MAP", table: "strategy_org_map", id, before, after: row(db, "strategy_org_map", "map_id", id) } };
    }
    case "SET_ORG_MAP_ACTIVE": {
      const id = int(cmd.id, "부서매핑");
      const version = int(cmd.rowVersion, "행 버전");
      const before = row(db, "strategy_org_map", "map_id", id);
      if (!before) throw new Error("부서매핑을 찾을 수 없습니다.");
      const planId = before.item_id != null
        ? (db.prepare(`SELECT plan_id FROM strategy_item WHERE item_id=?`).get(before.item_id) as any)?.plan_id
        : (db.prepare(`SELECT plan_id FROM strategy_kpi WHERE kpi_id=?`).get(before.kpi_id) as any)?.plan_id;
      assertPlanDraft(db, planId);
      if (!cmd.active && db.prepare(`SELECT 1 FROM strategy_person_assignment WHERE map_id=? AND status='ACTIVE' LIMIT 1`).get(id)) throw new Error("활성 수행자 배정을 먼저 종료하세요.");
      const r = db.prepare(`UPDATE strategy_org_map SET is_active=?,row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE map_id=? AND row_version=?`).run(cmd.active ? 1 : 0, userId, id, version);
      changed(r, "부서매핑");
      return { ok: true, message: cmd.active ? "부서매핑을 복원했습니다." : "부서매핑을 비활성화했습니다.", id, audit: { action: cmd.active ? "RESTORE_STRATEGY_ORG_MAP" : "ARCHIVE_STRATEGY_ORG_MAP", table: "strategy_org_map", id, before, after: row(db, "strategy_org_map", "map_id", id) } };
    }
    case "CREATE_ASSIGNMENT": {
      const mapId = int(cmd.mapId, "부서매핑");
      const personId = int(cmd.personId, "수행자");
      const map = row(db, "strategy_org_map", "map_id", mapId);
      if (!map || !map.is_active || map.target_type !== "ORG") throw new Error("먼저 실제 부서로 확정된 활성 매핑을 선택하세요.");
      const person = db.prepare(`SELECT p.org_id AS orgId FROM dim_person p JOIN staff_profile sp ON sp.person_id=p.person_id WHERE p.person_id=? AND p.person_type='STAFF' AND p.status='ACTIVE'`).get(personId) as any;
      if (!person) throw new Error("재직 중인 직원 수행자를 찾을 수 없습니다.");
      if (person.orgId !== map.org_id) throw new Error("수행자의 현재 소속이 매핑 부서와 다릅니다. 해당 소속의 매핑을 먼저 추가하세요.");
      const planId = map.item_id != null
        ? (db.prepare(`SELECT plan_id FROM strategy_item WHERE item_id=?`).get(map.item_id) as any)?.plan_id
        : (db.prepare(`SELECT plan_id FROM strategy_kpi WHERE kpi_id=?`).get(map.kpi_id) as any)?.plan_id;
      assertPlanDraft(db, planId);
      const assignmentRole = oneOf(cmd.assignmentRole, ASSIGNMENT_ROLES, "수행역할");
      const validFrom = date(cmd.validFrom, "시작일");
      if (db.prepare(`SELECT 1 FROM strategy_person_assignment WHERE map_id=? AND person_id=? AND assignment_role=? AND status='ACTIVE' LIMIT 1`).get(mapId, personId, assignmentRole)) {
        throw new Error("동일한 수행자·역할의 활성 배정이 이미 있습니다.");
      }
      const r = db.prepare(
        `INSERT INTO strategy_person_assignment
          (map_id,person_id,assignment_role,allocation_pct,org_id_snapshot,valid_from,status,created_by,updated_by)
         VALUES (?,?,?,?,?,?,'ACTIVE',?,?)`,
      ).run(mapId, personId, assignmentRole, nullableFinite(cmd.allocationPct, "투입률", 0, 100), person.orgId, validFrom, userId, userId);
      const id = Number(r.lastInsertRowid);
      return { ok: true, message: "실제 수행자를 배정했습니다.", id, audit: { action: "CREATE_STRATEGY_ASSIGNMENT", table: "strategy_person_assignment", id, after: row(db, "strategy_person_assignment", "assignment_id", id) } };
    }
    case "END_ASSIGNMENT": {
      const id = int(cmd.id, "수행자배정");
      const version = int(cmd.rowVersion, "행 버전");
      const before = row(db, "strategy_person_assignment", "assignment_id", id);
      if (!before) throw new Error("수행자배정을 찾을 수 없습니다.");
      if (before.status !== "ACTIVE") throw new Error("이미 종료된 배정입니다.");
      const validTo = date(cmd.validTo, "종료일");
      if (validTo < before.valid_from) throw new Error("종료일은 시작일 이후여야 합니다.");
      const r = db.prepare(`UPDATE strategy_person_assignment SET valid_to=?,status='ENDED',row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE assignment_id=? AND row_version=?`).run(validTo, userId, id, version);
      changed(r, "수행자배정");
      return { ok: true, message: "수행자배정을 종료했습니다.", id, audit: { action: "END_STRATEGY_ASSIGNMENT", table: "strategy_person_assignment", id, before, after: row(db, "strategy_person_assignment", "assignment_id", id) } };
    }
    case "UPDATE_POLICY": {
      const id = int(cmd.id, "보상정책");
      const version = int(cmd.rowVersion, "행 버전");
      assertPolicyDraft(db, id);
      const before = row(db, "reward_policy", "policy_id", id);
      const r = db.prepare(
        `UPDATE reward_policy SET quota_rounding=?,tie_policy=?,minimum_population=?,baseline_semantics=?,
                clawback_mode=?,decision_note=?,row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP
          WHERE policy_id=? AND row_version=?`,
      ).run(
        oneOf(cmd.quotaRounding, new Set(["FLOOR", "ROUND_HALF_UP", "CEIL"]), "10% 절사방식"),
        oneOf(cmd.tiePolicy, new Set(["BLOCK_AT_BOUNDARY", "PREDECLARED_SECONDARY_KEY", "MANUAL_APPROVAL"]), "동점규칙"),
        int(cmd.minimumPopulation, "최소 모수"),
        oneOf(cmd.baselineSemantics, new Set(["TOTAL_ENTITLEMENT", "ADDITIONAL_AMOUNT"]), "300% 의미"),
        oneOf(cmd.clawbackMode, new Set(["BLOCK", "OFFSET_WITH_APPROVAL", "NO_CLAWBACK"]), "환수처리"),
        optionalText(cmd.decisionNote, 2000), userId, id, version,
      );
      changed(r, "보상정책");
      return { ok: true, message: "보상정책 초안을 수정했습니다.", id, audit: { action: "UPDATE_REWARD_POLICY", table: "reward_policy", id, before, after: row(db, "reward_policy", "policy_id", id) } };
    }
    case "UPDATE_BANDS": {
      const policyId = int(cmd.policyId, "보상정책");
      assertPolicyDraft(db, policyId);
      if (!Array.isArray(cmd.bands) || cmd.bands.length !== 3) {
        throw new Error("보상구간 3개를 함께 저장해야 합니다.");
      }
      const before = db.prepare(
        `SELECT * FROM reward_policy_band WHERE policy_id=? ORDER BY sort_order`,
      ).all(policyId) as any[];
      if (before.length !== 3 || before.map((b) => b.band_code).join(",") !== "TOP,MIDDLE,BOTTOM") {
        throw new Error("보상구간은 TOP/MIDDLE/BOTTOM 3개여야 합니다.");
      }
      const inputById = new Map(cmd.bands.map((b) => [int(b.id, "보상구간"), b]));
      if (inputById.size !== 3 || before.some((b) => !inputById.has(b.band_id))) {
        throw new Error("현재 정책의 보상구간만 수정할 수 있습니다.");
      }
      const next = before.map((stored) => {
        const input = inputById.get(stored.band_id)!;
        if (int(input.rowVersion, "행 버전") !== stored.row_version) {
          throw new Error("보상구간이 다른 관리자에 의해 변경되었습니다. 새로고침 후 다시 시도하세요.");
        }
        const lo = finite(input.lowerPercentile, `${stored.band_code} 시작 백분위`, 0, 100);
        const hi = finite(input.upperPercentile, `${stored.band_code} 종료 백분위`, 0, 100);
        if (lo >= hi) throw new Error(`${stored.band_code} 구간 시작값은 종료값보다 작아야 합니다.`);
        const pct = finite(input.multiplierPct, `${stored.band_code} 지급률`, 0, 1000);
        return { ...stored, lo, hi, multiplierBps: Math.round(pct * 100), rowVersion: input.rowVersion };
      });
      if (next[0].lo !== 0 || next[2].hi !== 100 || next[0].hi !== next[1].lo || next[1].hi !== next[2].lo) {
        throw new Error("보상구간은 0~100%를 겹침과 공백 없이 연결해야 합니다.");
      }
      const update = db.prepare(
        `UPDATE reward_policy_band SET lower_percentile=?,upper_percentile=?,multiplier_bps=?,
                row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP
          WHERE band_id=? AND policy_id=? AND row_version=?`,
      );
      for (const band of next) {
        changed(update.run(band.lo, band.hi, band.multiplierBps, userId, band.band_id, policyId, band.rowVersion), "보상구간");
      }
      validateBands(db, policyId);
      const after = db.prepare(`SELECT * FROM reward_policy_band WHERE policy_id=? ORDER BY sort_order`).all(policyId);
      return { ok: true, message: "3개 보상구간을 하나의 정책으로 저장했습니다.", id: policyId, audit: { action: "UPDATE_REWARD_BANDS", table: "reward_policy_band", id: policyId, before, after } };
    }
    case "CLONE_POLICY": {
      const id = int(cmd.id, "보상정책");
      const versionLabel = requiredText(cmd.versionLabel, "새 버전", 80);
      const before = row(db, "reward_policy", "policy_id", id);
      if (!before) throw new Error("보상정책을 찾을 수 없습니다.");
      const r = db.prepare(
        `INSERT INTO reward_policy
          (policy_code,version_label,name,status,score_basis,population_unit,ranking_direction,quota_rounding,
           tie_policy,minimum_population,baseline_code,baseline_semantics,rate_table_id,budget_cap_krw,
           clawback_mode,effective_from,effective_to,decision_note,created_by,updated_by)
         SELECT policy_code,?,name,'DRAFT',score_basis,population_unit,ranking_direction,quota_rounding,
                tie_policy,minimum_population,baseline_code,baseline_semantics,rate_table_id,budget_cap_krw,
                clawback_mode,NULL,NULL,'복제 원본: '||version_label||char(10)||COALESCE(decision_note,''),?,?
           FROM reward_policy WHERE policy_id=?`,
      ).run(versionLabel, userId, userId, id);
      const newId = Number(r.lastInsertRowid);
      db.prepare(
        `INSERT INTO reward_policy_band
          (policy_id,band_code,label,lower_percentile,upper_percentile,multiplier_bps,sort_order,created_by,updated_by)
         SELECT ?,band_code,label,lower_percentile,upper_percentile,multiplier_bps,sort_order,?,?
           FROM reward_policy_band WHERE policy_id=? ORDER BY sort_order`,
      ).run(newId, userId, userId, id);
      return { ok: true, message: `${versionLabel} 보상정책 초안을 복제했습니다.`, id: newId, audit: { action: "CLONE_REWARD_POLICY", table: "reward_policy", id: newId, before, after: row(db, "reward_policy", "policy_id", newId) } };
    }
    case "UPDATE_RATE_TABLE": {
      const id = int(cmd.id, "기준금액표");
      const version = int(cmd.rowVersion, "행 버전");
      assertRateTableDraft(db, id);
      const before = row(db, "bnd_rate_table", "rate_table_id", id);
      const mapping = oneOf(cmd.baselineMapping, new Set(["PENDING_APPROVAL", "APPROVED_AS_BND", "REJECTED"]), "BND 매핑상태");
      const r = db.prepare(`UPDATE bnd_rate_table SET baseline_mapping=?,note=?,row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE rate_table_id=? AND row_version=?`).run(mapping, optionalText(cmd.note, 2000), userId, id, version);
      changed(r, "기준금액표");
      return { ok: true, message: "직무연구비표의 BND 매핑상태를 저장했습니다.", id, audit: { action: "UPDATE_BND_RATE_TABLE", table: "bnd_rate_table", id, before, after: row(db, "bnd_rate_table", "rate_table_id", id) } };
    }
    case "CREATE_BND_RATE": {
      const tableId = int(cmd.tableId, "기준금액표");
      assertRateTableDraft(db, tableId);
      const sourceRow = (db.prepare(`SELECT COALESCE(MAX(source_row_no),0)+1 n FROM bnd_rate_source_row WHERE rate_table_id=?`).get(tableId) as any).n;
      const r = db.prepare(
        `INSERT INTO bnd_rate_source_row
          (rate_table_id,source_row_no,occupation_label,grade_label,annual_amount_krw,match_code,created_by,updated_by)
         VALUES (?,?,?,?,?,NULL,?,?)`,
      ).run(tableId, sourceRow, requiredText(cmd.occupationLabel, "직종", 100), optionalText(cmd.gradeLabel, 100), int(cmd.annualAmountKrw, "연간금액", 0), userId, userId);
      const id = Number(r.lastInsertRowid);
      return { ok: true, message: "BND 기준금액 행을 추가했습니다.", id, audit: { action: "CREATE_BND_RATE", table: "bnd_rate_source_row", id, after: row(db, "bnd_rate_source_row", "rate_id", id) } };
    }
    case "UPDATE_BND_RATE": {
      const id = int(cmd.id, "기준금액");
      const version = int(cmd.rowVersion, "행 버전");
      const before = row(db, "bnd_rate_source_row", "rate_id", id);
      if (!before) throw new Error("기준금액을 찾을 수 없습니다.");
      assertRateTableDraft(db, before.rate_table_id);
      const r = db.prepare(
        `UPDATE bnd_rate_source_row SET occupation_label=?,grade_label=?,annual_amount_krw=?,
                row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP
          WHERE rate_id=? AND row_version=?`,
      ).run(requiredText(cmd.occupationLabel, "직종", 100), optionalText(cmd.gradeLabel, 100), int(cmd.annualAmountKrw, "연간금액", 0), userId, id, version);
      changed(r, "기준금액");
      return { ok: true, message: "BND 기준금액 행을 수정했습니다.", id, audit: { action: "UPDATE_BND_RATE", table: "bnd_rate_source_row", id, before, after: row(db, "bnd_rate_source_row", "rate_id", id) } };
    }
    case "SET_BND_RATE_ACTIVE": {
      const id = int(cmd.id, "기준금액");
      const version = int(cmd.rowVersion, "행 버전");
      const before = row(db, "bnd_rate_source_row", "rate_id", id);
      if (!before) throw new Error("기준금액을 찾을 수 없습니다.");
      assertRateTableDraft(db, before.rate_table_id);
      const r = db.prepare(`UPDATE bnd_rate_source_row SET is_active=?,row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE rate_id=? AND row_version=?`).run(cmd.active ? 1 : 0, userId, id, version);
      changed(r, "기준금액");
      return { ok: true, message: cmd.active ? "기준금액 행을 복원했습니다." : "기준금액 행을 비활성화했습니다.", id, audit: { action: cmd.active ? "RESTORE_BND_RATE" : "ARCHIVE_BND_RATE", table: "bnd_rate_source_row", id, before, after: row(db, "bnd_rate_source_row", "rate_id", id) } };
    }
    case "UPSERT_DEPT_COHORT": {
      const cycleId = int(cmd.cycleId, "부서평가 사이클");
      const cycle = db.prepare(`SELECT status FROM dept_eval_cycle WHERE dept_cycle_id=?`).get(cycleId) as { status: string } | undefined;
      if (!cycle || cycle.status !== "DRAFT") throw new Error("초안 부서평가 사이클의 대상 명부만 수정할 수 있습니다.");
      const orgId = int(cmd.orgId, "부서");
      if (!db.prepare(`SELECT 1 FROM dim_org WHERE org_id=? AND is_active=1 AND org_kind='ADMIN'`).get(orgId)) throw new Error("활성 행정부서를 선택하세요.");
      const eligibility = oneOf(cmd.eligibility, new Set(["INCLUDED", "EXCLUDED"]), "대상여부");
      const reason = optionalText(cmd.reason, 500);
      const before = db.prepare(`SELECT * FROM dept_eval_cohort_member WHERE dept_cycle_id=? AND org_id=?`).get(cycleId, orgId) as any;
      if (before) {
        const version = int(cmd.rowVersion, "행 버전");
        const r = db.prepare(
          `UPDATE dept_eval_cohort_member SET eligibility=?,reason=?,row_version=row_version+1,
                  updated_by=?,updated_at=CURRENT_TIMESTAMP
            WHERE cohort_member_id=? AND row_version=?`,
        ).run(eligibility, reason, userId, before.cohort_member_id, version);
        changed(r, "평가대상 부서");
      } else {
        if (cmd.rowVersion != null) throw new Error("새 평가대상 부서에는 행 버전을 지정할 수 없습니다.");
        db.prepare(
          `INSERT INTO dept_eval_cohort_member (dept_cycle_id,org_id,eligibility,reason,created_by,updated_by)
           VALUES (?,?,?,?,?,?)`,
        ).run(cycleId, orgId, eligibility, reason, userId, userId);
      }
      const after = db.prepare(`SELECT * FROM dept_eval_cohort_member WHERE dept_cycle_id=? AND org_id=?`).get(cycleId, orgId) as any;
      return { ok: true, message: "부서평가 대상 명부를 저장했습니다.", id: after.cohort_member_id, audit: { action: before ? "UPDATE_DEPT_EVAL_COHORT" : "CREATE_DEPT_EVAL_COHORT", table: "dept_eval_cohort_member", id: after.cohort_member_id, before, after } };
    }
    case "REMOVE_DEPT_COHORT": {
      const id = int(cmd.id, "평가대상 부서");
      const version = int(cmd.rowVersion, "행 버전");
      const before = row(db, "dept_eval_cohort_member", "cohort_member_id", id);
      if (!before) throw new Error("평가대상 부서를 찾을 수 없습니다.");
      const cycle = db.prepare(`SELECT status FROM dept_eval_cycle WHERE dept_cycle_id=?`).get(before.dept_cycle_id) as { status: string } | undefined;
      if (cycle?.status !== "DRAFT") throw new Error("초안 사이클의 대상 명부만 제거할 수 있습니다.");
      if (db.prepare(`SELECT 1 FROM dept_eval_result WHERE dept_cycle_id=? AND org_id=? LIMIT 1`).get(before.dept_cycle_id, before.org_id)) {
        throw new Error("이 부서의 평가점수를 먼저 제거하거나 제외 처리하세요.");
      }
      const r = db.prepare(`DELETE FROM dept_eval_cohort_member WHERE cohort_member_id=? AND row_version=?`).run(id, version);
      changed(r, "평가대상 부서");
      return { ok: true, message: "부서평가 대상 명부에서 제거했습니다.", id, audit: { action: "DELETE_DRAFT_DEPT_EVAL_COHORT", table: "dept_eval_cohort_member", id, before } };
    }
    case "UPSERT_DEPT_SCORE": {
      const cycleId = int(cmd.cycleId, "부서평가 사이클");
      const cycle = db.prepare(`SELECT status FROM dept_eval_cycle WHERE dept_cycle_id=?`).get(cycleId) as any;
      if (!cycle || cycle.status !== "DRAFT") throw new Error("초안 부서평가 사이클에만 점수를 입력할 수 있습니다.");
      const orgId = int(cmd.orgId, "부서");
      if (!db.prepare(`SELECT 1 FROM dim_org WHERE org_id=? AND is_active=1 AND org_kind='ADMIN'`).get(orgId)) throw new Error("활성 행정부서를 선택하세요.");
      if (!db.prepare(`SELECT 1 FROM dept_eval_cohort_member WHERE dept_cycle_id=? AND org_id=? AND eligibility='INCLUDED'`).get(cycleId, orgId)) {
        throw new Error("먼저 부서평가 대상 명부에 포함된 부서를 선택하세요.");
      }
      const score = finite(cmd.standardizedScore, "표준화점수", -1000000, 1000000);
      const rawScore = nullableFinite(cmd.rawScore, "원점수", -1000000, 1000000);
      const status = oneOf(cmd.status, new Set(["DRAFT", "CONFIRMED", "LOCKED", "EXCLUDED"]), "점수상태");
      const before = db.prepare(`SELECT * FROM dept_eval_result WHERE dept_cycle_id=? AND org_id=?`).get(cycleId, orgId) as any;
      if (before?.status === "LOCKED") throw new Error("잠긴 부서평가 결과는 수정할 수 없습니다.");
      if (before) {
        const version = int(cmd.rowVersion, "행 버전");
        const r = db.prepare(
          `UPDATE dept_eval_result SET raw_score=?,standardized_score=?,status=?,approved_by=?,
                  approved_at=CASE WHEN ? IN ('CONFIRMED','LOCKED') THEN CURRENT_TIMESTAMP ELSE NULL END,
                  row_version=row_version+1,updated_by=?,updated_at=CURRENT_TIMESTAMP
            WHERE dept_result_id=? AND row_version=?`,
        ).run(rawScore, score, status, status === "DRAFT" ? null : userId, status, userId, before.dept_result_id, version);
        changed(r, "부서평가 점수");
      } else {
        if (cmd.rowVersion != null) throw new Error("새 부서평가 점수에는 행 버전을 지정할 수 없습니다.");
        db.prepare(
          `INSERT INTO dept_eval_result
            (dept_cycle_id,org_id,raw_score,standardized_score,status,approved_by,approved_at,created_by,updated_by)
           VALUES (?,?,?,?,?,?,CASE WHEN ? IN ('CONFIRMED','LOCKED') THEN CURRENT_TIMESTAMP ELSE NULL END,?,?)`,
        ).run(cycleId, orgId, rawScore, score, status, status === "DRAFT" ? null : userId, status, userId, userId);
      }
      const after = db.prepare(`SELECT * FROM dept_eval_result WHERE dept_cycle_id=? AND org_id=?`).get(cycleId, orgId) as any;
      return { ok: true, message: "공식 부서평가 표준화점수를 저장했습니다.", id: after.dept_result_id, audit: { action: before ? "UPDATE_DEPT_EVAL_SCORE" : "CREATE_DEPT_EVAL_SCORE", table: "dept_eval_result", id: after.dept_result_id, before, after } };
    }
    case "REMOVE_DEPT_SCORE": {
      const id = int(cmd.id, "부서평가 결과");
      const version = int(cmd.rowVersion, "행 버전");
      const before = row(db, "dept_eval_result", "dept_result_id", id);
      if (!before) throw new Error("부서평가 결과를 찾을 수 없습니다.");
      if (before.status !== "DRAFT") throw new Error("초안 점수만 제거할 수 있습니다. 확정값은 제외 처리하거나 새 사이클을 만드세요.");
      const r = db.prepare(`DELETE FROM dept_eval_result WHERE dept_result_id=? AND row_version=?`).run(id, version);
      changed(r, "부서평가 결과");
      return { ok: true, message: "초안 부서평가 점수를 제거했습니다.", id, audit: { action: "DELETE_DRAFT_DEPT_EVAL_SCORE", table: "dept_eval_result", id, before } };
    }
    case "UPDATE_ORG_SOURCE_NODE": {
      const rawNodeId = int(cmd.id, "조직 원문행");
      const version = int(cmd.rowVersion, "행 버전");
      const before = db.prepare(
        `SELECT r.*, n.snapshot_id, n.name_raw, n.source_node_key
           FROM org_source_review r
           JOIN org_source_raw_node n ON n.raw_node_id=r.raw_node_id
          WHERE r.raw_node_id=?`,
      ).get(rawNodeId) as any;
      if (!before) throw new Error("조직 원문 검수행을 찾을 수 없습니다.");

      const reviewStatus = oneOf(cmd.reviewStatus, ORG_REVIEW_STATUSES, "검수 분류");
      const legalEmployerCode = oneOf(cmd.legalEmployerCode, LEGAL_EMPLOYER_CODES, "고용 법인");
      let staffingUnitStatus = oneOf(cmd.staffingUnitStatus, ORG_SCOPE_STATUSES, "직원 근무단위 여부");
      let individualEvalUnitStatus = oneOf(cmd.individualEvalUnitStatus, ORG_SCOPE_STATUSES, "개인평가 단위 여부");
      let deptPerformanceUnitStatus = oneOf(cmd.deptPerformanceUnitStatus, ORG_SCOPE_STATUSES, "부서성과평가 단위 여부");
      let rewardPopulationStatus = oneOf(cmd.rewardPopulationStatus, ORG_SCOPE_STATUSES, "보상 모집단 여부");
      const canonicalName = optionalText(cmd.canonicalName, 300);
      const reviewNote = optionalText(cmd.reviewNote, 2000);
      const aliasTargetNodeId = cmd.aliasTargetNodeId == null ? null : int(cmd.aliasTargetNodeId, "별칭 대상");

      if ((reviewStatus === "INCLUDE" || reviewStatus === "CONTAINER") && canonicalName == null) {
        throw new Error("포함·컨테이너 분류에는 정규 조직명을 입력하세요.");
      }
      if (reviewStatus === "ALIAS") {
        if (aliasTargetNodeId == null) throw new Error("별칭 분류에는 연결할 조직을 선택하세요.");
        if (aliasTargetNodeId === rawNodeId) throw new Error("자기 자신을 별칭 대상으로 선택할 수 없습니다.");
        const target = db.prepare(
          `SELECT 1 FROM org_source_raw_node WHERE raw_node_id=? AND snapshot_id=?`,
        ).get(aliasTargetNodeId, before.snapshot_id);
        if (!target) throw new Error("같은 원문 스냅샷에 존재하는 별칭 대상을 선택하세요.");
      } else if (aliasTargetNodeId != null) {
        throw new Error("별칭이 아닌 분류에는 별칭 대상을 지정할 수 없습니다.");
      }

      // 별칭/제외는 독립 조직단위가 아니므로 네 범위를 원자적으로 NO로 닫는다.
      // UI가 같은 값을 보내지만 서버도 강제하여 변조된 요청과 DB CHECK를 함께 방어한다.
      if (reviewStatus === "ALIAS" || reviewStatus === "EXCLUDE") {
        staffingUnitStatus = "NO";
        individualEvalUnitStatus = "NO";
        deptPerformanceUnitStatus = "NO";
        rewardPopulationStatus = "NO";
      }

      // 범위 표시는 각각 독립된 정책 질문이지만 명백한 논리 모순은 저장하지 않는다.
      if (individualEvalUnitStatus === "YES" && staffingUnitStatus !== "YES") {
        throw new Error("개인평가 단위는 먼저 직원 근무단위로 확인되어야 합니다.");
      }
      if (rewardPopulationStatus === "YES" && deptPerformanceUnitStatus !== "YES") {
        throw new Error("보상 모집단은 먼저 부서성과평가 단위로 확인되어야 합니다.");
      }
      const updated = db.prepare(
        `UPDATE org_source_review
            SET review_status=?, canonical_name=?, alias_target_raw_node_id=?,
                legal_employer_code=?, staffing_unit_status=?, individual_eval_unit_status=?,
                dept_performance_unit_status=?, reward_population_status=?, review_note=?,
                reviewed_by=?, reviewed_at=CURRENT_TIMESTAMP,
                row_version=row_version+1, updated_by=?, updated_at=CURRENT_TIMESTAMP
          WHERE raw_node_id=? AND row_version=?`,
      ).run(
        reviewStatus, canonicalName, aliasTargetNodeId, legalEmployerCode,
        staffingUnitStatus, individualEvalUnitStatus, deptPerformanceUnitStatus,
        rewardPopulationStatus, reviewNote, userId, userId, rawNodeId, version,
      );
      changed(updated, "조직 원문 검수행");
      const after = db.prepare(`SELECT * FROM org_source_review WHERE raw_node_id=?`).get(rawNodeId);
      return {
        ok: true,
        message: `${before.name_raw} 조직 원문 분류를 저장했습니다. 정본 공표 전까지는 공식 평가부서로 확정되지 않습니다.`,
        id: before.review_id,
        audit: {
          action: "UPDATE_ORG_SOURCE_REVIEW",
          table: "org_source_review",
          id: before.review_id,
          before,
          after,
        },
      };
    }
    case "UPDATE_DEMO_ORG_PLAN": {
      const id = int(cmd.id, "DEMO 조직계획");
      const version = int(cmd.rowVersion, "DEMO 조직계획 행 버전");
      const scenarioVersion = int(cmd.scenarioRowVersion, "DEMO 시나리오 행 버전");
      const expectedChecksum = optionalText(cmd.scenarioInputChecksum, 256);
      const before = db.prepare(
        `SELECT p.*, s.scenario_code, s.status AS scenario_status,
                s.row_version AS scenario_row_version, s.input_checksum,
                s.preview_checksum, s.previewed_at, s.max_preview_people,
                n.name_raw, n.source_node_key, r.review_status AS current_review_status,
                r.row_version AS current_review_row_version
           FROM demo_org_plan p
           JOIN demo_scenario s ON s.scenario_id=p.scenario_id
           LEFT JOIN org_source_raw_node n ON n.raw_node_id=p.raw_node_id
           LEFT JOIN org_source_review r ON r.raw_node_id=p.raw_node_id
          WHERE p.scenario_org_id=?`,
      ).get(id) as any;
      if (!before) throw new Error("DEMO 조직계획을 찾을 수 없습니다.");
      if (before.scenario_code !== "DEMO_ORG_2026_H2_V1") {
        throw new Error("이 화면에서는 기본 DEMO_ORG_2026_H2_V1 시나리오만 편집할 수 있습니다.");
      }
      if (before.scenario_status !== "DRAFT") {
        throw new Error("초안 DEMO 시나리오만 수정할 수 있습니다. 잠금된 시나리오를 활성화하지 마세요.");
      }
      if (before.scenario_row_version !== scenarioVersion
        || (before.input_checksum ?? null) !== expectedChecksum) {
        throw new Error("DEMO 시나리오가 다른 관리자에 의해 변경되었습니다. 새로고침 후 다시 저장하세요.");
      }

      const inclusionStatus = oneOf(cmd.inclusionStatus, DEMO_INCLUSION_STATUSES, "DEMO 포함여부");
      let sizeBandCode = cmd.sizeBandCode == null ? null : oneOf(cmd.sizeBandCode, DEMO_SIZE_BAND_CODES, "DEMO 규모밴드");
      let headcountAdjustment = finite(cmd.headcountAdjustment, "DEMO 인원 가감", -20, 20);
      if (!Number.isInteger(headcountAdjustment)) throw new Error("DEMO 인원 가감은 정수여야 합니다.");
      let evaluationGroup = oneOf(cmd.evaluationGroup, DEMO_EVALUATION_GROUPS, "DEMO 평가그룹");
      let assumptionBasis: string;
      let finalHeadcount = 0;

      if (inclusionStatus === "INCLUDED") {
        if (before.source_kind !== "OFFICIAL_RAW" || before.raw_node_id == null) {
          throw new Error("공식 원문을 참조하는 DEMO 조직계획만 포함할 수 있습니다.");
        }
        if (before.current_review_status === "ALIAS" || before.current_review_status === "EXCLUDE") {
          throw new Error("공식 원장에서 별칭·제외로 분류된 원문은 DEMO 평가부서에 포함할 수 없습니다.");
        }
        if (sizeBandCode == null) throw new Error("DEMO 포함 조직의 규모밴드를 선택하세요.");
        if (evaluationGroup === "DEMO_NOT_EVALUATED") {
          throw new Error("DEMO 포함 조직의 평가그룹을 선택하세요.");
        }
        assumptionBasis = requiredText(cmd.assumptionNote, "DEMO 포함·인원 가정근거", 2000);
        const band = db.prepare(
          `SELECT min_headcount AS minHeadcount, default_headcount AS baseHeadcount,
                  max_headcount AS maxHeadcount
             FROM demo_org_size_band WHERE scenario_id=? AND band_code=?`,
        ).get(before.scenario_id, sizeBandCode) as any;
        if (!band) throw new Error("해당 DEMO 시나리오에 존재하는 규모밴드를 선택하세요.");
        finalHeadcount = band.baseHeadcount + headcountAdjustment;
        if (finalHeadcount < band.minHeadcount || finalHeadcount > band.maxHeadcount) {
          throw new Error(`DEMO 최종인원은 ${band.minHeadcount}~${band.maxHeadcount}명 범위여야 합니다.`);
        }
      } else {
        sizeBandCode = null;
        headcountAdjustment = 0;
        evaluationGroup = "DEMO_NOT_EVALUATED";
        assumptionBasis = optionalText(cmd.assumptionNote, 2000) ?? before.assumption_basis;
      }

      const otherPlannedHeadcount = Number((db.prepare(
        `SELECT COALESCE(SUM(b.default_headcount+p.headcount_adjustment),0) AS n
           FROM demo_org_plan p
           JOIN demo_org_size_band b
             ON b.scenario_id=p.scenario_id AND b.band_code=p.band_code
          WHERE p.scenario_id=? AND p.plan_status='INCLUDED' AND p.scenario_org_id<>?`,
      ).get(before.scenario_id, id) as any)?.n ?? 0);
      if (otherPlannedHeadcount + finalHeadcount > before.max_preview_people) {
        throw new Error(`DEMO 계획인원은 시나리오 미리보기 한도 ${before.max_preview_people}명을 넘을 수 없습니다.`);
      }

      const scenarioUpdated = db.prepare(
        `UPDATE demo_scenario
            SET input_checksum=NULL, preview_checksum=NULL, previewed_at=NULL,
                row_version=row_version+1,
                updated_by=?, updated_at=CURRENT_TIMESTAMP
          WHERE scenario_id=? AND status='DRAFT' AND row_version=?
            AND input_checksum IS ?`,
      ).run(userId, before.scenario_id, scenarioVersion, expectedChecksum);
      changed(scenarioUpdated, "DEMO 시나리오");
      const planUpdated = db.prepare(
        `UPDATE demo_org_plan
            SET plan_status=?, band_code=?, headcount_adjustment=?,
                evaluation_group_code=?, assumption_basis=?,
                source_review_status=?, source_review_row_version=?,
                row_version=row_version+1, updated_by=?, updated_at=CURRENT_TIMESTAMP
          WHERE scenario_org_id=? AND row_version=?
            AND EXISTS (
              SELECT 1 FROM demo_scenario s
               WHERE s.scenario_id=demo_org_plan.scenario_id AND s.status='DRAFT'
            )`,
      ).run(
        inclusionStatus, sizeBandCode, headcountAdjustment, evaluationGroup,
        assumptionBasis, before.current_review_status, before.current_review_row_version,
        userId, id, version,
      );
      changed(planUpdated, "DEMO 조직계획");
      const after = db.prepare(
        `SELECT p.*,s.status AS scenario_status,s.input_checksum,
                s.preview_checksum,s.previewed_at,s.row_version AS scenario_row_version
           FROM demo_org_plan p JOIN demo_scenario s ON s.scenario_id=p.scenario_id
          WHERE p.scenario_org_id=?`,
      ).get(id);
      return {
        ok: true,
        message: `${before.name_raw ?? before.display_name} DEMO 가정을 저장했습니다. 공식 조직·실제 직원에는 투영되지 않았습니다.`,
        id,
        audit: {
          action: "UPDATE_DEMO_ORG_PLAN",
          table: "demo_org_plan",
          id,
          before,
          after,
        },
      };
    }
  }
}

export async function mutatePerformanceAdmin(cmd: PerformanceAdminCommand): Promise<AdminCommandResult> {
  try {
    const actor = await requirePerformanceAdmin();
    const result = withWrite(
      actor,
      (db) => execute(db, cmd, actor.userId ?? null),
      (r) => ({
        action: r.audit.action,
        targetTable: r.audit.table,
        targetId: r.audit.id,
        detail: { command: cmd.type, before: r.audit.before, after: r.audit.after },
      }),
    );
    revalidatePath("/admin/performance");
    revalidatePath("/units");
    return { ok: result.ok, message: result.message, id: result.id };
  } catch (error) {
    const message = error instanceof Error ? error.message : "관리자 설정을 저장하지 못했습니다.";
    return { ok: false, message };
  }
}
