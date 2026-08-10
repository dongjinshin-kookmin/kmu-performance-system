/**
 * RBAC DB 구동 계층 — role 테이블(scope·permissions) 을 캐논(roleModel.ROLE_PERMISSIONS)과 대조해
 * 부팅검증하고, 권한 기반 판정 can() 을 제공한다.
 *
 * ⚠️ 여기에 `import "server-only"` 를 두지 않는다: queries.ts 가 이 모듈을 import 하고,
 *    queries.ts 는 scripts/validate.ts(tsx) 가 직접 import 하므로 server-only 마커가 있으면
 *    검증 러너가 import 단계에서 throw 한다. better-sqlite3(getDb) 의존이 이미 클라 번들을 차단하므로
 *    실질 server-only 성질은 보존된다(클라 컴포넌트는 rbac.ts[db-free] 를 쓴다).
 */
import type BetterSqlite3 from "better-sqlite3";
import { getDb } from "@/lib/db";
import { ROLES, PREDISCLOSURE_ROLES, type RoleCode, type Scope, type Session } from "@/lib/rbac";
import { ROLE_PERMISSIONS, CAPABILITY_ONLY, type PermCode } from "@/generator/roleModel";
import { isAssignedEvaluator } from "@/lib/assignment";

export interface LoadedRole {
  code: RoleCode;
  scope: Scope;
  perms: Set<PermCode>;
}

// ─────────────────────────── 캐시 ───────────────────────────
let _roleCache: Map<RoleCode, LoadedRole> | null = null;
const _subtreeCache = new Map<number, Set<number>>();

/** role 테이블을 읽어 LoadedRole 맵을 만들고, scope/perms 를 캐논과 대조(불일치 throw = 부팅검증) 후 캐시.
 *  부수효과: PREDISCLOSURE_ROLES(rbac.ts) 를 DB 의 SEE_PREDISCLOSURE_GRADE 보유 역할로 갱신. */
export function loadRoles(db: BetterSqlite3.Database): Map<RoleCode, LoadedRole> {
  const rows = db.prepare(`SELECT role_code AS code, scope, permissions FROM role`).all() as {
    code: string; scope: string | null; permissions: string | null;
  }[];

  const map = new Map<RoleCode, LoadedRole>();
  const predisclosure = new Set<RoleCode>();

  for (const r of rows) {
    if (!(r.code in ROLE_PERMISSIONS)) continue; // 캐논 밖 역할은 무시(방어)
    const code = r.code as RoleCode;
    let parsed: string[] = [];
    try { parsed = JSON.parse(r.permissions || "[]"); } catch { parsed = []; }
    const perms = new Set(parsed as PermCode[]);

    // 부팅검증: scope(vs rbac.ROLES) · perms(vs roleModel.ROLE_PERMISSIONS) 등치.
    const canonScope = ROLES[code].scope;
    if (r.scope !== canonScope) {
      throw new Error(`[roles] role '${code}' scope 불일치: DB=${r.scope} canon=${canonScope}`);
    }
    const canonPerms = new Set(ROLE_PERMISSIONS[code]);
    if (perms.size !== canonPerms.size || [...canonPerms].some((p) => !perms.has(p))) {
      throw new Error(`[roles] role '${code}' permissions 불일치: DB=[${[...perms].join(",")}] canon=[${[...canonPerms].join(",")}]`);
    }

    map.set(code, { code, scope: canonScope, perms });
    if (perms.has("SEE_PREDISCLOSURE_GRADE")) predisclosure.add(code);
  }

  // 캐논에 있는 역할이 DB 에 하나라도 없으면 부팅검증 실패.
  for (const code of Object.keys(ROLE_PERMISSIONS) as RoleCode[]) {
    if (!map.has(code)) throw new Error(`[roles] role '${code}' 이 role 테이블에 없습니다(마이그레이션/시드 미적용).`);
  }

  // PREDISCLOSURE_ROLES 를 DB 값으로 덮음(정적 기본값과 값이 동일해야 검사 v 비회귀).
  PREDISCLOSURE_ROLES.clear();
  for (const c of predisclosure) PREDISCLOSURE_ROLES.add(c);

  _roleCache = map;
  return map;
}

