import Link from "next/link";
import { getSession, MASK_MIN } from "@/lib/rbac";
import {
  canViewStaff, staffHeader, staffHalves, staffEval, staffAreas, staffTrend,
  staffPercentile, staffMbo, staffActivities, pickerStaff, STAFF_LATEST, staffRanks, staffFeedback, staffWorklog,
  allStaffIds, staffDeptSize, unitKpis, unitMembers, evalTransitions, staffWorklogClaims,
} from "@/lib/queries";
import { ItemRejectList } from "@/components/ItemReject";
import { deptTypeOf } from "@/generator/staffData";
import { asOfISO } from "@/lib/asof";
import { Reveal, ArcGauge, GradeBadge, Meter, CountUp, Delta } from "@/components/ui";
import { TrendChart } from "@/components/charts";
import { RankWidget } from "@/components/RankWidget";
import { FeedbackSection } from "@/components/Feedback";
import { WorkCalendar } from "@/components/WorkCalendar";
import { WorklogForm } from "@/components/WorklogForm";
import { EvalForm } from "@/components/EvalForm";
import { StaffMbo, StaffActivities } from "@/components/StaffMbo";
import { PersonPicker } from "@/components/PersonPicker";
import { STAFF_AREA, DEPT_TYPE_LABEL } from "@/lib/colors";
import { IS_EXPORT } from "@/lib/runtime";

export function generateStaticParams() {
  return allStaffIds().map((id) => ({ id: String(id) }));
}

const FAMILY_LABEL: Record<string, string> = { GENERAL: "일반·기술직", FUNCTIONAL: "기능직" };
const AREA_COLOR: Record<string, string> = {
  WORK: "var(--area-R)", ATTITUDE: "var(--area-E)", JOB_COMP: "var(--area-S)", LEADERSHIP: "var(--area-I)", DEPT_SVC: "var(--grade-S)",
  COMMON_COMP: "var(--area-R)", JOB_BEHAV: "var(--area-S)",
};

