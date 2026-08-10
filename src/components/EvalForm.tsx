"use client";
import { useState, useTransition } from "react";
import { saveEvaluation } from "@/lib/actions";
import { REASON_LABEL } from "@/lib/format";

export interface EvalArea { area: string; raw: number; max: number; }
// 서버(availableTransitions)가 내려주는 유효 전이 shape(직렬화 가능). 런타임 import 회피 위해 로컬 선언.
export interface EvalTransition {
  action: string; toStatus: string; label: string; isReturn: boolean; requiresReason: boolean; requiresComment: boolean;
}

// 정기평가 5영역 라벨(일반·기술직 90점 체계).
const AREA_LABEL: Record<string, string> = {
  WORK: "근무실적", ATTITUDE: "근무태도", JOB_COMP: "직무역량", LEADERSHIP: "리더십", DEPT_SVC: "부서 서비스성과",
};
const AREA_COLOR: Record<string, string> = {
  WORK: "var(--area-R)", ATTITUDE: "var(--area-E)", JOB_COMP: "var(--area-S)", LEADERSHIP: "var(--area-I)", DEPT_SVC: "var(--grade-S)",
};
const REASON_CODES = Object.keys(REASON_LABEL);
const NONE = ""; // 전이 없음(점수·코멘트만 저장)
const tkey = (t: EvalTransition) => `${t.action}|${t.toStatus}`;

const label: React.CSSProperties = { display: "block", fontSize: "0.72rem", color: "var(--muted)", fontWeight: 700, letterSpacing: "0.02em", marginBottom: 6 };
const field: React.CSSProperties = {
  width: "100%", padding: "0.55rem 0.7rem", borderRadius: 9, border: "1px solid var(--border-strong)",
  background: "var(--surface-2)", color: "var(--text)", fontSize: "0.86rem",
};

