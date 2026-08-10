"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { mutatePerformanceAdmin } from "@/lib/admin/actions";
import type {
  DemoEvaluationGroup,
  DemoInclusionStatus,
  DemoSizeBandCode,
  LegalEmployerCode,
  OrgReviewStatus,
  OrgScopeStatus,
  PerformanceAdminCommand,
  PerformanceAdminData,
} from "@/lib/admin/performance";

type Tab = "PLAN" | "KPI" | "ORG" | "DEMO" | "MAP" | "ASSIGNEE" | "REWARD";

const TAB_LABEL: Record<Tab, string> = {
  PLAN: "발전계획",
  KPI: "KPI",
  ORG: "공식 조직원장",
  DEMO: "DEMO 인력설계",
  MAP: "부서 매핑",
  ASSIGNEE: "실행 담당자",
  REWARD: "성과보상",
};

const RESPONSIBILITY_LABEL: Record<string, string> = {
  RELATED: "관련(원문)", OWNER: "주관", CO_OWNER: "공동주관", CONTRIBUTOR: "협업", SUPPORT: "지원", REVIEWER: "검토",
};

function value(fd: FormData, key: string): string { return String(fd.get(key) ?? "").trim(); }
function numberValue(fd: FormData, key: string): number { return Number(value(fd, key)); }
function optionalNumber(fd: FormData, key: string): number | null {
  const v = value(fd, key);
  return v === "" ? null : Number(v);
}
function krw(v: number): string { return `${Number(v).toLocaleString("ko-KR")}원`; }

function Field({ label, children, wide }: { label: string; children: React.ReactNode; wide?: boolean }) {
  return <label className={`admin-field ${wide ? "admin-field-wide" : ""}`}><span>{label}</span>{children}</label>;
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="admin-empty">{children}</div>;
}

