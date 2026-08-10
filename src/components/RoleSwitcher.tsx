"use client";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { impersonate, stopImpersonate, logout } from "@/server/auth/actions";

// rbac.ts:RoleCode 와 구성원 동일(클라 번들 최소화용 로컬 중복). 교수 역할과 상위역할은
// 기존 세션·라우트 호환을 위해 META에 보존하되 직원 전용 GROUPS(사용자 전환 목록)에는 노출하지 않는다.
type RoleCode = "FACULTY" | "DEPT_CHAIR" | "EVAL_COMMITTEE" | "HR_TEAM" | "PRESIDENT" | "STAFF" | "TEAM_LEAD" | "DEPT_HEAD" | "OFFICE_HEAD" | "HQ_HEAD" | "PUBLIC_DEMO";
interface Opt { id: number; name: string; dept: string; group: string; }

const META: Record<RoleCode, { name: string; needsViewer: boolean; scope: string; land: (v: number | null) => string; kind: "F" | "S" | "ADMIN" }> = {
  PRESIDENT: { name: "총장 / 기획처", needsViewer: false, scope: "ORG_ALL", land: () => "/units", kind: "ADMIN" },
  HR_TEAM: { name: "인사팀", needsViewer: false, scope: "ORG_ALL", land: () => "/units", kind: "ADMIN" },
  FACULTY: { name: "교수 (본인)", needsViewer: true, scope: "SELF", land: (v) => (v ? `/faculty/${v}` : "/dashboard"), kind: "F" },
  DEPT_CHAIR: { name: "학과장", needsViewer: true, scope: "DEPT", land: () => "/departments", kind: "F" },
  EVAL_COMMITTEE: { name: "평가위원", needsViewer: false, scope: "ASSIGNED", land: () => "/workflow", kind: "F" },
  STAFF: { name: "직원 (본인)", needsViewer: true, scope: "SELF", land: (v) => (v ? `/staff/${v}` : "/units"), kind: "S" },
  TEAM_LEAD: { name: "팀장", needsViewer: true, scope: "DEPT", land: () => "/units", kind: "S" },
  DEPT_HEAD: { name: "부서장", needsViewer: true, scope: "DEPT", land: () => "/units", kind: "S" },
  OFFICE_HEAD: { name: "처장", needsViewer: true, scope: "DEPT", land: () => "/units", kind: "S" },
  HQ_HEAD: { name: "본부장(부총장)", needsViewer: false, scope: "ORG_ALL", land: () => "/units", kind: "ADMIN" },
  // PUBLIC_DEMO: export 전용(비식별 데모). Record 완전성·prop 경계 위해 META 에 포함하되 GROUPS(로컬 전환기 목록)에는 미노출.
  PUBLIC_DEMO: { name: "공개 데모(비식별)", needsViewer: false, scope: "ORG_ALL", land: () => "/units", kind: "ADMIN" },
};
const GROUPS: { title: string; roles: RoleCode[] }[] = [
  { title: "기관", roles: ["PRESIDENT", "HR_TEAM"] },
  { title: "직원", roles: ["STAFF", "TEAM_LEAD", "DEPT_HEAD"] },
];