export function EvalForm({ evalId, personId, areas, comment: initComment, transitions }: {
  evalId: number; personId: number; areas: EvalArea[]; comment: string; transitions: EvalTransition[];
}) {
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [scores, setScores] = useState<Record<string, string>>(
    () => Object.fromEntries(areas.map((a) => [a.area, String(a.raw ?? 0)]))
  );
  const [comment, setComment] = useState(initComment ?? "");
  const [sel, setSel] = useState<string>(NONE);
  const [reason, setReason] = useState<string>(REASON_CODES[0] ?? "OTHER");

  const selected = transitions.find((t) => tkey(t) === sel) ?? null;
  const setScore = (area: string, v: string) => setScores((p) => ({ ...p, [area]: v }));

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    // 클라이언트 선검증(서버 applyTransitionInTx 가 최종 강제).
    if (selected?.requiresComment && !comment.trim()) { setMsg({ ok: false, text: "이 전이에는 사유(코멘트)가 필요합니다." }); return; }
    if (selected?.requiresReason && !reason) { setMsg({ ok: false, text: "반려 사유 코드를 선택하세요." }); return; }

    const areaScores: Record<string, number> = {};
    for (const a of areas) {
      const n = Number(scores[a.area]);
      if (Number.isFinite(n)) areaScores[a.area] = n;
    }
    start(async () => {
      try {
        await saveEvaluation(evalId, {
          personId,
          areas: areaScores,
          comment: comment.trim(),
          action: selected?.action,
          toStatus: selected?.toStatus,
          reasonCode: selected?.requiresReason ? reason : undefined,
        });
        setMsg({ ok: true, text: selected ? `저장 완료 · '${selected.label}' 전이 반영(새로고침 시 상태 갱신).` : "점수·코멘트가 저장되었습니다." });
      } catch (err) {
        setMsg({ ok: false, text: err instanceof Error ? err.message : "저장 중 오류가 발생했습니다." });
      }
    });
  }

  return (
    <form onSubmit={submit}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: 8, marginBottom: 4 }}>
        <div>
          <div className="eyebrow">평가자 · 근거 기반 평가 입력</div>
          <h2 style={{ fontSize: "1.15rem", margin: "4px 0 0" }}>5영역 점수·코멘트</h2>
        </div>
        <span className="mono chip">위 업무일지를 근거로 평가</span>
      </div>
      <p style={{ fontSize: "0.74rem", color: "var(--muted)", margin: "6px 0 16px", lineHeight: 1.6 }}>
        바로 위 업무 수행 내용·증빙·연결 KPI를 근거로 각 영역 점수(영역 만점 이내)를 입력합니다. 인상 평가가 아닌 근거 기반 평가입니다.
      </p>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "14px 20px" }}>
        {areas.map((a) => {
          const color = AREA_COLOR[a.area] ?? "var(--accent)";
          return (
            <div key={a.area}>
              <label style={label}>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span style={{ width: 10, height: 10, borderRadius: 3, background: color, display: "inline-block" }} />
                  {AREA_LABEL[a.area] ?? a.area}
                  <span className="mono" style={{ color: "var(--border-strong)", fontWeight: 500 }}>/ {a.max}점</span>
                </span>
              </label>
              <input type="number" step="0.1" min={0} max={a.max} style={{ ...field, fontFamily: "var(--font-mono, monospace)" }}
                value={scores[a.area] ?? ""} onChange={(e) => setScore(a.area, e.target.value)} />
            </div>
          );
        })}
      </div>

      <div style={{ marginTop: 16 }}>
        <label style={label}>평가 코멘트{selected?.requiresComment ? " (필수)" : ""}</label>
        <textarea style={{ ...field, minHeight: 74, resize: "vertical" }} value={comment} onChange={(e) => setComment(e.target.value)}
          placeholder="근거(수행 업무·증빙)에 기반한 평가 의견" />
      </div>

      <div style={{ display: "flex", alignItems: "flex-end", gap: 12, marginTop: 16, flexWrap: "wrap" }}>
        <div style={{ minWidth: 210 }}>
          <label style={label}>워크플로 액션</label>
          <select style={field} value={sel} onChange={(e) => setSel(e.target.value)}>
            <option value={NONE}>점수·코멘트만 저장 (전이 없음)</option>
            {transitions.map((t) => (
              <option key={tkey(t)} value={tkey(t)}>{t.label}{t.isReturn ? " (반려)" : ""}</option>
            ))}
          </select>
        </div>
        {selected?.requiresReason && (
          <div style={{ minWidth: 170 }}>
            <label style={label}>반려 사유</label>
            <select style={field} value={reason} onChange={(e) => setReason(e.target.value)}>
              {REASON_CODES.map((c) => <option key={c} value={c}>{REASON_LABEL[c]}</option>)}
            </select>
          </div>
        )}
        <button type="submit" disabled={pending}
          style={{ padding: "0.55rem 1.4rem", borderRadius: 999, cursor: pending ? "default" : "pointer", fontSize: "0.85rem", fontWeight: 700,
            border: `1px solid ${selected?.isReturn ? "var(--bad)" : "var(--area-I)"}`, background: pending ? "var(--surface-2)" : selected?.isReturn ? "var(--bad)" : "var(--area-I)", color: pending ? "var(--muted)" : "#fff" }}>
          {pending ? "저장 중…" : selected ? `저장 · ${selected.label}` : "점수 저장"}
        </button>
        {msg && (
          <span style={{ fontSize: "0.78rem", fontWeight: 600, color: msg.ok ? "var(--ok)" : "var(--bad)", alignSelf: "center" }}>
            {msg.ok ? "✓ " : "⚠ "}{msg.text}
          </span>
        )}
      </div>
      {transitions.length === 0 && (
        <p style={{ fontSize: "0.72rem", color: "var(--muted)", marginTop: 10 }}>
          현재 상태·역할에서 수행 가능한 워크플로 전이가 없습니다. 점수·코멘트 저장만 가능합니다.
        </p>
      )}
    </form>
  );
}
