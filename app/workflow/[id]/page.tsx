import Link from "next/link";
import { getSession, gradeVisible } from "@/lib/rbac";
import { evalById, workflowSteps, canViewPerson, workflowStaticIds, evalAppeals, evalTransitions, returnCount, cycleLayerMode } from "@/lib/queries";
import { RETURN_ESCALATE_AFTER } from "@/lib/workflow";
import { Reveal, GradeBadge } from "@/components/ui";
import { Stepper } from "@/components/Stepper";
import { WorkflowActions } from "@/components/WorkflowActions";
import { STATUS_LABEL, VERSION_LABEL, TRACK_LABEL, REASON_LABEL, cycleLabel } from "@/lib/format";

export function generateStaticParams() {
  return workflowStaticIds().map((id) => ({ id: String(id) }));
}

export default async function WorkflowDetail({ params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  const s = await getSession();
  const e = evalById(id, s);
  if (!e) return <main className="wrap" style={{ padding: "3rem 0" }}><div className="panel" style={{ padding: "2rem" }}>존재하지 않는 평가입니다.</div></main>;
  const isStaff = e.cycle > 20000;
  const perm = canViewPerson(s, e.pid);
  const steps = workflowSteps(id);
  const appeals = evalAppeals(id);
  const canCard = perm.ok && !perm.masked;
  const cyc = cycleLabel(e.cycle);
  // Stage2: layer_mode·유효 전이·반려 누적(에스컬레이션).
  const lm = cycleLayerMode(e.cycle);
  const transitions = evalTransitions(s, id);
  const rc = returnCount("EVALUATION", id);
  const escalated = rc > RETURN_ESCALATE_AFTER;
  const maskedName = `${isStaff ? "직원" : "교원"} ${String(e.pid).padStart(3, "0")}`;

  return (
    <main className="wrap" style={{ padding: "2rem 0 4rem", maxWidth: 920 }}>
      <Reveal>
        <Link href="/workflow" className="chip" style={{ cursor: "pointer", marginBottom: 14, display: "inline-flex" }}>← 워크플로 목록</Link>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12 }}>
          <div>
            <div className="eyebrow">{e.dept} · {cyc} 평가</div>
            <h1 style={{ fontSize: "1.9rem", fontWeight: 800, margin: "6px 0 8px" }}>{perm.masked ? maskedName : e.name}</h1>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {e.rank && <span className="chip">{e.rank}</span>}
              {e.track && <span className="chip">{TRACK_LABEL[e.track]}</span>}
              <span className="chip">{VERSION_LABEL[e.version]}</span>
              {rc > 0 && (
                <span className="chip" style={{ color: escalated ? "var(--bad)" : "var(--warn)", borderColor: escalated ? "var(--bad)" : "var(--warn)", fontWeight: 700 }}
                  title={escalated ? `반려 ${rc}회 — 상위 에스컬레이션 대상(임계 ${RETURN_ESCALATE_AFTER})` : `누적 반려 ${rc}회`}>
                  반려 {rc}회{escalated ? " · 에스컬레이션" : ""}
                </span>
              )}
            </div>
          </div>
          <div style={{ textAlign: "right" }}>
            {e.grade ? <GradeBadge grade={e.grade} size="lg" /> : null}
            <div className="mono" style={{ fontSize: "1.6rem", fontWeight: 700, marginTop: 6 }}>{e.score}</div>
            <div style={{ fontSize: "0.7rem", color: "var(--muted)" }}>{!gradeVisible(s, e.status, lm) ? "확정 전 · 등급 비공개" : "종합점수"}</div>
          </div>
        </div>
      </Reveal>

      <Reveal className="panel" style={{ padding: "1.6rem 1.8rem", margin: "18px 0 14px" }}>
        <div className="eyebrow" style={{ marginBottom: 18 }}>진행 상태 · {STATUS_LABEL[e.status] ?? e.status} ({e.step}/{isStaff ? 9 : 7})</div>
        <Stepper current={e.step} mode={isStaff ? "staff" : "faculty"} />
      </Reveal>

      {/* Stage2: 전이 실행(승인·반려 등) — 현재 상태·역할에서 유효한 전이만. 열람권 + 상태기계가 이중 강제. */}
      {transitions.length > 0 && (
        <Reveal className="panel" style={{ padding: "1.3rem 1.4rem", marginBottom: 14, borderColor: "var(--accent)" }}>
          <div className="eyebrow">워크플로 전이 · 승인/반려</div>
          <h2 style={{ fontSize: "1.05rem", margin: "4px 0 14px" }}>다음 단계 처리</h2>
          <WorkflowActions evalId={id} transitions={transitions} />
        </Reveal>
      )}

      <section style={{ display: "grid", gridTemplateColumns: "1.3fr 1fr", gap: 14 }}>
        <Reveal className="panel" style={{ padding: "1.3rem 1.4rem" }}>
          <div className="eyebrow">단계 이력 · 감사 추적</div>
          <h2 style={{ fontSize: "1.05rem", margin: "4px 0 16px" }}>워크플로 로그</h2>
          <div style={{ position: "relative", paddingLeft: 20 }}>
            <div style={{ position: "absolute", left: 5, top: 4, bottom: 4, width: 2, background: "var(--border)" }} />
            {steps.map((st: any, i: number) => (
              <div key={i} style={{ position: "relative", paddingBottom: 18 }}>
                <div style={{ position: "absolute", left: -19, top: 3, width: 12, height: 12, borderRadius: "50%", background: "var(--accent)", border: "2px solid var(--surface)" }} />
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
                  <span style={{ fontWeight: 600, fontSize: "0.85rem" }}>
                    {STATUS_LABEL[st.t] ?? st.t}
                    {st.isReturn ? <span className="chip" style={{ marginLeft: 6, fontSize: "0.58rem", color: "var(--bad)", borderColor: "var(--bad)", fontWeight: 700 }}>반려</span> : null}
                  </span>
                  <span className="mono chip" style={{ fontSize: "0.6rem" }}>{st.actor}</span>
                </div>
                {st.reasonCode && <div style={{ fontSize: "0.68rem", color: "var(--bad)", marginTop: 2 }}>사유: {REASON_LABEL[st.reasonCode] ?? st.reasonCode}</div>}
                <div style={{ fontSize: "0.76rem", color: "var(--text-2)", marginTop: 2 }}>{st.comment}</div>
              </div>
            ))}
            {steps.length === 0 && <p style={{ color: "var(--muted)", fontSize: "0.82rem" }}>기록된 단계 이력이 없습니다(과거 사이클).</p>}
          </div>
        </Reveal>

        <Reveal className="panel" style={{ padding: "1.3rem 1.4rem" }} delay={0.08}>
          <div className="eyebrow">정성 평가 · 게이트</div>
          <h2 style={{ fontSize: "1.05rem", margin: "4px 0 14px" }}>심의 메모</h2>
          <div style={{ fontSize: "0.82rem", color: "var(--text-2)", lineHeight: 1.6 }}>
            <p style={{ margin: "0 0 10px" }}><b style={{ color: "var(--text)" }}>학과장</b> · {e.chairC ?? "—"}</p>
            <p style={{ margin: 0 }}><b style={{ color: "var(--text)" }}>평가위</b> · {e.commC ?? "—"}</p>
          </div>
          {e.version === "V_2024" && (
            <div style={{ marginTop: 16, paddingTop: 14, borderTop: "1px solid var(--border)" }}>
              <div className="eyebrow" style={{ fontSize: "0.58rem", marginBottom: 8 }}>[현행] 게이트</div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: "1.3rem" }}>{e.gate ? "✅" : "⚠️"}</span>
                <span style={{ fontSize: "0.85rem", fontWeight: 600, color: e.gate ? "var(--ok)" : "var(--warn)" }}>{e.gate ? "충족" : "미충족"} · MT {e.mtRate}%</span>
              </div>
            </div>
          )}
          {canCard && <Link href={`${isStaff ? "/staff" : "/faculty"}/${e.pid}`} className="chip" style={{ marginTop: 16, cursor: "pointer", display: "inline-flex", borderColor: "var(--accent)", color: "var(--accent)" }}>성과카드 열기 →</Link>}
        </Reveal>
      </section>

      {/* B3: 이의신청·반려(재심) 이력 — fact_appeal */}
      {appeals.length > 0 && (
        <Reveal className="panel" style={{ padding: "1.3rem 1.4rem", marginTop: 14, borderColor: "var(--warn)" }}>
          <div className="eyebrow" style={{ color: "var(--warn)" }}>이의신청 · 재심 이력</div>
          <h2 style={{ fontSize: "1.05rem", margin: "4px 0 14px" }}>이의신청 {appeals.length}건</h2>
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {appeals.map((ap: any, i: number) => {
              const accepted = ap.status === "ACCEPTED";
              return (
                <div key={i} style={{ display: "flex", gap: 12, alignItems: "flex-start", paddingBottom: i < appeals.length - 1 ? 12 : 0, borderBottom: i < appeals.length - 1 ? "1px solid var(--border)" : "none" }}>
                  <span className="chip" style={{ fontSize: "0.64rem", color: accepted ? "var(--ok)" : "var(--bad)", borderColor: accepted ? "var(--ok)" : "var(--bad)", fontWeight: 700, flexShrink: 0 }}>{accepted ? "인용(승인)" : "기각(반려)"}</span>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: "0.85rem", fontWeight: 600 }}>{ap.reason}</div>
                    <div style={{ fontSize: "0.74rem", color: "var(--text-2)", marginTop: 3 }}>처리 결과: {ap.resolution} · 신청 {ap.filedAt} → 처리 {ap.resolvedAt}</div>
                  </div>
                </div>
              );
            })}
          </div>
        </Reveal>
      )}
    </main>
  );
}