export default async function StaffCard({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ half?: string }> }) {
  const id = Number((await params).id);
  // 정적 export에서는 searchParams를 읽으면 정적 렌더가 불가하므로 최신 반기 고정.
  const half = IS_EXPORT ? STAFF_LATEST : (Number((await searchParams).half) || STAFF_LATEST);
  const s = await getSession();
  const h = staffHeader(id);
  if (!h) return <Denied title="대상을 찾을 수 없습니다" reason="존재하지 않는 직원입니다." />;
  const perm = canViewStaff(s, id);
  if (!perm.ok) return <Denied reason={perm.reason} />;

  const ev = staffEval(id, half, s);
  if (!ev) return <Denied title="대상을 찾을 수 없습니다" reason="해당 반기 평가가 없습니다." />;
  const areas = staffAreas(id, half);
  const trend = staffTrend(id).map((t: any) => ({ year: `${Math.floor(t.half / 10)}-${t.half % 10}`, score: t.score, grade: t.grade }));
  const pctl = staffPercentile(id, half);
  const halves = staffHalves();
  const gradeColor = ev.rel ? `var(--grade-${ev.rel})` : "var(--accent)"; // 등급 비공개 시 중립색
  const rankItems = staffRanks(id, half).map((r) => ({
    ...r,
    label: r.key === "ALL" ? "종합" : (STAFF_AREA[r.key]?.label ?? r.key),
    color: r.key === "ALL" ? "var(--accent)" : (AREA_COLOR[r.key] ?? "var(--accent)"),
  }));

  if (perm.masked) {
    // B2 소셀 마스킹 — 부서 인원 n<MASK_MIN(직원 부서는 대개 4명 안팎)이면 부서명+정확 백분위로
    // 개인 재식별이 쉬우므로, 소속을 부서유형으로 대체하고 소규모 '부서 백분위'는 비표시(전체만 근사).
    const deptN = staffDeptSize(h.orgId, half);
    const small = deptN < MASK_MIN;
    const round5 = (v: number) => Math.round(v / 5) * 5;
    const unitLabel = small ? `${DEPT_TYPE_LABEL[h.deptType] ?? "부서유형"} 소속` : `${h.dept} 소속`;
    return (
      <main className="wrap" style={{ padding: "2rem 0 4rem", maxWidth: 720 }}>
        <Reveal className="panel" style={{ padding: "2rem" }}>
          <div className="eyebrow">총장·기획처 뷰 · 개인 원점수 비노출</div>
          <h1 style={{ fontSize: "1.5rem", margin: "8px 0 4px" }}>{unitLabel} 직원 (익명)</h1>
          <p style={{ color: "var(--muted)", fontSize: "0.82rem" }}>개인 식별·원점수는 마스킹되며 백분위 집계만 제공됩니다.{small && <> 소규모 부서(n&lt;{MASK_MIN})는 재식별 방지를 위해 소속을 부서유형으로 대체하고 부서 백분위는 비표시, 전체 백분위만 근사값(≈)으로 제공합니다.</>}</p>
          <div style={{ display: "flex", gap: 30, marginTop: 24, alignItems: "center" }}>
            <div style={{ textAlign: "center" }}>{ev.rel ? <GradeBadge grade={ev.rel} size="lg" /> : <GradeHidden size="lg" />}<div style={{ fontSize: "0.72rem", color: "var(--muted)", marginTop: 6 }}>등급</div></div>
            {!small && <div><div className="eyebrow">부서 백분위</div><div className="mono" style={{ fontSize: "2rem", fontWeight: 700 }}><CountUp value={pctl.dept} suffix="%ile" /></div></div>}
            <div><div className="eyebrow">전체 백분위</div><div className="mono" style={{ fontSize: "2rem", fontWeight: 700 }}>{small && "≈"}<CountUp value={small ? round5(pctl.all) : pctl.all} suffix="%ile" /></div></div>
          </div>
        </Reveal>
      </main>
    );
  }

  const mbo = staffMbo(id, half);
  const acts = staffActivities(id, half);
  const fb = staffFeedback(id, half);
  const worklog = staffWorklog(id, half);
  const halfYear = Math.floor(half / 10);
  const isFunc = h.familyTop === "FUNCTIONAL";
  const picker = pickerStaff(s);

  // MVP 쓰기 경로 — 본인(STAFF)은 업무기록 작성, 같은 부서 평가자(팀장/부서장)는 5영역 평가 입력.
  const isSelf = s.role === "STAFF" && s.viewer === id;
  const isEvaluator = (s.role === "TEAM_LEAD" || s.role === "DEPT_HEAD") && !isFunc; // 5영역(일반·기술직)만
  const dt = isSelf ? deptTypeOf(h.deptType) : null;
  const worklogKpis = isSelf ? unitKpis(h.orgId, half).map((k: any) => ({ code: k.code, name: k.name })) : [];
  const deptCategories = dt ? Array.from(new Set([...dt.mbo, ...dt.innov, ...dt.edu])) : [];
  const worklogMembers = isSelf ? unitMembers(h.orgId, half).filter((m: any) => m.id !== id).map((m: any) => ({ id: m.id, name: m.name })) : [];
  const evalAreas = isEvaluator ? areas.map((a: any) => ({ area: a.area, raw: a.raw, max: a.max })) : [];
  // Stage2: 현재 상태·역할(팀장 1차평가/부서장 2차평가/반려)에서 유효한 전이만 EvalForm 에 노출.
  const evalTx = isEvaluator ? evalTransitions(s, ev.evalId) : [];
  // Stage2: 리뷰어(팀장·부서장·처장·인사팀)는 개별 업무일지(실적) 반려 가능.
  const isReviewer = s.role === "TEAM_LEAD" || s.role === "DEPT_HEAD" || s.role === "OFFICE_HEAD" || s.role === "HR_TEAM";
  const claimItems = isReviewer ? staffWorklogClaims(id, half) : [];

  return (
    <main className="wrap" style={{ padding: "2rem 0 4rem" }}>
      {picker.enabled && (
        <div style={{ marginBottom: 16 }}>
          <PersonPicker tree={picker.tree} currentId={id} base="/staff" l1Label="부서유형" l2Label="부서" l1Names={DEPT_TYPE_LABEL} accent="var(--area-I)" />
        </div>
      )}
      <Reveal>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12 }}>
          <div>
            <div className="eyebrow">{h.dept} · {DEPT_TYPE_LABEL[h.deptType] ?? ""} · {h.code}</div>
            <h1 style={{ fontSize: "2.2rem", fontWeight: 800, letterSpacing: "-0.03em", margin: "6px 0 8px" }}>{h.name}</h1>
            <div style={{ display: "flex", gap: 7, flexWrap: "wrap" }}>
              <span className="chip">{h.grade}</span>
              <span className="chip">{FAMILY_LABEL[h.familyTop]}</span>
              <span className="chip">근속 {h.tenure}년</span>
              {h.mgrRole && <span className="chip" style={{ color: "var(--area-I)", borderColor: "var(--area-I)" }}>{h.mgrRole === "DEPT_HEAD" ? "부서장" : "팀장"}</span>}
              <span className="chip">{h.evalType === "CONTRACT" ? "성과계약" : "근무성적"}</span>
            </div>
          </div>
          {/* 반기 선택 */}
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
            {halves.slice(0, 6).reverse().map((hh: any) => (
              <Link key={hh.id} href={`/staff/${id}?half=${hh.id}`} className="chip" style={{ cursor: "pointer", fontWeight: hh.id === half ? 700 : 500, background: hh.id === half ? "var(--accent-soft)" : "transparent", borderColor: hh.id === half ? "var(--accent)" : "var(--border-strong)", color: hh.id === half ? "var(--accent)" : "var(--text-2)" }}>
                {hh.year}-{hh.half}
              </Link>
            ))}
          </div>
        </div>
      </Reveal>

      {/* MVP ① 직원 본인 — 업무기록 작성 폼 (저장 즉시 아래 업무일지 반영) */}
      {isSelf && (
        <Reveal className="panel" style={{ padding: "1.5rem 1.6rem", margin: "22px 0", borderColor: "var(--accent)" }}>
          <WorklogForm personId={id} half={half} kpis={worklogKpis} deptCategories={deptCategories} members={worklogMembers} defaultDate={asOfISO()} />
        </Reveal>
      )}

      {/* 종합 게이지 + 내 위치(랭킹) */}
      <section style={{ display: "grid", gridTemplateColumns: "340px 1fr", gap: 20, margin: "26px 0", alignItems: "stretch" }}>
        <Reveal className="panel" style={{ padding: "1.4rem", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 6 }}>
          <ArcGauge value={ev.rawTotal} max={ev.scale} displayMax={ev.scale} color={gradeColor} grade={ev.rel} size={210} />
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: -2 }}>
            {ev.rel ? <GradeBadge grade={ev.rel} size="lg" /> : <GradeHidden size="lg" />}
            <div style={{ fontSize: "0.82rem", color: "var(--text-2)", lineHeight: 1.35 }}>
              {isFunc ? "기능직 200점" : "정기평가 90점"} 체계<br />강제배분 등급 <b>{ev.rel ?? "비공개"}</b> · 정규화 <span className="mono">{ev.comp}</span>/100
            </div>
          </div>
          <div style={{ display: "flex", gap: 24, marginTop: 12, borderTop: "1px solid var(--border)", paddingTop: 12, width: "100%", justifyContent: "center" }}>
            <div style={{ textAlign: "center" }}><div className="mono" style={{ fontSize: "1.4rem", fontWeight: 800 }}><CountUp value={Math.max(1, 100 - pctl.dept)} prefix="상위 " suffix="%" /></div><div style={{ fontSize: "0.7rem", color: "var(--muted)" }}>부서</div></div>
            <div style={{ textAlign: "center" }}><div className="mono" style={{ fontSize: "1.4rem", fontWeight: 800 }}><CountUp value={ev.mbo} suffix="%" /></div><div style={{ fontSize: "0.7rem", color: "var(--muted)" }}>MBO 달성률</div></div>
          </div>
        </Reveal>

        <Reveal className="panel" style={{ padding: "1.3rem 1.5rem" }} delay={0.08}>
          <RankWidget items={rankItems} scope1Label="부서" scope2Label="전체" />
        </Reveal>
      </section>

      {/* 반기별 추이 */}
      <Reveal className="panel" style={{ padding: "1.3rem 1.4rem", marginBottom: 22 }}>
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 210px", gap: 26, alignItems: "center" }}>
          <div style={{ minWidth: 0 }}>
            <div className="eyebrow">반기별 추이 · 연도 구분 · 최근 2개 반기 음영</div>
            <h2 style={{ fontSize: "1.1rem", margin: "4px 0 8px" }}>종합점수 변화</h2>
            <TrendChart data={trend.map((t: any) => ({ x: t.year, score: t.score, grade: t.grade }))} shade={2} />
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 18, borderLeft: "1px solid var(--border)", paddingLeft: 24 }}>
            {(() => {
              const last = trend[trend.length - 1], prev = trend[trend.length - 2];
              const peak = trend.reduce((m: any, t: any) => (t.score > m.score ? t : m), trend[0]);
              const d = prev ? +(last.score - prev.score).toFixed(1) : 0;
              return (<>
                <TrendStat label="최근 점수" value={`${last.score}`} sub={`${last.year} · ${last.grade}등급`} />
                <TrendStat label="전기 대비" value={<Delta value={d} />} sub={prev ? `${prev.score} → ${last.score}` : "기준반기"} />
                <TrendStat label="최고 점수" value={`${peak.score}`} sub={`${peak.year}`} />
              </>);
            })()}
          </div>
        </div>
      </Reveal>

      {/* 영역 프로파일 + 가·감점 — 한 줄 절반씩 (2열, 좁으면 세로 스택) */}
      <section className="split-2">
      <Reveal className="panel" style={{ padding: "1.4rem 1.5rem" }} delay={0.04}>
        <div className="eyebrow">{isFunc ? "기능직 역량 (200점 체계)" : "정기평가 5영역 (90점 체계)"}</div>
        <h2 style={{ fontSize: "1.15rem", margin: "4px 0 14px" }}>{isFunc ? "직무역량 영역 프로파일" : "근무실적·태도·역량·리더십·서비스"}</h2>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "16px 32px" }}>
          {areas.map((a: any) => {
            const meta = STAFF_AREA[a.area];
            const color = AREA_COLOR[a.area] ?? "var(--accent)";
            return (
              <div key={a.area}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 5 }}>
                  <span style={{ fontSize: "0.95rem", fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 7 }}>
                    <span style={{ width: 12, height: 12, borderRadius: 3, background: color, display: "inline-block" }} />{meta?.label ?? a.area}
                  </span>
                  <span style={{ fontSize: "0.8rem", color: "var(--muted)" }}>
                    <span className="mono" style={{ color: "var(--text)", fontWeight: 700 }}>{a.raw}</span><span style={{ color: "var(--border-strong)" }}> / {a.max}점</span> · <span className="mono" style={{ color: "var(--text-2)" }}>{Math.round(a.norm)}%</span>
                  </span>
                </div>
                <Meter value={a.norm} max={100} color={color} height={9} />
              </div>
            );
          })}
        </div>
      </Reveal>

      {/* 가·감점 · 조정 */}
      <Reveal className="panel" style={{ padding: "1.2rem 1.4rem" }} delay={0.06}>
        <div className="eyebrow">가·감점 · 조정</div>
        <h2 style={{ fontSize: "1.05rem", margin: "4px 0 12px" }}>공정성 장치</h2>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "10px 24px" }}>
          <KV label="가점 (부서·개인·포상)" value={`+${ev.gain?.toFixed(1) ?? 0}`} color="var(--ok)" />
          <KV label="징계 감점" value={ev.penalty ? `−${ev.penalty.toFixed(1)}` : "0"} color={ev.penalty ? "var(--bad)" : "var(--muted)"} />
          <KV label="부서 서비스성과" value={`${ev.service?.toFixed(1)} / 5`} />
          <KV label="조정계수 (관대화 완화)" value={`×${ev.adj}`} />
        </div>
        <p style={{ fontSize: "0.72rem", color: "var(--muted)", marginTop: 12 }}>극단값 5% 절사 + 평가집단별 조정계수 적용 (🟦확정 방식 · 🟨계수 가정)</p>
      </Reveal>
      </section>

      {/* 동료평가 360° (블라인드 다면평가) */}
      {fb.enabled && (
        <Reveal className="panel" style={{ padding: "1.4rem 1.5rem", marginBottom: 22, borderColor: "var(--area-I)" }} delay={0.04}>
          <FeedbackSection fb={fb} />
        </Reveal>
      )}

      {/* MBO 목표 */}
      <div id="mbo-goals" style={{ scrollMarginTop: 80 }} />
      <Reveal className="panel" style={{ padding: "1.4rem 1.5rem", marginBottom: 22 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 22 }}>
          <div><div className="eyebrow">🟩제안 · MBO 목표관리 · 부서 KPI 캐스케이딩</div>
            <h2 style={{ fontSize: "1.15rem", margin: "4px 0 0" }}>반기 목표 달성 현황</h2></div>
          <span className="mono chip">평균 달성률 {ev.mbo}%</span>
        </div>
        <StaffMbo goals={mbo} />
      </Reveal>

      {/* 반기 수행 업무 (자기작성 업무일지 · 카드) */}
      {worklog.length > 0 && (
        <Reveal className="panel" style={{ padding: "1.5rem 1.6rem", marginBottom: 20 }} delay={0.04}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: 8, marginBottom: 4 }}>
            <div>
              <div className="eyebrow">반기 수행 업무 · 자기작성 업무일지</div>
              <h2 style={{ fontSize: "1.15rem", margin: "4px 0 0" }}>{halfYear}-{half % 10} 반기 수행 업무</h2>
            </div>
            <span className="mono chip">수행 기간 · 책임자 · 수행자 · 증빙 · KPI</span>
          </div>
          <p style={{ fontSize: "0.74rem", color: "var(--muted)", margin: "6px 0 16px", lineHeight: 1.6 }}>선택 반기 동안 본인이 스스로 작성한 업무 실적을 카드로 나열합니다. 각 카드는 수행 기간·업무책임자(부서장/팀장)·업무수행자·증빙 문서·연결 KPI를 담고 있으며, 카드를 펼치면 자기작성 수행 내용 전문을 볼 수 있습니다.</p>
          <WorkCalendar items={worklog} year={halfYear} staffId={id} half={half} />
        </Reveal>
      )}

      {/* MVP ② 평가자 — 위 업무일지를 근거로 5영역 점수·코멘트 입력 */}
      {isEvaluator && (
        <Reveal className="panel" style={{ padding: "1.5rem 1.6rem", marginBottom: 20, borderColor: "var(--area-I)" }} delay={0.04}>
          <EvalForm evalId={ev.evalId} personId={id} areas={evalAreas} comment={ev.chairC ?? ""} transitions={evalTx} />
        </Reveal>
      )}

      {/* Stage2 리뷰어 — 개별 업무일지(실적) 반려(rejectActivity·사유코드) */}
      {isReviewer && claimItems.length > 0 && (
        <Reveal className="panel" style={{ padding: "1.4rem 1.6rem", marginBottom: 20, borderColor: "var(--warn)" }} delay={0.04}>
          <div className="eyebrow" style={{ color: "var(--warn)" }}>실적 검증 · 항목 반려</div>
          <h2 style={{ fontSize: "1.1rem", margin: "4px 0 6px" }}>업무일지 근거 반려</h2>
          <p style={{ fontSize: "0.74rem", color: "var(--muted)", margin: "0 0 14px", lineHeight: 1.6 }}>증빙 미비·중복·기간 불일치 등 근거가 부족한 개별 업무일지를 사유코드와 함께 반려합니다. 반려된 실적은 재작성·재제출 대상이 됩니다.</p>
          <ItemRejectList items={claimItems} />
        </Reveal>
      )}

      {/* 기타 실적 드릴다운 */}
      {acts.filter((a: any) => a.type !== "MBO" && a.type !== "SELF_REPORT").length > 0 && (
        <Reveal className="panel" style={{ padding: "1.5rem 1.6rem" }}>
          <div className="eyebrow">실적 상세 · 드릴다운</div>
          <h2 style={{ fontSize: "1.1rem", margin: "4px 0 16px" }}>교육·포상·혁신·서비스 평가</h2>
          <StaffActivities acts={acts.filter((a: any) => a.type !== "MBO" && a.type !== "SELF_REPORT")} />
        </Reveal>
      )}
    </main>
  );
}