function roles(): Map<RoleCode, LoadedRole> {
  if (!_roleCache) _roleCache = loadRoles(getDb());
  return _roleCache;
}

/** warm 캐시 조회. 최초 호출 시 loadRoles(부팅검증) 를 지연 트리거. */
export function permsOf(role: RoleCode): Set<PermCode> {
  return roles().get(role)?.perms ?? new Set<PermCode>();
}

/** rootOrgId 를 뿌리로 한 조직 서브트리 org_id 집합(자기 포함). WITH RECURSIVE 파생·캐시. */
export function orgSubtreeIds(db: BetterSqlite3.Database, rootOrgId: number): Set<number> {
  const cached = _subtreeCache.get(rootOrgId);
  if (cached) return cached;
  const rows = db.prepare(
    `WITH RECURSIVE sub(org_id) AS (
       SELECT org_id FROM dim_org WHERE org_id=?
       UNION ALL
       SELECT o.org_id FROM dim_org o JOIN sub ON o.parent_id=sub.org_id
     ) SELECT org_id FROM sub`,
  ).all(rootOrgId) as { org_id: number }[];
  const set = new Set<number>(rows.map((r) => r.org_id));
  _subtreeCache.set(rootOrgId, set);
  return set;
}

/** DEPT 스코프 역할의 판정 뿌리 = user_role.scope_org_id ?? viewer 인물의 소속 org. */
function deptRootOrg(db: BetterSqlite3.Database, s: Session): number | null {
  if (s.userId != null) {
    const r = db.prepare(
      `SELECT ur.scope_org_id AS soid FROM user_role ur JOIN role r ON r.role_id=ur.role_id
        WHERE ur.user_id=? AND r.role_code=? AND ur.scope_org_id IS NOT NULL LIMIT 1`,
    ).get(s.userId, s.role) as { soid: number | null } | undefined;
    if (r?.soid != null) return r.soid;
  }
  if (s.viewer != null) {
    const p = db.prepare(`SELECT org_id FROM dim_person WHERE person_id=?`).get(s.viewer) as { org_id: number } | undefined;
    if (p?.org_id != null) return p.org_id;
  }
  return null;
}

/**
 * 권한 판정. perm 미보유면 false.
 * - 능력형(CAPABILITY_ONLY): has() 로 종결(대상 스코핑 없음).
 * - 행수준(SEE_RAW/EVAL_STAFF): 역할 scope 로 대상 판정
 *     ORG_ALL → true / SELF → target.subjectPersonId===viewer /
 *     DEPT → 서브트리(root=user_role.scope_org_id ?? viewer org) 에 target.orgId 포함 /
 *     ASSIGNED → B2 배정계층: isAssignedEvaluator(배정된 위원/평가자만 담당 대상 열람).
 */
export function can(s: Session, perm: PermCode, target?: { orgId?: number; subjectPersonId?: number; cycleId?: number }): boolean {
  if (!permsOf(s.role).has(perm)) return false;
  if (CAPABILITY_ONLY.has(perm)) return true;
  const scope = ROLES[s.role].scope;
  switch (scope) {
    case "ORG_ALL":
      return true;
    case "SELF":
      return target?.subjectPersonId != null && target.subjectPersonId === s.viewer;
    case "DEPT": {
      if (target?.orgId == null) return false;
      const db = getDb();
      const root = deptRootOrg(db, s);
      return root != null && orgSubtreeIds(db, root).has(target.orgId);
    }
    case "ASSIGNED": {
      // 배정된 평가자(EVAL_COMMITTEE 등)만 담당 대상 카드 열람. userId/subject 없으면 불가.
      if (s.userId == null || target?.subjectPersonId == null) return false;
      return isAssignedEvaluator(getDb(), target.subjectPersonId, null, s.userId, target.cycleId ?? null);
    }
    default:
      return false;
  }
}
