import type BetterSqlite3 from "better-sqlite3";
import type { RoleCode } from "./rbac";
const SYSTEM_LOGIN: Partial<Record<RoleCode, string>> = { HR_TEAM: "hr_team", PRESIDENT: "president" };
export function resolveActorUserId(
  db: BetterSqlite3.Database,
  actor: { role: string; viewer: number | null; userId?: number | null },
): number | null {
  if (actor.userId != null) return actor.userId;
  if (actor.viewer != null) {
    const r = db.prepare(`SELECT user_id FROM app_user WHERE person_id=? AND is_active=1`).get(actor.viewer) as any;
    if (r) return r.user_id as number;
  }
  const login = SYSTEM_LOGIN[actor.role as RoleCode];
  if (login) { const r = db.prepare(`SELECT user_id FROM app_user WHERE login_id=?`).get(login) as any; if (r) return r.user_id; }
  return null;
}