function KV({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div>
      <div style={{ fontSize: "0.72rem", color: "var(--muted)" }}>{label}</div>
      <div className="mono" style={{ fontSize: "1.1rem", fontWeight: 700, color: color ?? "var(--text)" }}>{value}</div>
    </div>
  );
}

// 등급 미공개(확정·통지 전) 시 배지 자리에 표시하는 플레이스홀더.
function GradeHidden({ size = "md" }: { size?: "sm" | "md" | "lg" }) {
  const dim = size === "lg" ? "2.2rem" : size === "sm" ? "1.3rem" : "1.7rem";
  const fs = size === "lg" ? "1rem" : size === "sm" ? "0.62rem" : "0.85rem";
  return (
    <span className="mono" aria-label="등급 비공개 (확정 전)" title="확정 전 · 등급 비공개"
      style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: dim, height: dim, borderRadius: 6, fontWeight: 700, fontSize: fs, color: "var(--muted)", background: "var(--surface-2)", border: "1px dashed var(--border-strong)" }}>
      –
    </span>
  );
}

function TrendStat({ label, value, sub }: { label: string; value: React.ReactNode; sub?: string }) {
  return (
    <div>
      <div className="eyebrow" style={{ fontSize: "0.64rem", marginBottom: 3 }}>{label}</div>
      <div className="mono" style={{ fontSize: "2rem", fontWeight: 800, lineHeight: 1.05, letterSpacing: "-0.01em" }}>{value}</div>
      {sub && <div style={{ fontSize: "0.8rem", color: "var(--text-2)", marginTop: 3 }}>{sub}</div>}
    </div>
  );
}

function Denied({ reason, title }: { reason?: string; title?: string }) {
  return (
    <main className="wrap" style={{ padding: "4rem 0" }}>
      <div className="panel" style={{ padding: "3rem", textAlign: "center", maxWidth: 560, margin: "0 auto" }}>
        <div style={{ fontSize: "2rem" }}>{title ? "🔎" : "🔒"}</div>
        <h1 style={{ fontSize: "1.3rem", margin: "12px 0 6px" }}>{title ?? "접근 권한이 없습니다"}</h1>
        <p style={{ color: "var(--muted)", fontSize: "0.85rem" }}>{reason ?? "현재 역할의 접근 범위를 벗어났습니다."}</p>
        <Link href="/units" className="chip" style={{ marginTop: 16, display: "inline-flex", cursor: "pointer" }}>부서 KPI로 이동</Link>
      </div>
    </main>
  );
}