export function RoleSwitcher({
  role, viewer, faculty, chairs, staff, leads, heads, card, icon, color, desc, viewerLabel,
  canImpersonate, allowLegacy, hasSession, impersonatorLabel,
}: {
  role: RoleCode; viewer: number | null;
  faculty: Opt[]; chairs: Opt[]; staff: Opt[]; leads: Opt[]; heads: Opt[];
  card?: boolean; icon?: string; color?: string; desc?: string; viewerLabel?: string;
  /** base role ∈ IMPERSONATORS 이고 실세션이 있어 감사되는 대리보기가 가능한지(서버 판정). */
  canImpersonate?: boolean;
  /** 레거시 즉시전환(rbac 쿠키) 유효 여부(서버 판정: 개발 기본, 운영은 명시적 opt-in). */
  allowLegacy?: boolean;
  /** 실세션(kmp_sid) 보유 여부 — 로그아웃 노출 판정. */
  hasSession?: boolean;
  /** 대리 중이면 원행위자 표기(base role 이름). 아니면 null. */
  impersonatorLabel?: string | null;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [, start] = useTransition();

  const canImp = !!canImpersonate;
  // 서버가 명시적으로 허용한 경우에만 unsigned 레거시 쿠키 전환을 사용한다.
  const legacyOn = allowLegacy ?? false;
  const canSwitch = canImp || legacyOn;

  const firstViewer = (r: RoleCode): number | null =>
    r === "FACULTY" ? faculty[0]?.id ?? null : r === "DEPT_CHAIR" ? chairs[0]?.id ?? null :
    r === "STAFF" ? staff[0]?.id ?? null : r === "TEAM_LEAD" ? leads[0]?.id ?? null : r === "DEPT_HEAD" ? heads[0]?.id ?? null : null;

  /** 역할/인물 확정 — 대리 권한자는 감사되는 impersonate 서버액션, 아니면 레거시 즉시전환 쿠키. */
  function choose(nextRole: RoleCode, nextViewer: number | null) {
    if (canImp) {
      // 대리보기는 대상 인물이 반드시 필요(기관 역할 등 인물 없는 대상은 무시).
      if (nextViewer == null) return;
      setOpen(false);
      start(async () => {
        await impersonate(nextViewer, nextRole);
        router.push(META[nextRole].land(nextViewer));
        router.refresh();
      });
      return;
    }
    if (legacyOn) {
      document.cookie = `rbac=${encodeURIComponent(JSON.stringify({ role: nextRole, viewer: nextViewer }))}; path=/; max-age=31536000`;
      setOpen(false);
      start(() => { router.push(META[nextRole].land(nextViewer)); router.refresh(); });
    }
  }

  const opts = role === "FACULTY" ? faculty : role === "DEPT_CHAIR" ? chairs : role === "STAFF" ? staff : role === "TEAM_LEAD" ? leads : role === "DEPT_HEAD" ? heads : [];
  const accent = color ?? (META[role].kind === "S" ? "var(--area-I)" : META[role].kind === "F" ? "var(--area-R)" : "var(--accent)");
  const hint = canImp ? "현재 권한 · 대리보기 전환" : canSwitch ? "현재 권한 · 눌러서 전환" : "현재 권한";

  return (
    <div className={card ? "role-switcher role-switcher-card" : "role-switcher"} style={{ position: "relative" }}>
      {card ? (
        <button onClick={() => canSwitch && setOpen((o) => !o)} aria-expanded={open} aria-disabled={!canSwitch}
          className="role-card-button"
          style={{ width: "100%", display: "flex", alignItems: "center", gap: 12, textAlign: "left", background: "var(--surface-2)", border: "1px solid var(--border)", borderRadius: 15, padding: "0.9rem", cursor: canSwitch ? "pointer" : "default", color: "var(--text)", boxShadow: "var(--shadow-sm)" }}>
          <span style={{ width: 46, height: 46, borderRadius: 13, flexShrink: 0, display: "grid", placeItems: "center", fontSize: "1.35rem", background: `color-mix(in srgb, ${accent} 14%, transparent)`, border: `1px solid color-mix(in srgb, ${accent} 42%, var(--border))` }}>{icon ?? "●"}</span>
          <span style={{ minWidth: 0, flex: 1 }}>
            <span className="eyebrow" style={{ fontSize: "0.69rem" }}>{hint}</span>
            <div style={{ fontSize: "1.02rem", fontWeight: 700, letterSpacing: "-0.01em", color: "var(--text)", marginTop: 2 }}>{META[role].name}</div>
            {viewerLabel && <div style={{ fontSize: "0.76rem", color: "var(--text-2)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{viewerLabel}</div>}
            {desc && <div style={{ fontSize: "0.72rem", color: "var(--muted)", marginTop: 2, lineHeight: 1.45 }}>{desc}</div>}
          </span>
          {canSwitch && <span className="mono" style={{ color: "var(--muted)", fontSize: "0.8rem" }}>▾</span>}
        </button>
      ) : (
      <button onClick={() => canSwitch && setOpen((o) => !o)} aria-expanded={open} aria-disabled={!canSwitch}
        style={{ display: "flex", alignItems: "center", gap: 10, background: "var(--surface-2)", border: "1px solid var(--border-strong)", borderRadius: 8, padding: "0.4rem 0.75rem", cursor: canSwitch ? "pointer" : "default", color: "var(--text)" }}>
        <span style={{ width: 7, height: 7, borderRadius: "50%", background: accent, boxShadow: "0 0 8px currentColor" }} />
        <span style={{ textAlign: "left", lineHeight: 1.15 }}>
          <span className="eyebrow" style={{ fontSize: "0.58rem" }}>현재 권한</span><br />
          <span style={{ fontSize: "0.86rem", fontWeight: 600 }}>{META[role].name}</span>
        </span>
        {canSwitch && <span className="mono" style={{ color: "var(--muted)", fontSize: "0.7rem" }}>▾</span>}
      </button>
      )}

      {/* 대리보기 배지 + 종료 (사이드바 다크 컨텍스트 전용 인라인 스타일) */}
      {impersonatorLabel && (
        <div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 8, padding: "8px 10px", borderRadius: 12, background: "color-mix(in srgb, var(--area-I) 30%, rgba(255,255,255,.08))", border: "1px solid rgba(255,255,255,.22)", color: "#fff" }}>
          <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: "50%", background: "var(--area-I)", boxShadow: "0 0 8px var(--area-I)", flexShrink: 0 }} />
          <span style={{ fontSize: "0.72rem", lineHeight: 1.35, minWidth: 0, flex: 1 }}>
            대리보기 중<br /><b style={{ fontSize: "0.76rem" }}>원행위자 · {impersonatorLabel}</b>
          </span>
          <form action={stopImpersonate}>
            <button type="submit" style={{ fontSize: "0.72rem", fontWeight: 700, color: "#fff", background: "rgba(255,255,255,.16)", border: "1px solid rgba(255,255,255,.28)", borderRadius: 8, padding: "5px 9px", cursor: "pointer", whiteSpace: "nowrap" }}>
              종료
            </button>
          </form>
        </div>
      )}

      {/* 로그아웃 (실세션 보유 시) */}
      {hasSession && (
        <form action={logout} style={{ marginTop: 8 }}>
          <button type="submit" style={{ width: "100%", fontSize: "0.78rem", fontWeight: 600, color: "#e6edff", background: "rgba(255,255,255,.06)", border: "1px solid rgba(255,255,255,.2)", borderRadius: 10, padding: "8px 10px", cursor: "pointer" }}>
            로그아웃
          </button>
        </form>
      )}

      <AnimatePresence>
        {open && canSwitch && (
          <>
            <div onClick={() => setOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 40 }} />
            <motion.div initial={{ opacity: 0, y: -8, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -8, scale: 0.98 }} transition={{ duration: 0.18 }}
              style={{ position: "absolute", top: "calc(100% + 8px)", left: card ? 0 : "auto", right: card ? "auto" : 0, width: 320, maxWidth: "88vw", zIndex: 60, background: "var(--elevated)", border: "1px solid var(--border-strong)", borderRadius: 12, boxShadow: "var(--shadow-lg)", padding: 8 }}>
              <div className="eyebrow" style={{ padding: "8px 8px" }}>{canImp ? "대리보기 · 감사 기록됨" : "역할 전환 · 권한별 화면 확인"}</div>
              {GROUPS.map((g) => (
                <div key={g.title} style={{ marginBottom: 4 }}>
                  <div style={{ fontSize: "0.74rem", color: "var(--muted)", padding: "6px 8px 3px", fontWeight: 700 }}>{g.title}</div>
                  {g.roles.map((r) => {
                    const disabled = canImp && firstViewer(r) == null; // 대리 대상 인물이 없는 역할은 비활성
                    return (
                      <button key={r} onClick={() => choose(r, firstViewer(r))} disabled={disabled} aria-disabled={disabled}
                        style={{ display: "flex", justifyContent: "space-between", alignItems: "center", width: "100%", minHeight: 45, textAlign: "left", padding: "8px 10px", borderRadius: 9, border: "none", cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.4 : 1, background: r === role ? "var(--accent-soft)" : "transparent", color: "var(--text)" }}>
                        <span style={{ fontSize: "0.86rem", fontWeight: r === role ? 700 : 500 }}>{META[r].name}</span>
                        <span className="mono chip" style={{ fontSize: "0.68rem", minHeight: 27, padding: "1px 7px" }}>{META[r].scope}</span>
                      </button>
                    );
                  })}
                </div>
              ))}
              {opts.length > 0 && (
                <div style={{ borderTop: "1px solid var(--border)", marginTop: 6, paddingTop: 8 }}>
                  <div className="eyebrow" style={{ padding: "0 8px 6px" }}>{META[role].kind === "S" ? "직원 선택" : role === "DEPT_CHAIR" ? "학과장 선택" : "인물 선택"}</div>
                  <select value={viewer ?? ""} onChange={(e) => choose(role, Number(e.target.value))}
                    style={{ width: "100%", padding: "10px 11px", borderRadius: 9, border: "1px solid var(--border-strong)", background: "var(--surface-2)", color: "var(--text)", fontSize: "0.86rem" }}>
                    {opts.map((o) => <option key={o.id} value={o.id}>{o.name} · {o.dept}</option>)}
                  </select>
                </div>
              )}
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}
