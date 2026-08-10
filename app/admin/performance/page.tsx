import Link from "next/link";
import { IS_EXPORT } from "@/lib/runtime";
import { performanceAdminAccess } from "@/lib/admin/access";
import { loadPerformanceAdminData } from "@/lib/admin/performance";
import { PerformanceAdmin } from "@/components/admin/PerformanceAdmin";

export const metadata = { title: "성과설계 관리자 · 국민대 직원 성과관리" };

function Locked({ exportMode = false, reason }: { exportMode?: boolean; reason?: string }) {
  return (
    <main className="wrap admin-page">
      <div className="panel admin-lock-card">
        <span className="eyebrow">관리자 설정 보호</span>
        <h1>{exportMode ? "정적 공개 데모에서는 잠겨 있습니다" : "서명된 인사팀 세션이 필요합니다"}</h1>
        <p>{exportMode ? "발전계획·KPI·부서·담당자·성과보상 설정은 서버와 감사원장이 있는 운영환경에서만 변경할 수 있습니다." : reason ?? "개발용 로그인에서 인사팀 계정을 선택한 뒤 다시 여세요. unsigned 역할전환 쿠키로는 접근할 수 없습니다."}</p>
        {!exportMode && <Link className="admin-primary" href="/login">인사팀 계정으로 로그인</Link>}
      </div>
    </main>
  );
}

export default async function PerformanceAdminPage() {
  if (IS_EXPORT) return <Locked exportMode />;
  const access = await performanceAdminAccess();
  if (!access.ok) {
    const reason = access.reason === "IMPERSONATING" ? "대리보기를 종료한 뒤 설정을 변경하세요." : access.reason === "ROLE_DENIED" ? "인사팀 실역할 계정만 접근할 수 있습니다." : undefined;
    return <Locked reason={reason} />;
  }
  const data = loadPerformanceAdminData();
  return (
    <main className="wrap admin-page">
      <header className="admin-hero">
        <div>
          <span className="eyebrow">직원 평가 전용 · 설계자 워크스페이스</span>
          <h1>성과설계 관리자</h1>
          <p>발전계획에서 실제 수행자와 성과보상까지 감사 가능한 계보로 관리하고, 공식 조직과 DEMO 인력가정을 분리합니다.</p>
        </div>
        <div className="admin-hero-source"><span>기준본</span><strong>{data.plan?.version_label}</strong><small>{data.plan?.source_name}</small></div>
      </header>
      <section className="admin-metrics" aria-label="설계 현황">
        <div className={data.orgRegistry.counts.pending ? "is-warn" : ""}><span>공식 조직 원문</span><strong>{data.orgRegistry.counts.total}</strong><small>미검수 {data.orgRegistry.counts.pending} · 자동병합 0</small></div>
        <div className={data.demoStaffing.counts.reviewRequired ? "is-warn" : ""}><span>DEMO 인력설계</span><strong>{data.demoStaffing.counts.included} / {data.demoStaffing.counts.plannedHeadcount}</strong><small>포함부서 / 가상인원 · 실제투영 0</small></div>
        <div><span>발전전략</span><strong>{data.counts.strategies}</strong><small>공식 4대 전략</small></div>
        <div><span>핵심·실행과제</span><strong>{data.counts.coreTasks} / {data.counts.executionTasks}</strong><small>공식 10 / 40</small></div>
        <div><span>공식 대학 KPI</span><strong>{data.counts.officialKpis}</strong><small>개인점수와 분리</small></div>
        <div className={data.counts.unresolvedMaps ? "is-warn" : ""}><span>부서매핑 검수</span><strong>{data.counts.unresolvedMaps}</strong><small>원문명·조직집합 미해소</small></div>
        <div className={data.counts.unassignedMaps ? "is-warn" : ""}><span>담당자 미배정</span><strong>{data.counts.unassignedMaps}</strong><small>확정 매핑 기준</small></div>
      </section>
      <PerformanceAdmin data={data} />
    </main>
  );
}
