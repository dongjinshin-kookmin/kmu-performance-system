"use client";
import { useState, useTransition } from "react";
import { rejectActivity } from "@/lib/actions";
import { REASON_LABEL } from "@/lib/format";

export interface ClaimItem { activityId: number; title: string; date: string; claimStatus: string; rejectReason: string | null; }

const REASON_CODES = Object.keys(REASON_LABEL);
const field: React.CSSProperties = {
  padding: "0.4rem 0.55rem", borderRadius: 8, border: "1px solid var(--border-strong)",
  background: "var(--surface-2)", color: "var(--text)", fontSize: "0.78rem",
};

/** 리뷰어 전용 — 개별 업무일지(실적) 반려 UI(rejectActivity). 근거 부족·중복 등 사유코드로 반려. */
export function ItemRejectList({ items }: { items: ClaimItem[] }) {
  if (items.length === 0) return <p style={{ fontSize: "0.76rem", color: "var(--muted)", margin: 0 }}>반려 대상 업무일지가 없습니다.</p>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {items.map((it) => <Row key={it.activityId} item={it} />)}
    </div>
  );
}

function Row({ item }: { item: ClaimItem }) {
  const [pending, start] = useTransition();
  const [reason, setReason] = useState(REASON_CODES[0] ?? "OTHER");
  const [comment, setComment] = useState("");
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{ rejected: boolean; reason: string | null; err?: string }>(
    { rejected: item.claimStatus === "REJECTED", reason: item.rejectReason }
  );

  function reject() {
    start(async () => {
      try {
        await rejectActivity(item.activityId, reason, comment.trim());
        setState({ rejected: true, reason });
        setOpen(false);
      } catch (err) {
        setState((p) => ({ ...p, err: err instanceof Error ? err.message : "반려 실패" }));
      }
    });
  }

  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: "0.6rem 0.8rem", background: state.rejected ? "var(--surface-2)" : "transparent" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: 160 }}>
          <div style={{ fontSize: "0.84rem", fontWeight: 600, textDecoration: state.rejected ? "line-through" : "none", color: state.rejected ? "var(--muted)" : "var(--text)" }}>{item.title}</div>
          <div style={{ fontSize: "0.68rem", color: "var(--muted)" }}>{item.date}</div>
        </div>
        {state.rejected ? (
          <span className="chip" style={{ fontSize: "0.62rem", color: "var(--bad)", borderColor: "var(--bad)", fontWeight: 700 }}>
            반려됨{state.reason ? ` · ${REASON_LABEL[state.reason] ?? state.reason}` : ""}
          </span>
        ) : (
          <button type="button" onClick={() => setOpen((v) => !v)}
            style={{ padding: "0.32rem 0.8rem", borderRadius: 999, cursor: "pointer", fontSize: "0.74rem", fontWeight: 700, border: "1px solid var(--bad)", background: "transparent", color: "var(--bad)" }}>
            {open ? "취소" : "반려"}
          </button>
        )}
      </div>
      {open && !state.rejected && (
        <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap", alignItems: "center" }}>
          <select style={field} value={reason} onChange={(e) => setReason(e.target.value)}>
            {REASON_CODES.map((c) => <option key={c} value={c}>{REASON_LABEL[c]}</option>)}
          </select>
          <input style={{ ...field, flex: 1, minWidth: 140 }} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="반려 사유(선택)" />
          <button type="button" onClick={reject} disabled={pending}
            style={{ padding: "0.36rem 0.9rem", borderRadius: 999, cursor: pending ? "default" : "pointer", fontSize: "0.74rem", fontWeight: 700, border: "1px solid var(--bad)", background: pending ? "var(--surface-2)" : "var(--bad)", color: pending ? "var(--muted)" : "#fff" }}>
            {pending ? "처리 중…" : "반려 확정"}
          </button>
        </div>
      )}
      {state.err && <div style={{ fontSize: "0.72rem", color: "var(--bad)", marginTop: 6 }}>⚠ {state.err}</div>}
    </div>
  );
}
