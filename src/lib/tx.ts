import type BetterSqlite3 from "better-sqlite3";
import { getDb } from "./db";
import { resolveActorUserId } from "./actor";

export interface WriteActor {
  role: string;
  viewer: number | null;
  /** 감사 귀속 app_user.user_id. 지정 시 우선, 없으면 resolveActorUserId 로 유도(null 허용). */
  userId?: number | null;
  /** 대리 실행 중이면 실행 주체 정보(감사 detail 병합용). */
  impersonating?: { byUserId: number; baseRole: string } | null;
}

export interface AuditEntry {
  action: string;
  targetTable?: string;
  targetId?: string | number;
  detail?: unknown;
}

/** 유일한 쓰기 진입점. BEGIN IMMEDIATE 트랜잭션 + (옵션) 감사 동봉. */
export function withWrite<T>(
  actor: WriteActor,
  fn: (db: BetterSqlite3.Database) => T,
  audit?: AuditEntry | ((result: T, db: BetterSqlite3.Database) => AuditEntry),
): T {
  const db = getDb();
  const txn = db.transaction((): T => {
    const r = fn(db);
    const a = typeof audit === "function" ? audit(r, db) : audit;
    if (a) insertAudit(db, actor, a);
    return r;
  });
  return txn.immediate(); // BEGIN IMMEDIATE — 쓰기 락 선점(R3)
}

function insertAudit(db: BetterSqlite3.Database, actor: WriteActor, a: AuditEntry): void {
  // audit_log(001_init.sql): audit_id(PK 자동), user_id, action, target_table,
  // target_id(TEXT), detail(TEXT/JSON), ip, created_at(기본값).
  // user_id: actor.userId 우선, 없으면 세션→app_user 매핑(유도 실패 시 null 허용·차단 없음). ip: 미수집이므로 null.
  const uid = actor.userId ?? resolveActorUserId(db, actor);
  const detail = JSON.stringify({
    role: actor.role,
    viewer: actor.viewer,
    ...(actor.impersonating
      ? { impersonatedBy: actor.impersonating.byUserId, baseRole: actor.impersonating.baseRole }
      : {}),
    ...(a.detail as object),
  });
  db.prepare(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, detail, ip)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    uid,
    a.action,
    a.targetTable ?? null,
    a.targetId != null ? String(a.targetId) : null, // target_id 는 TEXT
    detail,
    null,
  );
}
