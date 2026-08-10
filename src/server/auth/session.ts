import "server-only";
import type BetterSqlite3 from "better-sqlite3";
import { getDb } from "@/lib/db";
import { DEFAULT_SESSION, ROLES, type RoleCode, type Session } from "@/lib/rbac";
import { can } from "@/server/auth/roles";
import { resolveActorUserId } from "@/lib/actor";
import { withWrite } from "@/lib/tx";
import { COOKIE_NAME, COOKIE_OPTS, newSessionId, signToken, verifyToken } from "./cookie";
import { isLegacyRoleCookieEnabled } from "./dev-access";

// 현행 rbac.ts 레거시 자칭 역할쿠키 이름(데모 UX 공존용).
const LEGACY_COOKIE = "rbac";
// actor.ts:SYSTEM_LOGIN 의 역방향(로그인ID→역할). user_role 미부여 시스템계정 대비.
const SYSTEM_LOGIN_ROLE: Record<string, RoleCode> = { hr_team: "HR_TEAM", president: "PRESIDENT" };
// role.scope 넓은 쪽 우선순위(대표역할 선정).
const SCOPE_RANK: Record<string, number> = { ORG_ALL: 3, ASSIGNED: 2, DEPT: 1, SELF: 0 };

// ─────────────────────────── 내부 헬퍼(동기 DB 조회) ───────────────────────────

/** userId 의 대표역할 = user_role∩role 중 scope 가장 넓은 역할. 없으면 시스템 login_id 매핑, 최후엔 프로필 추론. */
export function primaryRoleOf(db: BetterSqlite3.Database, userId: number): RoleCode {
  const rows = db
    .prepare(
      `SELECT r.role_code AS code, r.scope AS scope
         FROM user_role ur JOIN role r ON r.role_id = ur.role_id
        WHERE ur.user_id = ?
        ORDER BY r.role_code`,
    )
    .all(userId) as { code: string; scope: string }[];
  let best: RoleCode | null = null;
  let bestRank = -1;
  for (const r of rows) {
    if (!(r.code in ROLES)) continue;
    const rank = SCOPE_RANK[r.scope] ?? -1;
    if (rank > bestRank) { bestRank = rank; best = r.code as RoleCode; }
  }
  if (best) return best;
  const u = db.prepare(`SELECT login_id FROM app_user WHERE user_id = ?`).get(userId) as { login_id?: string } | undefined;
  if (u?.login_id && SYSTEM_LOGIN_ROLE[u.login_id]) return SYSTEM_LOGIN_ROLE[u.login_id];
  return inferRoleFromProfile(db, personIdOf(db, userId));
}

/** app_user.person_id (시스템계정은 null). */
export function personIdOf(db: BetterSqlite3.Database, userId: number): number | null {
  const r = db.prepare(`SELECT person_id FROM app_user WHERE user_id = ?`).get(userId) as { person_id: number | null } | undefined;
  return r?.person_id ?? null;
}

/** app_user 없는 인물의 역할 추론(직원 프로필→STAFF, 교원 프로필→FACULTY, 그 외 최소권한 STAFF). */
function inferRoleFromProfile(db: BetterSqlite3.Database, personId: number | null): RoleCode {
  if (personId != null) {
    if (db.prepare(`SELECT 1 FROM staff_profile WHERE person_id = ?`).get(personId)) return "STAFF";
    if (db.prepare(`SELECT 1 FROM prof_profile WHERE person_id = ?`).get(personId)) return "FACULTY";
  }
  return "STAFF";
}

/** 대리 대상 인물의 대표역할 = 활성 app_user 의 primaryRoleOf, 계정 없으면 프로필 추론. */
export function roleOfPerson(db: BetterSqlite3.Database, personId: number): RoleCode {
  const u = db
    .prepare(`SELECT user_id FROM app_user WHERE person_id = ? AND is_active = 1 ORDER BY user_id LIMIT 1`)
    .get(personId) as { user_id: number } | undefined;
  return u ? primaryRoleOf(db, u.user_id) : inferRoleFromProfile(db, personId);
}

/** SELF scope 역할이면 본인 person_id, 아니면 null (rbac ROLES scope 판정 재사용). */
export function selfViewerFor(db: BetterSqlite3.Database, role: RoleCode, userId: number): number | null {
  return ROLES[role].scope === "SELF" ? personIdOf(db, userId) : null;
}

async function cookieStore() {
  const { cookies } = await import("next/headers");
  return cookies();
}

// ─────────────────────────── 세션 해석(읽기 전용) ───────────────────────────

