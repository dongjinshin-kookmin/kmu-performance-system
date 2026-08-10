"use client";
import { useState, useTransition } from "react";
import { applyEvalTransition } from "@/lib/actions";
import { REASON_LABEL } from "@/lib/format";

export interface WfTransition {
  action: string; toStatus: string; label: string; isReturn: boolean; requiresReason: boolean; requiresComment: boolean;
}

const REASON_CODES = Object.keys(REASON_LABEL);
const tkey = (t: WfTransition) => `${t.action}|${t.toStatus}`;
const field: React.CSSProperties = {
  width: "100%", padding: "0.5rem 0.7rem", borderRadius: 9, border: "1px solid var(--border-strong)",
  background: "var(--surface-2)", color: "var(--text)", fontSize: "0.84rem",
};
const label: React.CSSProperties = { display: "block", fontSize: "0.68rem", color: "var(--muted)", fontWeight: 700, marginBottom: 5 };

/** 워크플로 상세의 전이 실행 패널 — 현재 상태·역할에서 유효한 전이만 노출(availableTransitions). */
export function WorkflowActions({ evalId, transitions }: { evalId: number; transitions: WfTransition[] }) {
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [sel, setSel] = useState<string>(transitions[0] ? tkey(transitions[0]) : "");
  const [comment, setComment] = useState("");
  const [reason, setReason] = useState(REASON_CODES[0] ?? "OTHER");

  const selected = transitions.find((t) => tkey(t) === sel) ?? null;

  if (transitions.length === 0) {
    return <p style={{ fontSize: "0.78rem", color: "var(--muted)", margin: 0 }}>현재 상태·역할에서 수행 가능한 전이가 없습니다.</p>;
  }

  function run(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (selected?.requiresComment && !comment.trim()) { setMsg({ ok: false, text: "이 전이에는 사유(코멘트)가 필요합니다." }); return; }
    if (selected?.requiresReason && !reason) { setMsg({ ok: false, text: "반려 사유 코드를 선택하세요." }); return; }
    start(async () => {
      try {
        await applyEvalTransition(evalId, selected!.action, {
          toStatus: selected!.toStatus,
          comment: comment.trim() || undefined,
          reasonCode: selected!.requiresReason ? reason : undefined,
        });
        setMsg({ ok: true, text: `'${selected!.label}' 전이 완료. 새로고침 시 상태가 갱신됩니다.` });
      } catch (err) {
        setMsg({ ok: false, text: err instanceof Error ? err.message : "전이 중 오류가 발생했습니다." });
      }
    });
  }

  return (
    <form onSubmit={run}>
      <div style={{ display: "grid", gap: 10 }}>
        <div>
          <label style={label}>수행할 전이</label>
          <select style={field} value={sel} onChange={(e) => setSel(e.target.value)}>
            {transitions.map((t) => (
              <option key={tkey(t)} value={tkey(t)}>{t.label}{t.isReturn ? " (반려)" : ""} → {t.toStatus}</option>
            ))}
          </select>
        </div>
        {selected?.requiresReason && (
          <div>
            <label style={label}>반려 사유</label>
            <select style={field} value={reason} onChange={(e) => setReason(e.target.value)}>
              {REASON_CODES.map((c) => <option key={c} value={c}>{REASON_LABEL[c]}</option>)}
            </select>
          </div>
        )}
        {(selected?.requiresComment || selected?.isReturn) && (
          <div>
            <label style={label}>사유·코멘트{selected?.requiresComment ? " (필수)" : ""}</label>
            <textarea style={{ ...field, minHeight: 58, resize: "vertical" }} value={comment} onChange={(e) => setComment(e.target.value)}
              placeholder="전이 사유를 기록합니다(감사 추적)." />
          </div>
        )}
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <button type="submit" disabled={pending}
            style={{ padding: "0.5rem 1.3rem", borderRadius: 999, cursor: pending ? "default" : "pointer", fontSize: "0.83rem", fontWeight: 700,
              border: `1px solid ${selected?.isReturn ? "var(--bad)" : "var(--accent)"}`, background: pending ? "var(--surface-2)" : selected?.isReturn ? "var(--bad)" : "var(--accent)", color: pending ? "var(--muted)" : "#fff" }}>
            {pending ? "처리 중…" : selected ? `${selected.label} 실행` : "실행"}
          </button>
          {msg && <span style={{ fontSize: "0.76rem", fontWeight: 600, color: msg.ok ? "var(--ok)" : "var(--bad)" }}>{msg.ok ? "✓ " : "⚠ "}{msg.text}</span>}
        </div>
      </div>
    </form>
  );
}
