/**
 * 파라미터 버전 해석 유틸(D22 거버넌스). 시뮬레이션·저널 영향분석에서만 사용하며,
 * 기존 PV=2 하드코딩(seedData.PARAM_VERSION_ID·queries.PV)을 전면 치환하지 않는다.
 * 읽기 전용: DB 에 쓰지 않는다(정적검사 t·x 무관).
 */
import type BetterSqlite3 from "better-sqlite3";

/** status='ACTIVE' 인 최신 param_version. 없으면 is_default=1, 그것도 없으면 최대 id. */
export function activePV(db: BetterSqlite3.Database): number {
  const active = db.prepare(
    `SELECT param_version_id v FROM param_version WHERE status='ACTIVE' ORDER BY param_version_id DESC LIMIT 1`
  ).get() as { v: number } | undefined;
  if (active) return active.v;
  const dflt = db.prepare(
    `SELECT param_version_id v FROM param_version WHERE is_default=1 ORDER BY param_version_id DESC LIMIT 1`
  ).get() as { v: number } | undefined;
  if (dflt) return dflt.v;
  const any = db.prepare(`SELECT MAX(param_version_id) v FROM param_version`).get() as { v: number | null };
  return any.v ?? 0;
}

/** 사이클의 param_version_id(dim_cycle) 우선, 없으면 ACTIVE PV. */
export function resolveParamVersion(db: BetterSqlite3.Database, cycleId?: number): number {
  if (cycleId != null) {
    const row = db.prepare(`SELECT param_version_id v FROM dim_cycle WHERE cycle_id=?`).get(cycleId) as
      | { v: number | null } | undefined;
    if (row && row.v != null) return row.v;
  }
  return activePV(db);
}