/** 쿠키→Session. 렌더 경로에서 호출되므로 app_session 쓰기 금지(시간비교는 SQL datetime('now')). */
export async function resolveServerSession(): Promise<Session> {
  const store = await cookieStore();
  const db = getDb();

  const sid = verifyToken(store.get(COOKIE_NAME)?.value);
  if (sid) {
    const row = db
      .prepare(
        `SELECT user_id, impersonated_person_id, active_role,
                (revoked_at IS NULL AND datetime('now') < expires_at) AS live
           FROM app_session WHERE session_id = ?`,
      )
      .get(sid) as
      | { user_id: number; impersonated_person_id: number | null; active_role: string | null; live: number }
      | undefined;
    if (row && row.live) {
      const base = primaryRoleOf(db, row.user_id);
      if (row.impersonated_person_id != null) {
        const role: RoleCode =
          row.active_role && row.active_role in ROLES
            ? (row.active_role as RoleCode)
            : roleOfPerson(db, row.impersonated_person_id);
        return {
          role,
          viewer: row.impersonated_person_id,
          userId: row.user_id,
          impersonating: { byUserId: row.user_id, baseRole: base },
        };
      }
      return { role: base, viewer: selfViewerFor(db, base, row.user_id), userId: row.user_id, impersonating: null };
    }
  }

  // 레거시 자칭 역할쿠키는 로컬 개발 기본 허용, 운영 명시적 opt-in으로만 허용한다.
  if (isLegacyRoleCookieEnabled()) {
    const lc = store.get(LEGACY_COOKIE)?.value;
    if (lc) {
      try {
        const s = JSON.parse(lc) as { role?: string; viewer?: number | null };
        if (s.role && s.role in ROLES) {
          const role = s.role as RoleCode;
          const viewer = s.viewer ?? null;
          return { role, viewer, userId: resolveActorUserId(db, { role, viewer }), impersonating: null };
        }
      } catch {
        /* malformed legacy cookie → 익명 폴백 */
      }
    }
  }

  // 익명·무효 세션 → 최소권한 PUBLIC_DEMO(개인 raw·쓰기 불가).
  return { ...DEFAULT_SESSION, userId: resolveActorUserId(db, DEFAULT_SESSION), impersonating: null };
}

// ─────────────────────────── 로그인/로그아웃/대리 (쓰기·감사) ───────────────────────────

/** 로그인: app_session INSERT + 세션쿠키 set (감사=LOGIN). server action/route 에서만 호출. */
export async function createSession(userId: number): Promise<void> {
  const db = getDb();
  const account = db.prepare(`SELECT is_active AS isActive FROM app_user WHERE user_id = ?`).get(userId) as
    | { isActive: number }
    | undefined;
  if (account?.isActive !== 1) throw new Error("활성 로그인 계정을 찾을 수 없습니다.");

  const sid = newSessionId();
  withWrite(
    { role: primaryRoleOf(db, userId), viewer: null, userId },
    (db) => {
      db.prepare(
        `INSERT INTO app_session (session_id, user_id, created_at, last_seen_at, expires_at)
         VALUES (?, ?, datetime('now'), datetime('now'), datetime('now', '+7 days'))`,
      ).run(sid, userId);
    },
    { action: "LOGIN", targetTable: "app_session", targetId: sid },
  );
  const store = await cookieStore();
  store.set(COOKIE_NAME, signToken(sid), COOKIE_OPTS());
}

/** 로그아웃: revoked_at 세팅 + 세션쿠키 삭제 (감사=LOGOUT). */
export async function destroySession(): Promise<void> {
  const store = await cookieStore();
  const sid = verifyToken(store.get(COOKIE_NAME)?.value);
  if (sid) {
    const row = getDb().prepare(`SELECT user_id FROM app_session WHERE session_id = ?`).get(sid) as { user_id: number } | undefined;
    const userId = row?.user_id ?? null;
    withWrite(
      { role: userId != null ? primaryRoleOf(getDb(), userId) : DEFAULT_SESSION.role, viewer: null, userId },
      (db) => {
        db.prepare(`UPDATE app_session SET revoked_at = datetime('now') WHERE session_id = ? AND revoked_at IS NULL`).run(sid);
      },
      { action: "LOGOUT", targetTable: "app_session", targetId: sid },
    );
  }
  store.delete(COOKIE_NAME);
}

/**
 * 대리 시작(personId≠null)·종료(personId=null). 대리 권한자(IMPERSONATORS)만.
 * 감사=IMPERSONATE / STOP_IMPERSONATION. role 은 대상의 실제역할 또는 명시값.
 */
export async function setImpersonation(personId: number | null, role: RoleCode | null): Promise<void> {
  const store = await cookieStore();
  const sid = verifyToken(store.get(COOKIE_NAME)?.value);
  if (!sid) throw new Error("세션이 없어 대리 지정을 할 수 없습니다.");

  const db = getDb();
  const sess = db
    .prepare(`SELECT user_id, (revoked_at IS NULL AND datetime('now') < expires_at) AS live FROM app_session WHERE session_id = ?`)
    .get(sid) as { user_id: number; live: number } | undefined;
  if (!sess || !sess.live) throw new Error("유효한 세션이 아닙니다.");

  const userId = sess.user_id;
  const base = primaryRoleOf(db, userId);
  // 대리 권한 = IMPERSONATE 능력형 권한(RBAC DB 구동). 과거 IMPERSONATORS 상수 판정을 can() 으로 대체.
  if (!can({ role: base, viewer: null, userId }, "IMPERSONATE")) throw new Error("대리 권한이 없습니다.");

  if (personId == null) {
    withWrite(
      { role: base, viewer: null, userId },
      (d) => { d.prepare(`UPDATE app_session SET impersonated_person_id = NULL, active_role = NULL WHERE session_id = ?`).run(sid); },
      { action: "STOP_IMPERSONATION", targetTable: "app_session", targetId: sid },
    );
    return;
  }

  const target = db.prepare(`SELECT person_id FROM dim_person WHERE person_id = ?`).get(personId) as { person_id: number } | undefined;
  if (!target) throw new Error("대리 대상 인물을 찾을 수 없습니다.");
  const effectiveRole: RoleCode = role && role in ROLES ? role : roleOfPerson(db, personId);

  withWrite(
    { role: base, viewer: personId, userId, impersonating: { byUserId: userId, baseRole: base } },
    (d) => { d.prepare(`UPDATE app_session SET impersonated_person_id = ?, active_role = ? WHERE session_id = ?`).run(personId, effectiveRole, sid); },
    { action: "IMPERSONATE", targetTable: "app_session", targetId: sid, detail: { targetPersonId: personId, activeRole: effectiveRole } },
  );
}