export function PerformanceAdmin({ data }: { data: PerformanceAdminData }) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("PLAN");
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, startTransition] = useTransition();

  const run = (command: PerformanceAdminCommand) => {
    setNotice(null);
    startTransition(async () => {
      const result = await mutatePerformanceAdmin(command);
      setNotice({ ok: result.ok, text: result.message });
      if (result.ok) router.refresh();
    });
  };

  const executionTasks = data.items.filter((i: any) => i.kind === "EXECUTION_TASK");
  const coreTasks = data.items.filter((i: any) => i.kind === "CORE_TASK" && i.isActive);
  const activeMaps = data.maps.filter((m: any) => m.isActive && m.targetType === "ORG");
  const q = search.trim().toLowerCase();
  const matches = (...parts: unknown[]) => !q || parts.some((p) => String(p ?? "").toLowerCase().includes(q));

  return (
    <>
      <div className="admin-tabs" role="tablist" aria-label="성과설계 관리자 영역">
        {(Object.keys(TAB_LABEL) as Tab[]).map((key) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key}
            className={tab === key ? "is-active" : ""} onClick={() => { setTab(key); setSearch(""); }}>
            {TAB_LABEL[key]}
          </button>
        ))}
      </div>

      <div className="admin-toolbar">
        <div>
          <span className="eyebrow">현재 작업영역</span>
          <strong>{TAB_LABEL[tab]}</strong>
        </div>
        <label className="admin-search"><span className="sr-only">목록 검색</span><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={tab === "ORG" ? "deptCd·원문명·정규명·메모 검색" : tab === "DEMO" ? "deptCd·원문명·후보근거·가정메모 검색" : "코드·이름·부서 검색"} /></label>
      </div>

      {notice && <div className={`admin-notice ${notice.ok ? "is-ok" : "is-error"}`} role="status">{notice.text}</div>}
      {pending && <div className="admin-saving" aria-live="polite">변경사항을 검증하고 감사원장에 기록하는 중…</div>}

      {tab === "PLAN" && (
        <section className="admin-section" aria-labelledby="plan-title">
          <div className="admin-section-head">
            <div><span className="eyebrow">공식 원본 + 운영 매핑 초안</span><h2 id="plan-title">발전계획 실행과제</h2></div>
            <span className="admin-source-chip">PDF {data.plan?.version_label} · SHA 검증</span>
          </div>
          <div className="admin-callout">
            공식 문서의 4대 전략·10대 핵심과제·40개 실행과제를 기준선으로 보존합니다. 이 화면의 수정은 원문을 덮어쓰는 것이 아니라 운영용 초안 버전을 변경합니다.
          </div>

          <form className="admin-form-card" onSubmit={(e) => {
            e.preventDefault(); const fd = new FormData(e.currentTarget);
            run({ type: "CREATE_ITEM", planId: data.plan.plan_id, parentItemId: numberValue(fd, "parent"), itemKind: "EXECUTION_TASK", code: value(fd, "code"), name: value(fd, "name"), sourcePage: optionalNumber(fd, "page") });
            e.currentTarget.reset();
          }}>
            <div className="admin-form-title">실행과제 추가</div>
            <div className="admin-form-grid">
              <Field label="상위 핵심과제"><select name="parent" required>{coreTasks.map((i: any) => <option key={i.id} value={i.id}>{i.code} · {i.name}</option>)}</select></Field>
              <Field label="코드"><input name="code" required placeholder="예: 9-6" /></Field>
              <Field label="과제명" wide><input name="name" required placeholder="실행과제명" /></Field>
              <Field label="원문 페이지"><input name="page" type="number" min="1" /></Field>
              <button className="admin-primary" type="submit" disabled={pending}>추가</button>
            </div>
          </form>

          <div className="admin-list">
            {executionTasks.filter((i: any) => matches(i.code, i.name, i.parentName)).map((item: any) => (
              <form key={item.id} className={`admin-row ${item.isActive ? "" : "is-inactive"}`} onSubmit={(e) => {
                e.preventDefault(); const fd = new FormData(e.currentTarget);
                run({ type: "UPDATE_ITEM", id: item.id, rowVersion: item.rowVersion, code: value(fd, "code"), name: value(fd, "name"), sourcePage: optionalNumber(fd, "page") });
              }}>
                <div className="admin-row-meta"><span className="admin-code">{item.parentCode}</span><small>{item.parentName}</small></div>
                <input name="code" defaultValue={item.code} aria-label="과제 코드" />
                <input name="name" defaultValue={item.name} aria-label="과제명" />
                <input name="page" type="number" min="1" defaultValue={item.sourcePage ?? ""} aria-label="원문 페이지" />
                <div className="admin-row-actions">
                  <button type="submit" disabled={pending || !item.isActive}>저장</button>
                  <button type="button" className="is-danger" disabled={pending} onClick={() => run({ type: "SET_ITEM_ACTIVE", id: item.id, rowVersion: item.rowVersion, active: !Boolean(item.isActive) })}>{item.isActive ? "비활성" : "복원"}</button>
                </div>
              </form>
            ))}
          </div>
        </section>
      )}

      {tab === "KPI" && (
        <section className="admin-section" aria-labelledby="kpi-title">
          <div className="admin-section-head"><div><span className="eyebrow">공식 KPI와 부서 선행 KPI 분리</span><h2 id="kpi-title">KPI registry</h2></div><span className="admin-source-chip">공식 {data.counts.officialKpis}개</span></div>
          <div className="admin-callout">대학 결과 KPI를 개인점수로 직접 내리지 않습니다. 부서가 통제 가능한 선행 KPI와 개인 기여목표는 별도 수준으로 등록합니다.</div>
          <form className="admin-form-card" onSubmit={(e) => {
            e.preventDefault(); const fd = new FormData(e.currentTarget); const item = value(fd, "item");
            run({ type: "CREATE_KPI", planId: data.plan.plan_id, itemId: item ? Number(item) : null, code: value(fd, "code"), name: value(fd, "name"), level: value(fd, "level") as any, unit: value(fd, "unit"), direction: value(fd, "direction") as any, official: false });
            e.currentTarget.reset();
          }}>
            <div className="admin-form-title">KPI 추가</div>
            <div className="admin-form-grid">
              <Field label="연결 과제"><select name="item"><option value="">미지정</option>{data.items.filter((i: any) => i.isActive).map((i: any) => <option key={i.id} value={i.id}>{i.code} · {i.name}</option>)}</select></Field>
              <Field label="KPI 코드"><input name="code" required placeholder="D-9-1-01" /></Field>
              <Field label="KPI 명" wide><input name="name" required /></Field>
              <Field label="수준"><select name="level" defaultValue="DEPARTMENT"><option value="UNIVERSITY">대학</option><option value="DEPARTMENT">부서</option><option value="INDIVIDUAL">개인</option></select></Field>
              <Field label="방향"><select name="direction" defaultValue="UP"><option value="UP">높을수록 우수</option><option value="DOWN">낮을수록 우수</option><option value="TARGET">목표 일치</option><option value="RANGE">범위 충족</option></select></Field>
              <Field label="단위"><input name="unit" placeholder="%, 건, 명" /></Field>
              <button className="admin-primary" type="submit" disabled={pending}>추가</button>
            </div>
          </form>
          <div className="admin-list">
            {data.kpis.filter((k: any) => matches(k.code, k.name, k.itemCode, k.itemName)).map((kpi: any) => (
              <form key={kpi.id} className={`admin-row admin-row-kpi ${kpi.isActive ? "" : "is-inactive"}`} onSubmit={(e) => {
                e.preventDefault(); const fd = new FormData(e.currentTarget);
                run({ type: "UPDATE_KPI", id: kpi.id, rowVersion: kpi.rowVersion, itemId: optionalNumber(fd, "item"), code: value(fd, "code"), name: value(fd, "name"), level: value(fd, "level") as any, unit: value(fd, "unit"), direction: value(fd, "direction") as any });
              }}>
                <div className="admin-row-meta">{kpi.isOfficial ? <span className="admin-badge is-official">공식</span> : <span className="admin-badge">운영</span>}<small>{kpi.itemCode || "미연결"}</small></div>
                <input name="code" defaultValue={kpi.code} aria-label="KPI 코드" />
                <input name="name" defaultValue={kpi.name} aria-label="KPI 명" />
                <select name="item" defaultValue={kpi.itemId ?? ""} aria-label="연결 과제"><option value="">미지정</option>{data.items.filter((i: any) => i.isActive).map((i: any) => <option key={i.id} value={i.id}>{i.code}</option>)}</select>
                <select name="level" defaultValue={kpi.level} aria-label="KPI 수준"><option value="UNIVERSITY">대학</option><option value="DEPARTMENT">부서</option><option value="INDIVIDUAL">개인</option></select>
                <select name="direction" defaultValue={kpi.direction} aria-label="방향"><option value="UP">↑</option><option value="DOWN">↓</option><option value="TARGET">목표</option><option value="RANGE">범위</option></select>
                <input name="unit" defaultValue={kpi.unit ?? ""} placeholder="단위" aria-label="단위" />
                <div className="admin-row-actions"><button type="submit" disabled={pending || !kpi.isActive}>저장</button><button type="button" className="is-danger" disabled={pending} onClick={() => run({ type: "SET_KPI_ACTIVE", id: kpi.id, rowVersion: kpi.rowVersion, active: !Boolean(kpi.isActive) })}>{kpi.isActive ? "비활성" : "복원"}</button></div>
              </form>
            ))}
          </div>
          <div className="admin-subsection">
            <div className="admin-subsection-head"><div><span className="eyebrow">공식 p60~61 · 90개 기준값</span><h3>2025~2029 연도목표</h3></div><span className="admin-source-chip">방향은 원문 미기재 · 제안값</span></div>
            <div className="admin-table-scroll"><table className="admin-table admin-target-table"><thead><tr><th>KPI</th><th>단위</th>{[2025, 2026, 2027, 2028, 2029].map((y) => <th key={y}>{y}</th>)}<th>상태</th><th>작업</th></tr></thead><tbody>
              {data.kpis.filter((k: any) => k.isOfficial && matches(k.code, k.name)).map((kpi: any) => {
                const byYear = new Map(kpi.targets.map((t: any) => [t.year, t]));
                return <tr key={`target-${kpi.id}`}><td><strong>{kpi.name}</strong><small className="admin-cell-note">{kpi.code} · {kpi.direction === "DOWN" ? "낮을수록 우수(제안)" : "높을수록 우수(제안)"}</small></td><td>{kpi.unit ?? "원문 공란"}</td>{[2025, 2026, 2027, 2028, 2029].map((y) => <td key={y}><input id={`target-${kpi.id}-${y}`} type="number" step="any" defaultValue={(byYear.get(y) as any)?.value ?? ""} aria-label={`${kpi.name} ${y} 목표`} /></td>)}<td>{kpi.targets.some((t: any) => t.status === "DRAFT") ? "운영 초안" : "공식 원문"}</td><td><button type="button" disabled={pending} onClick={() => run({ type: "UPDATE_KPI_TARGETS", id: kpi.id, rowVersion: kpi.rowVersion, targets: [2025, 2026, 2027, 2028, 2029].map((year) => ({ year, value: Number((document.getElementById(`target-${kpi.id}-${year}`) as HTMLInputElement).value) })) })}>목표 저장</button></td></tr>;
              })}
            </tbody></table></div>
          </div>
        </section>
      )}

      {tab === "MAP" && (
        <section className="admin-section" aria-labelledby="map-title">
          <div className="admin-section-head"><div><span className="eyebrow">원문 관련부서 → 실제 조직 FK</span><h2 id="map-title">부서 매핑</h2></div><span className={`admin-source-chip ${data.counts.unresolvedMaps ? "is-warn" : ""}`}>미해소 {data.counts.unresolvedMaps}건</span></div>
          <div className="admin-callout">원문은 관련부서만 제시합니다. 실제 운영 전 주관·공동주관·협업·지원 역할을 확정하세요. 이름이 비슷하다는 이유로 자동 연결하지 않습니다.</div>
          <form className="admin-form-card" onSubmit={(e) => {
            e.preventDefault(); const fd = new FormData(e.currentTarget); const target = value(fd, "target"); const [kind, id] = target.split(":");
            run({ type: "CREATE_ORG_MAP", itemId: kind === "I" ? Number(id) : null, kpiId: kind === "K" ? Number(id) : null, orgId: numberValue(fd, "org"), responsibility: value(fd, "role") as any, weight: optionalNumber(fd, "weight"), sourceNote: "관리자 수동 추가" });
          }}>
            <div className="admin-form-title">부서 매핑 추가</div>
            <div className="admin-form-grid">
              <Field label="과제/KPI" wide><select name="target" required><optgroup label="실행과제">{executionTasks.filter((i: any) => i.isActive).map((i: any) => <option key={`I:${i.id}`} value={`I:${i.id}`}>{i.code} · {i.name}</option>)}</optgroup><optgroup label="KPI">{data.kpis.filter((k: any) => k.isActive).map((k: any) => <option key={`K:${k.id}`} value={`K:${k.id}`}>{k.code} · {k.name}</option>)}</optgroup></select></Field>
              <Field label="실제 부서"><select name="org" required>{data.orgs.map((o: any) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></Field>
              <Field label="책임"><select name="role" defaultValue="OWNER">{Object.entries(RESPONSIBILITY_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
              <Field label="기여가중치"><input name="weight" type="number" min="0" max="100" step="0.1" placeholder="선택" /></Field>
              <button className="admin-primary" type="submit" disabled={pending}>추가</button>
            </div>
          </form>
          <div className="admin-list">
            {data.maps.filter((m: any) => matches(m.itemCode, m.itemName, m.kpiCode, m.kpiName, m.targetLabel, m.orgName)).map((map: any) => {
              const isSourceScope = map.targetType === "ORG_GROUP" || map.targetType === "ALL_ORGS";
              return (
              <form key={map.id} className={`admin-row admin-row-map ${map.isActive ? "" : "is-inactive"}`} onSubmit={(e) => {
                e.preventDefault(); const fd = new FormData(e.currentTarget);
                if (isSourceScope) return;
                run({ type: "UPDATE_ORG_MAP", id: map.id, rowVersion: map.rowVersion, orgId: numberValue(fd, "org"), responsibility: value(fd, "role") as any, weight: optionalNumber(fd, "weight") });
              }}>
                <div className="admin-row-meta"><span className="admin-code">{map.itemCode || map.kpiCode}</span><small>{map.itemName || map.kpiName}</small></div>
                <div className="admin-original-label"><span>{map.targetLabel}</span><small>{map.targetType === "ORG" ? "조직 연결됨" : map.targetType === "ALL_ORGS" ? "전체부서 범위" : map.targetType === "ORG_GROUP" ? "조직집합 검수 필요" : "미해소 원문명"}</small></div>
                <select name="org" defaultValue={map.orgId ?? ""} aria-label="실제 부서" disabled={isSourceScope}><option value="" disabled>{isSourceScope ? "범위 원문 보존" : "실제 부서 선택"}</option>{data.orgs.map((o: any) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
                <select name="role" defaultValue={map.responsibility} aria-label="책임유형" disabled={isSourceScope}>{Object.entries(RESPONSIBILITY_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
                <input name="weight" type="number" min="0" max="100" step="0.1" defaultValue={map.weight ?? ""} placeholder="가중치" aria-label="기여가중치" disabled={isSourceScope} />
                <span className="admin-badge">담당 {map.assignmentCount}</span>
                <div className="admin-row-actions"><button type="submit" disabled={pending || !map.isActive || isSourceScope}>{isSourceScope ? "범위 보존" : "확정"}</button><button type="button" className="is-danger" disabled={pending} onClick={() => run({ type: "SET_ORG_MAP_ACTIVE", id: map.id, rowVersion: map.rowVersion, active: !Boolean(map.isActive) })}>{map.isActive ? "비활성" : "복원"}</button></div>
              </form>
              );
            })}
          </div>
        </section>
      )}

      {tab === "ASSIGNEE" && (
        <section className="admin-section" aria-labelledby="assignee-title">
          <div className="admin-section-head"><div><span className="eyebrow">실제 수행 책임 원장</span><h2 id="assignee-title">실행 담당자 배정</h2></div><span className="admin-source-chip">활성 {data.assignments.filter((a: any) => a.status === "ACTIVE").length}명</span></div>
          <div className="admin-callout">부서 매핑을 실제 조직으로 먼저 확정한 뒤 수행자를 지정합니다. 배정 당시 소속을 스냅샷으로 남겨 전보 후에도 과거 책임이 바뀌지 않습니다.</div>
          <form className="admin-form-card" onSubmit={(e) => {
            e.preventDefault(); const fd = new FormData(e.currentTarget);
            run({ type: "CREATE_ASSIGNMENT", mapId: numberValue(fd, "map"), personId: numberValue(fd, "person"), assignmentRole: value(fd, "role") as any, allocationPct: optionalNumber(fd, "allocation"), validFrom: value(fd, "from") });
          }}>
            <div className="admin-form-title">실행 담당자 추가</div>
            <div className="admin-form-grid">
              <Field label="확정 부서매핑" wide><select name="map" required>{activeMaps.map((m: any) => <option key={m.id} value={m.id}>{m.itemCode || m.kpiCode} · {m.orgName} · {RESPONSIBILITY_LABEL[m.responsibility]}</option>)}</select></Field>
              <Field label="직원"><select name="person" required>{data.people.map((p: any) => <option key={p.id} value={p.id}>{p.orgName} · {p.name} {p.jobGrade}</option>)}</select></Field>
              <Field label="수행역할"><select name="role" defaultValue="EXECUTOR"><option value="OWNER">책임자</option><option value="EXECUTOR">수행자</option><option value="REVIEWER">검토자</option></select></Field>
              <Field label="투입률"><input name="allocation" type="number" min="0" max="100" step="0.1" placeholder="선택" /></Field>
              <Field label="시작일"><input name="from" type="date" defaultValue={data.asOfDate} required /></Field>
              <button className="admin-primary" type="submit" disabled={pending || activeMaps.length === 0}>배정</button>
            </div>
          </form>
          <div className="admin-list">
            {data.assignments.filter((a: any) => matches(a.targetCode, a.targetName, a.personName, a.orgName)).map((a: any) => (
              <div key={a.id} className={`admin-row admin-row-assignee ${a.status === "ACTIVE" ? "" : "is-inactive"}`}>
                <div className="admin-row-meta"><span className="admin-code">{a.targetCode}</span><small>{a.targetName}</small></div>
                <strong>{a.personName}</strong><span>{a.orgName}</span><span className="admin-badge">{a.assignmentRole}</span><span>{a.allocationPct == null ? "투입률 미정" : `${a.allocationPct}%`}</span><span>{a.validFrom} ~ {a.validTo ?? "진행중"}</span>
                {a.status === "ACTIVE" && <button type="button" className="admin-inline-danger" disabled={pending} onClick={() => { const to = window.prompt("종료일(YYYY-MM-DD)", data.asOfDate); if (to) run({ type: "END_ASSIGNMENT", id: a.id, rowVersion: a.rowVersion, validTo: to }); }}>종료</button>}
              </div>
            ))}
            {data.assignments.length === 0 && <Empty>아직 실제 수행자 배정이 없습니다. 부서 매핑을 확정한 뒤 담당자를 지정하세요.</Empty>}
          </div>
        </section>
      )}

      {tab === "ORG" && <OrgRegistryAdmin data={data} pending={pending} run={run} matches={matches} query={q} />}

      {tab === "DEMO" && <DemoStaffingAdmin data={data} pending={pending} run={run} matches={matches} query={q} />}

      {tab === "REWARD" && <RewardAdmin data={data} pending={pending} run={run} matches={matches} />}
    </>
  );
}

const DEMO_INCLUSION_LABEL: Record<DemoInclusionStatus, string> = {
  INCLUDED: "DEMO 포함",
  EXCLUDED: "DEMO 제외",
};

const DEMO_GROUP_LABEL: Record<DemoEvaluationGroup, string> = {
  DEMO_CENTRAL: "중앙행정",
  DEMO_ACADEMIC_ADMIN: "단과대행정",
  DEMO_GRADUATE_ADMIN: "대학원행정",
  DEMO_AFFILIATE_FACILITY: "부속·시설",
  DEMO_NOT_EVALUATED: "평가 안 함",
};

const DEMO_CANDIDATE_LABEL: Record<string, string> = {
  PRIMARY: "우선 후보",
  REVIEW_REQUIRED: "경계 검토",
  CONTAINER_LOCATION: "컨테이너·장소",
  DEFAULT_EXCLUDED: "기본 제외",
};

const DEMO_ROLE_LABEL: Record<string, string> = {
  UNIT_LEAD: "부서 책임자",
  SENIOR: "선임 직원",
  STAFF: "일반 실무자",
  FUNCTIONAL: "기능직 샘플",
  NEW_HIRE: "신규 직원 샘플",
};

type DemoFilter = "ALL" | DemoInclusionStatus | "PRIMARY" | "REVIEW_REQUIRED";

function DemoPlanRow({ plan, bands, scenario, pending, run }: { plan: any; bands: any[]; scenario: any; pending: boolean; run: (cmd: PerformanceAdminCommand) => void }) {
  const [inclusionStatus, setInclusionStatus] = useState<DemoInclusionStatus>(plan.inclusionStatus);
  const [sizeBandCode, setSizeBandCode] = useState<DemoSizeBandCode | null>(plan.sizeBandCode ?? null);
  const [headcountAdjustment, setHeadcountAdjustment] = useState(Number(plan.headcountAdjustment ?? 0));
  const [evaluationGroup, setEvaluationGroup] = useState<DemoEvaluationGroup>(plan.evaluationGroup);
  const [assumptionNote, setAssumptionNote] = useState(plan.assumptionNote ?? "");
  const band = bands.find((item) => item.code === sizeBandCode) ?? null;
  const plannedHeadcount = inclusionStatus === "INCLUDED" && band ? band.baseHeadcount + headcountAdjustment : 0;
  const officialConflict = inclusionStatus === "INCLUDED" && (plan.officialReviewStatus === "ALIAS" || plan.officialReviewStatus === "EXCLUDE");
  const invalidReason = inclusionStatus === "INCLUDED" && !band
    ? "DEMO 포함 조직은 규모밴드를 선택하세요."
    : inclusionStatus === "INCLUDED" && !assumptionNote.trim()
      ? "DEMO 포함 근거를 입력하세요."
      : inclusionStatus === "INCLUDED" && evaluationGroup === "DEMO_NOT_EVALUATED"
        ? "DEMO 포함 조직은 평가그룹을 선택하세요."
        : band && (headcountAdjustment < band.minAdjustment || headcountAdjustment > band.maxAdjustment)
          ? `가감은 ${band.minAdjustment}~${band.maxAdjustment} 범위여야 합니다.`
          : officialConflict
            ? "공식 검수에서 별칭·제외로 분류된 원문은 DEMO에 포함할 수 없습니다."
            : "";
  const editable = scenario.status === "DRAFT";

  const changeInclusion = (next: DemoInclusionStatus) => {
    setInclusionStatus(next);
    if (next === "EXCLUDED") {
      setSizeBandCode(null);
      setHeadcountAdjustment(0);
      setEvaluationGroup("DEMO_NOT_EVALUATED");
    }
  };
  const changeBand = (next: DemoSizeBandCode | null) => {
    setSizeBandCode(next);
    const selected = bands.find((item) => item.code === next);
    if (selected) setHeadcountAdjustment(Math.max(selected.minAdjustment, Math.min(selected.maxAdjustment, headcountAdjustment)));
  };

  return (
    <tr className={plan.candidateClass === "REVIEW_REQUIRED" ? "is-demo-review" : ""}>
      <td className="admin-org-source"><span className="admin-code">{plan.sourceNodeKey}</span><strong>{plan.rawName}</strong>{plan.detailUrl && <a href={plan.detailUrl} target="_blank" rel="noreferrer">공식 상세 ↗</a>}</td>
      <td><span className={`admin-badge demo-candidate-${String(plan.candidateClass).toLowerCase()}`}>{DEMO_CANDIDATE_LABEL[plan.candidateClass] ?? plan.candidateClass}</span><small className="admin-cell-note">{plan.candidateReason}</small></td>
      <td><span className="admin-badge">공식 {ORG_REVIEW_LABEL[plan.officialReviewStatus as OrgReviewStatus] ?? plan.officialReviewStatus}</span><small className="admin-cell-note">{plan.sourceReviewStatus !== plan.officialReviewStatus || plan.sourceReviewRowVersion !== plan.currentSourceReviewRowVersion ? "공식 검수 변경감지 · 저장 시 기준 갱신" : "4개 공식 범위는 변경하지 않음"}</small></td>
      <td><select aria-label={`${plan.rawName} DEMO 포함여부`} value={inclusionStatus} disabled={!editable} onChange={(e) => changeInclusion(e.target.value as DemoInclusionStatus)}>{(Object.keys(DEMO_INCLUSION_LABEL) as DemoInclusionStatus[]).map((key) => <option key={key} value={key}>{DEMO_INCLUSION_LABEL[key]}</option>)}</select></td>
      <td><select aria-label={`${plan.rawName} DEMO 규모밴드`} value={sizeBandCode ?? ""} disabled={!editable || inclusionStatus === "EXCLUDED"} onChange={(e) => changeBand(e.target.value ? e.target.value as DemoSizeBandCode : null)}><option value="">미지정</option>{bands.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}</select></td>
      <td className="mono">{band?.baseHeadcount ?? 0}</td>
      <td><input aria-label={`${plan.rawName} DEMO 인원 가감`} type="number" value={headcountAdjustment} min={band?.minAdjustment ?? 0} max={band?.maxAdjustment ?? 0} disabled={!editable || inclusionStatus === "EXCLUDED" || !band} onChange={(e) => setHeadcountAdjustment(Number(e.target.value))} /></td>
      <td><strong className="mono">{plannedHeadcount}</strong><small className="admin-cell-note">가상 생성인원</small></td>
      <td><select aria-label={`${plan.rawName} DEMO 평가그룹`} value={evaluationGroup} disabled={!editable || inclusionStatus === "EXCLUDED"} onChange={(e) => setEvaluationGroup(e.target.value as DemoEvaluationGroup)}>{(Object.keys(DEMO_GROUP_LABEL) as DemoEvaluationGroup[]).map((key) => <option key={key} value={key}>{DEMO_GROUP_LABEL[key]}</option>)}</select></td>
      <td><input aria-label={`${plan.rawName} DEMO 가정근거`} value={assumptionNote} disabled={!editable} onChange={(e) => setAssumptionNote(e.target.value)} placeholder="실제 인원 추정이 아닌 DEMO 근거" /></td>
      <td><button className="admin-demo-save" type="button" disabled={pending || !editable || Boolean(invalidReason)} title={invalidReason || "DEMO 초안 저장"} onClick={() => run({ type: "UPDATE_DEMO_ORG_PLAN", id: plan.id, rowVersion: plan.rowVersion, scenarioRowVersion: scenario.rowVersion, scenarioInputChecksum: scenario.inputChecksum ?? null, inclusionStatus, sizeBandCode, headcountAdjustment, evaluationGroup, assumptionNote })}>저장</button></td>
    </tr>
  );
}

function DemoStaffingAdmin({ data, pending, run, matches, query }: { data: PerformanceAdminData; pending: boolean; run: (cmd: PerformanceAdminCommand) => void; matches: (...parts: unknown[]) => boolean; query: string }) {
  const demo: any = data.demoStaffing;
  const [filter, setFilter] = useState<DemoFilter>("ALL");
  const [limit, setLimit] = useState(60);
  const plans = demo.plans as any[];
  const filtered = useMemo(() => plans.filter((plan) => {
    const filterMatch = filter === "ALL" || plan.inclusionStatus === filter || plan.candidateClass === filter;
    return filterMatch && matches(plan.sourceNodeKey, plan.rawName, plan.candidateClass, plan.candidateReason, plan.evaluationGroup, plan.assumptionNote);
  }), [filter, matches, plans]);
  const visible = useMemo(() => filtered.slice(0, limit), [filtered, limit]);
  useEffect(() => setLimit(60), [filter, query]);
  if (!demo.available) return <Empty>DEMO 인력설계 schema 013을 적용한 뒤 사용할 수 있습니다.</Empty>;
  if (!demo.scenario) return <Empty><code>DEMO_ORG_2026_H2_V1</code> 기본 시나리오가 없습니다.</Empty>;

  const counts = demo.counts;
  const summary: Array<{ key?: DemoFilter; label: string; value: number; note: string; warn?: boolean }> = [
    { key: "ALL", label: "공식 raw 참조", value: counts.rawTotal, note: `공식 원장 변경 ${counts.officialRegistryWrites}` },
    { key: "INCLUDED", label: "DEMO 포함", value: counts.included, note: "가상 평가부서 후보" },
    { key: "PRIMARY", label: "우선 후보", value: counts.primary, note: "내부확인 필요" },
    { key: "REVIEW_REQUIRED", label: "경계 검토", value: counts.reviewRequired, note: "우선 검수", warn: true },
    { key: "EXCLUDED", label: "DEMO 제외", value: counts.excluded, note: "가상 인원 0" },
    { label: "계획 가상인원", value: counts.plannedHeadcount, note: "실제 직원 수 아님" },
    { label: "실제 투영", value: counts.actualProjection, note: "dim_person 미생성" },
  ];
  const scenarioEditable = demo.scenario.status === "DRAFT";

  return (
    <section className="admin-section admin-demo-section" aria-labelledby="demo-staffing-title">
      <div className="admin-section-head"><div><span className="eyebrow">DEMO_ASSUMPTION · 공식 원장과 분리</span><h2 id="demo-staffing-title">DEMO 평가부서·가상인원 설계</h2></div><span className={`admin-source-chip ${scenarioEditable ? "is-demo" : "is-warn"}`}>{demo.scenario.code} · {demo.scenario.status}</span></div>
      <div className="admin-demo-warning"><strong>가상 데이터 전용 화면입니다.</strong><span>DEMO 포함·규모·인원은 실제 조직·실제 직원 수가 아니며, 공식 검수상태·4개 공식 범위·정본·crosswalk를 변경하지 않습니다. 잠금·생성·활성화는 이 단계에서 제공하지 않습니다.</span></div>
      <div className="admin-demo-legacy"><div><span>보존 기준선</span><strong>LEGACY_SYNTHETIC_2026</strong></div><div><span>합성 부서</span><strong>{demo.legacy.orgCount}</strong></div><div><span>가상 직원</span><strong>{demo.legacy.personCount}</strong></div><small>기존 25개 부서·100명은 삭제·수정·자동 전환하지 않습니다.</small></div>
      <div className="admin-demo-summary" aria-label="DEMO 인력설계 요약">{summary.map((item) => item.key ? <button key={item.label} type="button" className={`${filter === item.key ? "is-active" : ""} ${item.warn ? "is-warn" : ""}`} onClick={() => setFilter(item.key!)}><span>{item.label}</span><strong>{item.value}</strong><small>{item.note}</small></button> : <div key={item.label}><span>{item.label}</span><strong>{item.value}</strong><small>{item.note}</small></div>)}</div>
      <div className="admin-demo-bands">{demo.sizeBands.map((band: any) => <span key={band.code}><strong>{band.label}</strong> 기준 {band.baseHeadcount} · {band.minHeadcount}~{band.maxHeadcount}명 · 부서 {counts.byBand[band.code] ?? 0}</span>)}</div>
      <div className="admin-org-result-line"><span>표시 {visible.length} / 검색결과 {filtered.length} / 전체 {plans.length}</span><small>입력 checksum {demo.scenario.inputChecksum?.slice(0, 12) ?? "재계산 필요"} · preview {demo.scenario.previewChecksum ? `계산 ${demo.scenario.previewedAt ?? "완료"}` : "실시간 미리보기·checksum 미확정"}</small></div>
      <div className="admin-table-scroll admin-demo-table-scroll"><table className="admin-table admin-demo-table"><thead><tr><th>공식 원문</th><th>후보근거</th><th>공식검수</th><th>DEMO 포함여부</th><th>규모밴드</th><th>기본</th><th>가감</th><th>최종</th><th>평가그룹</th><th>DEMO 가정근거</th><th>작업</th></tr></thead><tbody>{visible.map((plan) => <DemoPlanRow key={`${plan.id}:${plan.rowVersion}`} plan={plan} bands={demo.sizeBands} scenario={demo.scenario} pending={pending} run={run} />)}</tbody></table></div>
      {filtered.length === 0 && <Empty>현재 필터와 검색어에 해당하는 DEMO 조직계획이 없습니다.</Empty>}
      {visible.length < filtered.length && <div className="admin-org-load-more"><small>현재 {visible.length}개를 렌더링했습니다.</small><button type="button" onClick={() => setLimit((current) => Math.min(current + 60, filtered.length))}>다음 {Math.min(60, filtered.length - visible.length)}개 더보기</button></div>}

      <div className="admin-subsection"><div className="admin-subsection-head"><div><span className="eyebrow">READ-ONLY PREVIEW · 실제 투영 0</span><h3>가상인력 역할 구성 미리보기</h3></div><span className="admin-source-chip is-demo">계획 {counts.plannedHeadcount} · 실제 {counts.actualProjection}</span></div>
        <div className="admin-demo-role-summary">{demo.roleCounts.map((item: any) => <div key={item.roleCode}><span>{DEMO_ROLE_LABEL[item.roleCode] ?? item.roleCode}</span><strong>{item.count}</strong><small>예상 역할 슬롯</small></div>)}</div>
        <div className="admin-callout">아래 20명은 <code>v_demo_staffing_preview</code>가 계산한 읽기 전용 샘플입니다. <code>dim_person</code>·<code>staff_profile</code>·평가·MBO에는 한 건도 생성되지 않았습니다.</div>
        <div className="admin-table-scroll"><table className="admin-table admin-demo-sample"><thead><tr><th>#</th><th>표시명</th><th>deptCd</th><th>DEMO 조직</th><th>역할</th><th>평가그룹</th></tr></thead><tbody>{demo.previewSample.map((item: any) => <tr key={`${item.planId}:${item.personOrdinal}`}><td className="mono">{item.personOrdinal}</td><td><strong>{item.displayName}</strong></td><td className="mono">{item.sourceNodeKey}</td><td>{item.rawName}</td><td>{DEMO_ROLE_LABEL[item.roleCode] ?? item.roleCode}</td><td>{DEMO_GROUP_LABEL[item.evaluationGroup as DemoEvaluationGroup] ?? item.evaluationGroup}</td></tr>)}</tbody></table></div>
      </div>
    </section>
  );
}

const ORG_REVIEW_LABEL: Record<OrgReviewStatus, string> = {
  PENDING: "미검수",
  INCLUDE: "포함 후보",
  CONTAINER: "상위 컨테이너",
  ALIAS: "별칭",
  EXCLUDE: "제외 후보",
};

const ORG_SCOPE_LABEL: Record<OrgScopeStatus, string> = {
  REVIEW: "검토 필요",
  YES: "예",
  NO: "아니오",
};

const LEGAL_EMPLOYER_LABEL: Record<LegalEmployerCode, string> = {
  UNCONFIRMED: "미확인",
  KMU: "국민대학교",
  KMU_IACF: "산학협력단",
  OTHER: "기타 법인",
};

type OrgFilter = "ALL" | OrgReviewStatus | "SCOPE_REVIEW";

function OrgScopeSelect({
  label,
  value: current,
  disabled,
  onChange,
}: {
  label: string;
  value: OrgScopeStatus;
  disabled?: boolean;
  onChange: (value: OrgScopeStatus) => void;
}) {
  return (
    <select aria-label={label} value={current} disabled={disabled}
      onChange={(e) => onChange(e.target.value as OrgScopeStatus)}>
      {(Object.keys(ORG_SCOPE_LABEL) as OrgScopeStatus[]).map((key) => (
        <option key={key} value={key}>{ORG_SCOPE_LABEL[key]}</option>
      ))}
    </select>
  );
}

function OrgRegistryRow({
  node,
  allNodes,
  pending,
  run,
}: {
  node: any;
  allNodes: any[];
  pending: boolean;
  run: (cmd: PerformanceAdminCommand) => void;
}) {
  const [reviewStatus, setReviewStatus] = useState<OrgReviewStatus>(node.reviewStatus);
  const [canonicalName, setCanonicalName] = useState(node.canonicalName ?? "");
  const [aliasTargetNodeId, setAliasTargetNodeId] = useState<number | null>(node.aliasTargetNodeId ?? null);
  const [legalEmployerCode, setLegalEmployerCode] = useState<LegalEmployerCode>(node.legalEmployerCode);
  const [staffingUnitStatus, setStaffingUnitStatus] = useState<OrgScopeStatus>(node.staffingUnitStatus);
  const [individualEvalUnitStatus, setIndividualEvalUnitStatus] = useState<OrgScopeStatus>(node.individualEvalUnitStatus);
  const [deptPerformanceUnitStatus, setDeptPerformanceUnitStatus] = useState<OrgScopeStatus>(node.deptPerformanceUnitStatus);
  const [rewardPopulationStatus, setRewardPopulationStatus] = useState<OrgScopeStatus>(node.rewardPopulationStatus);
  const [reviewNote, setReviewNote] = useState(node.reviewNote ?? "");

  const changeReviewStatus = (next: OrgReviewStatus) => {
    setReviewStatus(next);
    if ((next === "INCLUDE" || next === "CONTAINER") && !canonicalName.trim()) setCanonicalName(node.rawName);
    if (next !== "ALIAS") setAliasTargetNodeId(null);
    if (next === "ALIAS" || next === "EXCLUDE") {
      setCanonicalName("");
      setStaffingUnitStatus("NO");
      setIndividualEvalUnitStatus("NO");
      setDeptPerformanceUnitStatus("NO");
      setRewardPopulationStatus("NO");
    }
  };
  const locksScope = reviewStatus === "ALIAS" || reviewStatus === "EXCLUDE";
  const invalidReason = (reviewStatus === "INCLUDE" || reviewStatus === "CONTAINER") && !canonicalName.trim()
    ? "정규 조직명을 입력하세요."
    : reviewStatus === "ALIAS" && aliasTargetNodeId == null
      ? "별칭 대상을 선택하세요."
      : individualEvalUnitStatus === "YES" && staffingUnitStatus !== "YES"
        ? "개인평가 단위는 직원 근무단위가 ‘예’여야 합니다."
        : rewardPopulationStatus === "YES" && deptPerformanceUnitStatus !== "YES"
          ? "보상 모집단은 부서성과평가 단위가 ‘예’여야 합니다."
          : "";

  return (
    <tr className={reviewStatus === "PENDING" ? "is-org-pending" : ""}>
      <td className="admin-org-source">
        <span className="admin-code">{node.sourceNodeKey}</span>
        <strong>{node.rawName}</strong>
        <small>{node.parentName ? `상위 ${node.parentName}` : "상위조직 미수집"}</small>
        {node.detailUrl && <a href={node.detailUrl} target="_blank" rel="noreferrer">공식 상세 ↗</a>}
      </td>
      <td><select aria-label={`${node.rawName} 검수 분류`} value={reviewStatus} onChange={(e) => changeReviewStatus(e.target.value as OrgReviewStatus)}>{(Object.keys(ORG_REVIEW_LABEL) as OrgReviewStatus[]).map((key) => <option key={key} value={key}>{ORG_REVIEW_LABEL[key]}</option>)}</select></td>
      <td><input aria-label={`${node.rawName} 정규 조직명`} value={canonicalName} disabled={reviewStatus === "ALIAS" || reviewStatus === "EXCLUDE"} onChange={(e) => setCanonicalName(e.target.value)} placeholder="정규 조직명" /></td>
      <td><select aria-label={`${node.rawName} 별칭 대상`} value={aliasTargetNodeId ?? ""} disabled={reviewStatus !== "ALIAS"} onChange={(e) => setAliasTargetNodeId(e.target.value ? Number(e.target.value) : null)}><option value="">대상 선택</option>{reviewStatus === "ALIAS" && allNodes.filter((candidate) => candidate.id !== node.id).map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.sourceNodeKey} · {candidate.canonicalName || candidate.rawName}</option>)}</select></td>
      <td><select aria-label={`${node.rawName} 고용 법인`} value={legalEmployerCode} onChange={(e) => setLegalEmployerCode(e.target.value as LegalEmployerCode)}>{(Object.keys(LEGAL_EMPLOYER_LABEL) as LegalEmployerCode[]).map((key) => <option key={key} value={key}>{LEGAL_EMPLOYER_LABEL[key]}</option>)}</select></td>
      <td><OrgScopeSelect label={`${node.rawName} 직원 근무단위`} value={staffingUnitStatus} disabled={locksScope} onChange={setStaffingUnitStatus} /></td>
      <td><OrgScopeSelect label={`${node.rawName} 개인평가 단위`} value={individualEvalUnitStatus} disabled={locksScope} onChange={setIndividualEvalUnitStatus} /></td>
      <td><OrgScopeSelect label={`${node.rawName} 부서성과평가 단위`} value={deptPerformanceUnitStatus} disabled={locksScope} onChange={setDeptPerformanceUnitStatus} /></td>
      <td><OrgScopeSelect label={`${node.rawName} 보상 모집단`} value={rewardPopulationStatus} disabled={locksScope} onChange={setRewardPopulationStatus} /></td>
      <td><input aria-label={`${node.rawName} 검수 메모`} value={reviewNote} onChange={(e) => setReviewNote(e.target.value)} placeholder="판정 근거·확인 필요사항" /></td>
      <td><button className="admin-primary" type="button" disabled={pending || Boolean(invalidReason)} title={invalidReason || "검수 분류 저장"} onClick={() => run({
        type: "UPDATE_ORG_SOURCE_NODE",
        id: node.id,
        rowVersion: node.rowVersion,
        reviewStatus,
        canonicalName,
        aliasTargetNodeId,
        legalEmployerCode,
        staffingUnitStatus,
        individualEvalUnitStatus,
        deptPerformanceUnitStatus,
        rewardPopulationStatus,
        reviewNote,
      })}>저장</button></td>
    </tr>
  );
}

function OrgRegistryAdmin({ data, pending, run, matches, query }: { data: PerformanceAdminData; pending: boolean; run: (cmd: PerformanceAdminCommand) => void; matches: (...parts: unknown[]) => boolean; query: string }) {
  const registry: any = data.orgRegistry;
  const [filter, setFilter] = useState<OrgFilter>("ALL");
  const [limit, setLimit] = useState(60);
  const nodes = registry.nodes as any[];
  const filtered = useMemo(() => nodes.filter((node) => {
    const statusMatch = filter === "ALL" || node.reviewStatus === filter || (filter === "SCOPE_REVIEW" && [node.staffingUnitStatus, node.individualEvalUnitStatus, node.deptPerformanceUnitStatus, node.rewardPopulationStatus].includes("REVIEW"));
    return statusMatch && matches(node.sourceNodeKey, node.rawName, node.parentName, node.canonicalName, node.aliasTargetRawName, node.legalEmployerCode, node.reviewNote);
  }), [filter, matches, nodes]);
  const visible = useMemo(() => filtered.slice(0, limit), [filtered, limit]);
  useEffect(() => setLimit(60), [filter, query]);
  if (!registry.available) return <Empty>공식 조직원장 마이그레이션을 적용한 뒤 검수할 수 있습니다.</Empty>;
  if (!registry.snapshot) return <Empty>검수할 공식 홈페이지 조직도 스냅샷이 없습니다.</Empty>;

  const summary: Array<{ key: OrgFilter; label: string; count: number; note: string }> = [
    { key: "ALL", label: "수집 원문", count: registry.counts.total, note: "정본과 자동 병합 안 함" },
    { key: "PENDING", label: "미검수", count: registry.counts.pending, note: "최우선 검토 대상" },
    { key: "INCLUDE", label: "포함 후보", count: registry.counts.include, note: "아직 공식 확정 아님" },
    { key: "CONTAINER", label: "컨테이너", count: registry.counts.container, note: "계층용 상위조직" },
    { key: "ALIAS", label: "별칭", count: registry.counts.alias, note: "독립 단위 아님" },
    { key: "EXCLUDE", label: "제외 후보", count: registry.counts.exclude, note: "제외 근거 필요" },
    { key: "SCOPE_REVIEW", label: "범위 미결", count: registry.counts.scopeReview, note: "4개 질문 중 REVIEW" },
  ];

  return (
    <section className="admin-section" aria-labelledby="org-registry-title">
      <div className="admin-section-head">
        <div><span className="eyebrow">공식 홈페이지 원문 보존 · 수동 판정</span><h2 id="org-registry-title">공식 조직원장 검수</h2></div>
        <a className="admin-source-chip" href={registry.snapshot.sourceUrl} target="_blank" rel="noreferrer">{registry.snapshot.capturedAt.slice(0, 10)} · {registry.snapshot.snapshotStatus}</a>
      </div>
      <div className="admin-callout is-warn">이 화면의 INCLUDE는 원문 분류 후보일 뿐 공식 평가부서 확정이 아닙니다. 정본 버전 승인·공표와 평가 사이클 모집단 확정은 별도 단계에서 수행합니다. 원문명과 URL은 수정하지 않습니다.</div>
      <div className="admin-org-summary" aria-label="조직원장 검수 요약">
        {summary.map((item) => <button key={item.key} type="button" className={`${filter === item.key ? "is-active" : ""} ${item.key === "PENDING" || item.key === "SCOPE_REVIEW" ? "is-warn" : ""}`} aria-pressed={filter === item.key} onClick={() => setFilter(item.key)}><span>{item.label}</span><strong>{item.count}</strong><small>{item.note}</small></button>)}
      </div>
      <div className="admin-org-result-line"><span>표시 {visible.length} / 검색결과 {filtered.length} / 전체 {nodes.length}</span><small>{registry.snapshot.sourceName} · {registry.snapshot.snapshotKey} · SHA {registry.snapshot.payloadChecksum.slice(0, 12)}</small></div>
      <div className="admin-table-scroll admin-org-table-scroll"><table className="admin-table admin-org-table"><thead><tr><th>공식 원문</th><th>검수 분류</th><th>정규 조직명</th><th>별칭 대상</th><th>고용 법인</th><th>직원 근무</th><th>개인평가</th><th>부서성과평가</th><th>보상 모집단</th><th>검수 메모</th><th>작업</th></tr></thead><tbody>
        {visible.map((node) => <OrgRegistryRow key={`${node.id}:${node.rowVersion}`} node={node} allNodes={nodes} pending={pending} run={run} />)}
      </tbody></table></div>
      {filtered.length === 0 && <Empty>현재 분류와 검색어에 해당하는 조직 원문행이 없습니다.</Empty>}
      {visible.length < filtered.length && <div className="admin-org-load-more"><small>현재 {visible.length}개를 렌더링했습니다.</small><button type="button" onClick={() => setLimit((current) => Math.min(current + 60, filtered.length))}>다음 {Math.min(60, filtered.length - visible.length)}개 더보기</button></div>}
    </section>
  );
}

function RewardAdmin({ data, pending, run, matches }: { data: PerformanceAdminData; pending: boolean; run: (cmd: PerformanceAdminCommand) => void; matches: (...parts: unknown[]) => boolean }) {
  const policy: any = data.activePolicy;
  const rateTable: any = data.activeRateTable;
  const preview: any = data.preview;
  const multiplierByBand = useMemo(() => new Map(data.bands.map((b: any) => [b.code, b.multiplierBps / 10000])), [data.bands]);
  const targetAmount = (base: number, code: string) => Math.round(base * ((multiplierByBand.get(code) ?? 0) + (policy.baselineSemantics === "ADDITIONAL_AMOUNT" ? 1 : 0)));
  const scoreOrgIds = useMemo(() => new Set(data.deptScores.map((r: any) => r.orgId)), [data.deptScores]);
  const cohortOrgIds = useMemo(() => new Set(data.deptCohort.map((r: any) => r.orgId)), [data.deptCohort]);
  const includedCohortOrgIds = useMemo(() => new Set(data.deptCohort.filter((r: any) => r.eligibility === "INCLUDED").map((r: any) => r.orgId)), [data.deptCohort]);
  if (!policy || !rateTable) return <Empty>보상정책 기준선이 없습니다.</Empty>;

  return (
    <section className="admin-section" aria-labelledby="reward-title">
      <div className="admin-section-head"><div><span className="eyebrow">부서 표준화점수 × 직급별 BND</span><h2 id="reward-title">성과보상 정책</h2></div><span className="admin-source-chip is-warn">{policy.status} · SHADOW</span></div>
      <div className="admin-callout is-warn">현재 `/units`의 합성 KPI 순위는 사용하지 않습니다. 성과관리팀이 최종 승인한 부서 표준화점수를 별도 입력해야 하며, 경계 동점·BND 기준액 누락 시 지급 내보내기를 차단합니다.</div>

      <div className="admin-reward-summary">
        {data.bands.map((b: any) => <div key={b.id} className={`reward-band band-${b.code.toLowerCase()}`}><span>{b.label}</span><strong>{b.multiplierBps / 100}%</strong><small>기존 BND 총 지급액 기준</small></div>)}
      </div>

      <form className="admin-form-card" onSubmit={(e) => {
        e.preventDefault(); const fd = new FormData(e.currentTarget);
        run({ type: "UPDATE_POLICY", id: policy.id, rowVersion: policy.rowVersion, quotaRounding: value(fd, "rounding") as any, tiePolicy: value(fd, "tie") as any, minimumPopulation: numberValue(fd, "minimum"), baselineSemantics: value(fd, "semantics") as any, clawbackMode: value(fd, "clawback") as any, decisionNote: value(fd, "note") });
      }}>
        <div className="admin-form-title">정책 버전 · {policy.versionLabel}</div>
        <div className="admin-form-grid">
          <Field label="10% 인원산정"><select name="rounding" defaultValue={policy.quotaRounding}><option value="ROUND_HALF_UP">반올림(현재 가정)</option><option value="FLOOR">버림</option><option value="CEIL">올림</option></select></Field>
          <Field label="경계 동점"><select name="tie" defaultValue={policy.tiePolicy}><option value="BLOCK_AT_BOUNDARY">산출 차단</option><option value="PREDECLARED_SECONDARY_KEY">사전 2차키</option><option value="MANUAL_APPROVAL">심의 승인</option></select></Field>
          <Field label="최소 부서수"><input name="minimum" type="number" min="1" defaultValue={policy.minimumPopulation} /></Field>
          <Field label="300% 의미"><select name="semantics" defaultValue={policy.baselineSemantics}><option value="TOTAL_ENTITLEMENT">총액 3배</option><option value="ADDITIONAL_AMOUNT">기준액 + 추가 3배</option></select></Field>
          <Field label="하위 환수"><select name="clawback" defaultValue={policy.clawbackMode}><option value="BLOCK">자동처리 차단</option><option value="OFFSET_WITH_APPROVAL">승인 후 상계</option><option value="NO_CLAWBACK">환수 없음</option></select></Field>
          <Field label="결정 메모" wide><textarea name="note" rows={2} defaultValue={policy.decisionNote ?? ""} /></Field>
          <button className="admin-primary" type="submit" disabled={pending}>정책 저장</button>
        </div>
      </form>

      <div className="admin-subsection">
        <div className="admin-subsection-head"><div><span className="eyebrow">겹침·공백 금지</span><h3>지급구간</h3></div><form onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); run({ type: "CLONE_POLICY", id: policy.id, versionLabel: value(fd, "version") }); }} className="admin-clone-form"><input name="version" placeholder="새 버전명" required /><button type="submit" disabled={pending}>정책 복제</button></form></div>
        <form className="admin-band-editor" onSubmit={(e) => {
          e.preventDefault(); const fd = new FormData(e.currentTarget);
          run({
            type: "UPDATE_BANDS",
            policyId: policy.id,
            bands: data.bands.map((b: any) => ({
              id: b.id,
              rowVersion: b.rowVersion,
              lowerPercentile: numberValue(fd, `lo-${b.id}`),
              upperPercentile: numberValue(fd, `hi-${b.id}`),
              multiplierPct: numberValue(fd, `pct-${b.id}`),
            })),
          });
        }}>
          {data.bands.map((b: any) => (
            <div key={b.id}>
              <strong>{b.code}</strong><label>시작<input name={`lo-${b.id}`} type="number" min="0" max="100" step="0.1" defaultValue={b.lowerPercentile} /></label><label>종료<input name={`hi-${b.id}`} type="number" min="0" max="100" step="0.1" defaultValue={b.upperPercentile} /></label><label>지급률<input name={`pct-${b.id}`} type="number" min="0" max="1000" step="0.01" defaultValue={b.multiplierBps / 100} /></label>
            </div>
          ))}
          <button type="submit" disabled={pending}>전체 구간 저장</button>
        </form>
      </div>

      <div className="admin-subsection">
        <div className="admin-subsection-head"><div><span className="eyebrow">보수규정 제15조의8 별표 제15-5호</span><h3>직급별 직무연구비 기준표</h3></div><span className="admin-source-chip">매년 4월 1일 직급 · 연간액</span></div>
        <form className="admin-rate-approval" onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); run({ type: "UPDATE_RATE_TABLE", id: rateTable.id, rowVersion: rateTable.rowVersion, baselineMapping: value(fd, "mapping") as any, note: value(fd, "note") }); }}>
          <div><strong>원문은 직무연구비 표입니다.</strong><span>BND 기준액 사용 여부를 별도 결정으로 남깁니다.</span></div>
          <select name="mapping" defaultValue={rateTable.baselineMapping}><option value="PENDING_APPROVAL">BND 매핑 승인 대기</option><option value="APPROVED_AS_BND">BND 기준액으로 승인</option><option value="REJECTED">BND 매핑 거절</option></select>
          <input name="note" defaultValue={rateTable.note ?? ""} aria-label="매핑 결정 메모" />
          <button type="submit" disabled={pending}>결정 저장</button>
        </form>
        <div className="admin-table-scroll"><table className="admin-table"><thead><tr><th>원문행</th><th>직종</th><th>직급</th><th>연간 기준액</th><th>TOP {Number(multiplierByBand.get("TOP") ?? 0) * 100}%</th><th>MID {Number(multiplierByBand.get("MIDDLE") ?? 0) * 100}%</th><th>BOTTOM {Number(multiplierByBand.get("BOTTOM") ?? 0) * 100}%</th><th>작업</th></tr></thead><tbody>
          {data.bndRates.filter((r: any) => matches(r.occupationLabel, r.gradeLabel, r.sourceOccupationLabel, r.sourceGradeLabel)).map((rate: any) => (
            <tr key={rate.id} className={rate.isActive ? "" : "is-inactive"}><td>{rate.rowOrigin === "SOURCE" ? rate.sourceRowNo : "관리자"}</td><td><input defaultValue={rate.occupationLabel} aria-label="직종" id={`occ-${rate.id}`} />{rate.rowOrigin === "SOURCE" && <small className="admin-cell-note">원문 {rate.sourceOccupationLabel}</small>}</td><td><input defaultValue={rate.gradeLabel ?? ""} aria-label="직급" id={`grade-${rate.id}`} />{rate.rowOrigin === "SOURCE" && <small className="admin-cell-note">원문 {rate.sourceGradeLabel ?? "공란"}</small>}</td><td><input type="number" min="0" defaultValue={rate.annualAmountKrw} aria-label="연간 기준액" id={`amount-${rate.id}`} />{rate.rowOrigin === "SOURCE" && <small className="admin-cell-note">원문 {krw(rate.sourceAnnualAmountKrw)}</small>}</td><td>{krw(targetAmount(rate.annualAmountKrw, "TOP"))}</td><td>{krw(targetAmount(rate.annualAmountKrw, "MIDDLE"))}</td><td>{krw(targetAmount(rate.annualAmountKrw, "BOTTOM"))}</td><td><div className="admin-row-actions"><button type="button" disabled={pending || !rate.isActive} onClick={() => run({ type: "UPDATE_BND_RATE", id: rate.id, rowVersion: rate.rowVersion, occupationLabel: (document.getElementById(`occ-${rate.id}`) as HTMLInputElement).value, gradeLabel: (document.getElementById(`grade-${rate.id}`) as HTMLInputElement).value, annualAmountKrw: Number((document.getElementById(`amount-${rate.id}`) as HTMLInputElement).value) })}>저장</button><button type="button" className="is-danger" disabled={pending} onClick={() => run({ type: "SET_BND_RATE_ACTIVE", id: rate.id, rowVersion: rate.rowVersion, active: !Boolean(rate.isActive) })}>{rate.isActive ? "비활성" : "복원"}</button></div></td></tr>
          ))}
        </tbody></table></div>
        <form className="admin-inline-add" onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); run({ type: "CREATE_BND_RATE", tableId: rateTable.id, occupationLabel: value(fd, "occupation"), gradeLabel: value(fd, "grade"), annualAmountKrw: numberValue(fd, "amount") }); e.currentTarget.reset(); }}><input name="occupation" placeholder="직종" required /><input name="grade" placeholder="직급(선택)" /><input name="amount" type="number" min="0" placeholder="연간 원" required /><button type="submit" disabled={pending}>금액행 추가</button></form>
      </div>

      <div className="admin-subsection">
        <div className="admin-subsection-head"><div><span className="eyebrow">모집단 스냅샷</span><h3>부서평가 대상 명부</h3></div><span className="admin-source-chip">포함 {data.counts.includedDeptCohort}개 부서</span></div>
        <form className="admin-inline-add" onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); run({ type: "UPSERT_DEPT_COHORT", cycleId: data.activeDeptCycle.id, orgId: numberValue(fd, "org"), rowVersion: null, eligibility: value(fd, "eligibility") as any, reason: value(fd, "reason") }); }}>
          <select name="org" required><option value="">부서 선택</option>{data.orgs.filter((o: any) => !cohortOrgIds.has(o.id)).map((o: any) => <option key={o.id} value={o.id}>{o.name}</option>)}</select><select name="eligibility" defaultValue="INCLUDED"><option value="INCLUDED">포함</option><option value="EXCLUDED">제외</option></select><input name="reason" placeholder="제외·포함 근거(선택)" /><button type="submit" disabled={pending}>대상 추가</button>
        </form>
        <div className="admin-score-grid">
          {data.deptCohort.map((r: any) => <form key={r.id} onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); run({ type: "UPSERT_DEPT_COHORT", cycleId: r.cycleId, orgId: r.orgId, rowVersion: r.rowVersion, eligibility: value(fd, "eligibility") as any, reason: value(fd, "reason") }); }}><strong>{r.orgName}</strong><select name="eligibility" defaultValue={r.eligibility}><option value="INCLUDED">포함</option><option value="EXCLUDED">제외</option></select><input name="reason" defaultValue={r.reason ?? ""} placeholder="근거" /><button type="submit" disabled={pending}>저장</button><button type="button" className="is-danger" disabled={pending || scoreOrgIds.has(r.orgId)} onClick={() => run({ type: "REMOVE_DEPT_COHORT", id: r.id, rowVersion: r.rowVersion })}>제거</button></form>)}
          {data.deptCohort.length === 0 && <Empty>평가대상 부서를 먼저 확정해야 10 / 80 / 10 모집단을 재현할 수 있습니다.</Empty>}
        </div>
      </div>

      <div className="admin-subsection">
        <div className="admin-subsection-head"><div><span className="eyebrow">합성 KPI 사용 금지 · PASSTHROUGH</span><h3>부서평가 표준화점수</h3></div><span className="admin-source-chip">{data.activeDeptCycle?.name}</span></div>
        <form className="admin-inline-add" onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); run({ type: "UPSERT_DEPT_SCORE", cycleId: data.activeDeptCycle.id, orgId: numberValue(fd, "org"), rowVersion: null, standardizedScore: numberValue(fd, "std"), rawScore: optionalNumber(fd, "raw"), status: value(fd, "status") as any }); }}>
          <select name="org" required><option value="">부서 선택</option>{data.orgs.filter((o: any) => includedCohortOrgIds.has(o.id) && !scoreOrgIds.has(o.id)).map((o: any) => <option key={o.id} value={o.id}>{o.name}</option>)}</select><input name="raw" type="number" step="0.000001" placeholder="원점수(선택)" /><input name="std" type="number" step="0.000001" placeholder="표준화점수" required /><select name="status" defaultValue="DRAFT"><option value="DRAFT">초안</option><option value="CONFIRMED">확정</option><option value="LOCKED">잠금</option><option value="EXCLUDED">제외</option></select><button type="submit" disabled={pending || includedCohortOrgIds.size === 0}>점수 추가</button>
        </form>
        <div className="admin-score-grid">
          {data.deptScores.map((r: any) => <form key={r.id} onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); run({ type: "UPSERT_DEPT_SCORE", cycleId: r.cycleId, orgId: r.orgId, rowVersion: r.rowVersion, standardizedScore: numberValue(fd, "std"), rawScore: optionalNumber(fd, "raw"), status: value(fd, "status") as any }); }}><strong>{r.orgName}</strong><input name="raw" type="number" step="0.000001" defaultValue={r.rawScore ?? ""} placeholder="원점수" /><input name="std" type="number" step="0.000001" defaultValue={r.standardizedScore} /><select name="status" defaultValue={r.status}><option value="DRAFT">초안</option><option value="CONFIRMED">확정</option><option value="LOCKED">잠금</option><option value="EXCLUDED">제외</option></select><button type="submit" disabled={pending || r.status === "LOCKED"}>저장</button>{r.status === "DRAFT" && <button type="button" className="is-danger" onClick={() => run({ type: "REMOVE_DEPT_SCORE", id: r.id, rowVersion: r.rowVersion })}>제거</button>}</form>)}
          {data.deptScores.length === 0 && <Empty>공식 표준화점수가 아직 없습니다. 현재 부서 KPI 랭킹은 성과급 판정에 사용되지 않습니다.</Empty>}
        </div>
      </div>

      <div className="admin-subsection">
        <div className="admin-subsection-head"><div><span className="eyebrow">정책 산출 미리보기</span><h3>10 / 80 / 10 부서 배정</h3></div>{preview && <span className={`admin-source-chip ${preview.blocked ? "is-warn" : ""}`}>{preview.blocked ? "산출 차단" : preview.isShadow ? "SHADOW" : "검증 가능"}</span>}</div>
        {preview?.blockingReasons?.length > 0 && <ul className="admin-block-reasons">{preview.blockingReasons.map((r: string) => <li key={r}>{r}</li>)}</ul>}
        {preview?.rows?.length > 0 ? <div className="admin-table-scroll"><table className="admin-table"><thead><tr><th>순번</th><th>부서</th><th>표준화점수</th><th>구간</th><th>BND 지급률</th><th>점수상태</th></tr></thead><tbody>{preview.rows.map((r: any) => <tr key={r.orgId}><td>{r.position}</td><td>{r.orgName}</td><td className="mono">{r.score}</td><td><span className={`admin-badge band-${r.band.toLowerCase()}`}>{r.band}</span></td><td>{r.multiplierPct}%</td><td>{r.status}</td></tr>)}</tbody></table></div> : <Empty>표준화점수를 입력하면 정책 경계와 동점 차단을 미리 검증합니다.</Empty>}
      </div>
    </section>
  );
}
