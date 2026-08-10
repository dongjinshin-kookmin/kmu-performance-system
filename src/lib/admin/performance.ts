import type BetterSqlite3 from "better-sqlite3";
import { getDb } from "@/lib/db";

export type StrategyKind = "STRATEGY" | "CORE_TASK" | "EXECUTION_TASK";
export type KpiLevel = "UNIVERSITY" | "DEPARTMENT" | "INDIVIDUAL";
export type Direction = "UP" | "DOWN" | "RANGE" | "TARGET";
export type Responsibility = "RELATED" | "OWNER" | "CO_OWNER" | "CONTRIBUTOR" | "SUPPORT" | "REVIEWER";
export type AssignmentRole = "OWNER" | "EXECUTOR" | "REVIEWER";
export type OrgReviewStatus = "PENDING" | "INCLUDE" | "CONTAINER" | "ALIAS" | "EXCLUDE";
export type OrgScopeStatus = "REVIEW" | "YES" | "NO";
export type LegalEmployerCode = "UNCONFIRMED" | "KMU" | "KMU_IACF" | "OTHER";
export type DemoInclusionStatus = "INCLUDED" | "EXCLUDED";
export type DemoSizeBandCode = "DEMO_S" | "DEMO_M" | "DEMO_L" | "DEMO_V";
export type DemoEvaluationGroup = "DEMO_CENTRAL" | "DEMO_ACADEMIC_ADMIN" | "DEMO_GRADUATE_ADMIN" | "DEMO_AFFILIATE_FACILITY" | "DEMO_NOT_EVALUATED";

export interface AdminCommandResult {
  ok: boolean;
  message: string;
  id?: number;
}

export type PerformanceAdminCommand =
  | { type: "CREATE_ITEM"; planId: number; parentItemId: number; itemKind: StrategyKind; code: string; name: string; sourcePage?: number | null }
  | { type: "UPDATE_ITEM"; id: number; rowVersion: number; code: string; name: string; sourcePage?: number | null }
  | { type: "SET_ITEM_ACTIVE"; id: number; rowVersion: number; active: boolean }
  | { type: "CREATE_KPI"; planId: number; itemId?: number | null; code: string; name: string; level: KpiLevel; unit?: string; direction: Direction; official?: boolean }
  | { type: "UPDATE_KPI"; id: number; rowVersion: number; itemId?: number | null; code: string; name: string; level: KpiLevel; unit?: string; direction: Direction }
  | { type: "UPDATE_KPI_TARGETS"; id: number; rowVersion: number; targets: Array<{ year: number; value: number }> }
  | { type: "SET_KPI_ACTIVE"; id: number; rowVersion: number; active: boolean }
  | { type: "CREATE_ORG_MAP"; itemId?: number | null; kpiId?: number | null; orgId: number; responsibility: Responsibility; weight?: number | null; sourceNote?: string }
  | { type: "UPDATE_ORG_MAP"; id: number; rowVersion: number; orgId: number; responsibility: Responsibility; weight?: number | null }
  | { type: "SET_ORG_MAP_ACTIVE"; id: number; rowVersion: number; active: boolean }
  | { type: "CREATE_ASSIGNMENT"; mapId: number; personId: number; assignmentRole: AssignmentRole; allocationPct?: number | null; validFrom: string }
  | { type: "END_ASSIGNMENT"; id: number; rowVersion: number; validTo: string }
  | { type: "UPDATE_POLICY"; id: number; rowVersion: number; quotaRounding: "FLOOR" | "ROUND_HALF_UP" | "CEIL"; tiePolicy: "BLOCK_AT_BOUNDARY" | "PREDECLARED_SECONDARY_KEY" | "MANUAL_APPROVAL"; minimumPopulation: number; baselineSemantics: "TOTAL_ENTITLEMENT" | "ADDITIONAL_AMOUNT"; clawbackMode: "BLOCK" | "OFFSET_WITH_APPROVAL" | "NO_CLAWBACK"; decisionNote?: string }
  | { type: "UPDATE_BANDS"; policyId: number; bands: Array<{ id: number; rowVersion: number; lowerPercentile: number; upperPercentile: number; multiplierPct: number }> }
  | { type: "CLONE_POLICY"; id: number; versionLabel: string }
  | { type: "UPDATE_RATE_TABLE"; id: number; rowVersion: number; baselineMapping: "PENDING_APPROVAL" | "APPROVED_AS_BND" | "REJECTED"; note?: string }
  | { type: "CREATE_BND_RATE"; tableId: number; occupationLabel: string; gradeLabel?: string; annualAmountKrw: number }
  | { type: "UPDATE_BND_RATE"; id: number; rowVersion: number; occupationLabel: string; gradeLabel?: string; annualAmountKrw: number }
  | { type: "SET_BND_RATE_ACTIVE"; id: number; rowVersion: number; active: boolean }
  | { type: "UPSERT_DEPT_COHORT"; cycleId: number; orgId: number; rowVersion?: number | null; eligibility: "INCLUDED" | "EXCLUDED"; reason?: string }
  | { type: "REMOVE_DEPT_COHORT"; id: number; rowVersion: number }
  | { type: "UPSERT_DEPT_SCORE"; cycleId: number; orgId: number; rowVersion?: number | null; standardizedScore: number; rawScore?: number | null; status: "DRAFT" | "CONFIRMED" | "LOCKED" | "EXCLUDED" }
  | { type: "REMOVE_DEPT_SCORE"; id: number; rowVersion: number }
  | {
      type: "UPDATE_ORG_SOURCE_NODE";
      id: number;
      rowVersion: number;
      reviewStatus: OrgReviewStatus;
      canonicalName?: string | null;
      aliasTargetNodeId?: number | null;
      legalEmployerCode: LegalEmployerCode;
      staffingUnitStatus: OrgScopeStatus;
      individualEvalUnitStatus: OrgScopeStatus;
      deptPerformanceUnitStatus: OrgScopeStatus;
      rewardPopulationStatus: OrgScopeStatus;
      reviewNote?: string | null;
    }
  | {
      type: "UPDATE_DEMO_ORG_PLAN";
      id: number;
      rowVersion: number;
      scenarioRowVersion: number;
      scenarioInputChecksum?: string | null;
      inclusionStatus: DemoInclusionStatus;
      sizeBandCode?: DemoSizeBandCode | null;
      headcountAdjustment: number;
      evaluationGroup: DemoEvaluationGroup;
      assumptionNote?: string | null;
    };

export interface RewardPreviewRow {
  orgId: number;
  orgName: string;
  score: number;
  position: number;
  band: "TOP" | "MIDDLE" | "BOTTOM";
  multiplierPct: number;
  status: string;
}

export interface RewardPreview {
  population: number;
  boundaryCount: number;
  blocked: boolean;
  blockingReasons: string[];
  isShadow: boolean;
  rows: RewardPreviewRow[];
}

function quotaCount(n: number, percent: number, rounding: string): number {
  const v = n * percent / 100;
  if (rounding === "FLOOR") return Math.floor(v);
  if (rounding === "CEIL") return Math.ceil(v);
  return Math.floor(v + 0.5);
}

/** 전체 정밀도의 승인 표준화점수만 사용한다. 경계 동점은 순서를 임의로 자르지 않고 차단한다. */
export function buildRewardPreview(
  results: Array<{ orgId: number; orgName: string; score: number; status: string; scorePrecision?: number }>,
  policy: { rankingDirection: string; quotaRounding: string; tiePolicy: string; minimumPopulation: number },
  bands: Array<{ code: "TOP" | "MIDDLE" | "BOTTOM"; multiplierBps: number; lowerPercentile?: number; upperPercentile?: number }>,
  cohortOrgIds?: number[],
): RewardPreview {
  const cohortSet = cohortOrgIds == null ? null : new Set(cohortOrgIds);
  const sorted = [...results]
    .filter((r) => cohortSet == null || cohortSet.has(r.orgId))
    .filter((r) => r.status !== "EXCLUDED")
    .sort((a, b) => policy.rankingDirection === "ASC" ? a.score - b.score : b.score - a.score);
  const n = sorted.length;
  const bandByCode = new Map(bands.map((b) => [b.code, b]));
  const topBand = bandByCode.get("TOP");
  const middleBand = bandByCode.get("MIDDLE");
  const bottomBand = bandByCode.get("BOTTOM");
  const topPct = (topBand?.upperPercentile ?? 10) - (topBand?.lowerPercentile ?? 0);
  const bottomPct = (bottomBand?.upperPercentile ?? 100) - (bottomBand?.lowerPercentile ?? 90);
  const topCount = quotaCount(n, topPct, policy.quotaRounding);
  const bottomCount = quotaCount(n, bottomPct, policy.quotaRounding);
  const reasons: string[] = [];
  if (cohortSet != null) {
    if (cohortSet.size === 0) reasons.push("평가대상 부서 명부가 없습니다.");
    const scored = new Set(sorted.map((r) => r.orgId));
    const missingCount = [...cohortSet].filter((orgId) => !scored.has(orgId)).length;
    const outsideCount = results.filter((r) => r.status !== "EXCLUDED" && !cohortSet.has(r.orgId)).length;
    if (missingCount > 0) reasons.push(`평가대상 부서 중 표준화점수가 누락된 부서가 ${missingCount}개입니다.`);
    if (outsideCount > 0) reasons.push(`평가대상 명부 밖의 점수 ${outsideCount}건은 산출에서 제외했습니다.`);
  }
  const unlockedCount = sorted.filter((r) => r.status !== "LOCKED").length;
  if (unlockedCount > 0) {
    reasons.push(`최종 잠금되지 않은 표준화점수가 ${unlockedCount}건입니다. 예상 구간은 표시하되 확정 산출은 차단합니다.`);
  }
  const coverageValid = !!topBand && !!middleBand && !!bottomBand
    && topBand.lowerPercentile === 0
    && topBand.upperPercentile === middleBand.lowerPercentile
    && middleBand.upperPercentile === bottomBand.lowerPercentile
    && bottomBand.upperPercentile === 100;
  if (!coverageValid) reasons.push("보상구간이 0~100%를 겹침과 공백 없이 덮지 않습니다.");
  if (n < policy.minimumPopulation) reasons.push(`대상 부서 ${n}개로 최소 모수 ${policy.minimumPopulation}개 미만입니다.`);
  if (topCount < 1 || bottomCount < 1 || topCount + bottomCount >= n) reasons.push("상·하위 경계 인원을 안정적으로 만들 수 없습니다.");

  const boundaryTie = (left: number, right: number) => {
    if (left < 0 || right >= n) return false;
    const precision = Math.min(sorted[left]?.scorePrecision ?? 6, sorted[right]?.scorePrecision ?? 6);
    const scale = 10 ** precision;
    return Math.round(sorted[left].score * scale) === Math.round(sorted[right].score * scale);
  };
  const tieSuffix = policy.tiePolicy === "PREDECLARED_SECONDARY_KEY"
    ? "사전 2차키 값과 승인기록이 없어 산출을 차단합니다."
    : policy.tiePolicy === "MANUAL_APPROVAL"
      ? "심의 승인기록이 없어 산출을 차단합니다."
      : "임의 분할하지 않고 산출을 차단합니다.";
  if (boundaryTie(topCount - 1, topCount)) reasons.push(`상위 경계에 동점 부서가 있습니다. ${tieSuffix}`);
  if (boundaryTie(n - bottomCount - 1, n - bottomCount)) reasons.push(`하위 경계에 동점 부서가 있습니다. ${tieSuffix}`);

  const multiplier = new Map(bands.map((b) => [b.code, b.multiplierBps / 100]));
  const rows: RewardPreviewRow[] = sorted.map((r, i) => {
    const band = i < topCount ? "TOP" : i >= n - bottomCount ? "BOTTOM" : "MIDDLE";
    return {
      orgId: r.orgId,
      orgName: r.orgName,
      score: r.score,
      position: i + 1,
      band,
      multiplierPct: multiplier.get(band) ?? 0,
      status: r.status,
    };
  });

  return {
    population: n,
    boundaryCount: Math.max(topCount, bottomCount),
    blocked: reasons.length > 0,
    blockingReasons: reasons,
    isShadow: sorted.some((r) => r.status !== "LOCKED"),
    rows,
  };
}

export function loadPerformanceAdminData(db: BetterSqlite3.Database = getDb()) {
  const asOfDate = (db.prepare(
    `SELECT COALESCE(NULLIF((SELECT value FROM system_setting WHERE key='as_of_override'),''), date('now')) AS value`,
  ).get() as { value: string }).value.slice(0, 10);
  const plan = db.prepare(
    `SELECT * FROM strategy_plan
      ORDER BY CASE status WHEN 'DRAFT' THEN 0 WHEN 'PUBLISHED' THEN 1 ELSE 2 END, plan_id DESC LIMIT 1`,
  ).get() as any;
  const items = db.prepare(
    `SELECT i.item_id AS id, i.plan_id AS planId, i.parent_item_id AS parentId, i.item_kind AS kind,
            i.item_code AS code, i.name, i.source_page AS sourcePage, i.sort_order AS sortOrder,
            i.source_item_code AS sourceCode, i.source_name_raw AS sourceName, i.source_page_raw AS sourcePageRaw,
            i.row_origin AS rowOrigin, i.is_active AS isActive, i.row_version AS rowVersion,
            p.item_code AS parentCode, p.name AS parentName
       FROM strategy_item i LEFT JOIN strategy_item p ON p.item_id=i.parent_item_id
      WHERE i.plan_id=? ORDER BY i.sort_order, i.item_code`,
  ).all(plan?.plan_id ?? -1) as any[];

  const kpis = db.prepare(
    `SELECT k.kpi_id AS id, k.plan_id AS planId, k.item_id AS itemId, k.kpi_code AS code, k.name,
            k.kpi_level AS level, k.unit, k.direction, k.direction_basis AS directionBasis, k.is_official AS isOfficial,
            k.source_name_raw AS sourceName, k.source_unit_raw AS sourceUnit, k.row_origin AS rowOrigin,
            k.is_active AS isActive, k.row_version AS rowVersion,
            i.item_code AS itemCode, i.name AS itemName
       FROM strategy_kpi k LEFT JOIN strategy_item i ON i.item_id=k.item_id
      WHERE k.plan_id=? ORDER BY k.is_official DESC, k.kpi_code`,
  ).all(plan?.plan_id ?? -1) as any[];
  const targets = db.prepare(
    `SELECT target_id AS id, kpi_id AS kpiId, target_year AS year, target_value AS value,
            target_text AS text, source_target_value AS sourceValue, source_target_text AS sourceText,
            row_origin AS rowOrigin, status, row_version AS rowVersion
       FROM strategy_kpi_target WHERE kpi_id IN (SELECT kpi_id FROM strategy_kpi WHERE plan_id=?)
      ORDER BY kpi_id,target_year`,
  ).all(plan?.plan_id ?? -1) as any[];
  const targetsByKpi = new Map<number, any[]>();
  for (const target of targets) {
    const list = targetsByKpi.get(target.kpiId) ?? [];
    list.push(target);
    targetsByKpi.set(target.kpiId, list);
  }
  for (const kpi of kpis) kpi.targets = targetsByKpi.get(kpi.id) ?? [];

  const maps = db.prepare(
    `SELECT m.map_id AS id, m.item_id AS itemId, m.kpi_id AS kpiId, m.target_type AS targetType,
            m.org_id AS orgId, m.target_label AS targetLabel, m.responsibility,
            m.contribution_weight AS weight, m.source_note AS sourceNote, m.is_active AS isActive,
            m.row_version AS rowVersion, i.item_code AS itemCode, i.name AS itemName,
            k.kpi_code AS kpiCode, k.name AS kpiName, o.name AS orgName,
            (SELECT COUNT(*) FROM strategy_person_assignment a WHERE a.map_id=m.map_id AND a.status='ACTIVE') AS assignmentCount
       FROM strategy_org_map m
       LEFT JOIN strategy_item i ON i.item_id=m.item_id
       LEFT JOIN strategy_kpi k ON k.kpi_id=m.kpi_id
       LEFT JOIN dim_org o ON o.org_id=m.org_id
      WHERE i.plan_id=? OR k.plan_id=?
      ORDER BY COALESCE(i.sort_order, 9999), COALESCE(k.kpi_code,''), m.map_id`,
  ).all(plan?.plan_id ?? -1, plan?.plan_id ?? -1) as any[];

  const assignments = db.prepare(
    `SELECT a.assignment_id AS id, a.map_id AS mapId, a.person_id AS personId, p.name AS personName,
            o.name AS orgName, a.assignment_role AS assignmentRole, a.allocation_pct AS allocationPct,
            a.valid_from AS validFrom, a.valid_to AS validTo, a.status, a.row_version AS rowVersion,
            COALESCE(i.item_code,k.kpi_code) AS targetCode, COALESCE(i.name,k.name) AS targetName
       FROM strategy_person_assignment a
       JOIN dim_person p ON p.person_id=a.person_id
       LEFT JOIN dim_org o ON o.org_id=a.org_id_snapshot
       JOIN strategy_org_map m ON m.map_id=a.map_id
       LEFT JOIN strategy_item i ON i.item_id=m.item_id
       LEFT JOIN strategy_kpi k ON k.kpi_id=m.kpi_id
      WHERE i.plan_id=? OR k.plan_id=?
      ORDER BY CASE a.status WHEN 'ACTIVE' THEN 0 ELSE 1 END, a.assignment_id DESC`,
  ).all(plan?.plan_id ?? -1, plan?.plan_id ?? -1) as any[];

  const orgs = db.prepare(
    `SELECT org_id AS id, name, org_code AS code, org_class AS orgClass
       FROM dim_org WHERE is_active=1 AND org_kind='ADMIN' ORDER BY sort_order, name`,
  ).all() as any[];
  const people = db.prepare(
    `SELECT p.person_id AS id, p.name, p.org_id AS orgId, o.name AS orgName,
            sp.job_grade AS jobGrade, sp.position_code AS positionCode
       FROM dim_person p JOIN staff_profile sp ON sp.person_id=p.person_id
       LEFT JOIN dim_org o ON o.org_id=p.org_id
      WHERE p.person_type='STAFF' AND p.status='ACTIVE'
      ORDER BY o.name, p.name`,
  ).all() as any[];

  // 공식 홈페이지 조직도 원문은 기존 dim_org와 자동 병합하지 않는다. 최신 유효
  // 스냅샷의 raw node와 1:1 검수결정만 관리자 작업대에 노출한다. 012 이전 DB도
  // 읽기 화면 전체가 깨지지 않도록 마이그레이션 존재 여부를 먼저 확인한다.
  const hasOrgRegistry = Boolean(db.prepare(
    `SELECT 1 FROM sqlite_master WHERE type='table' AND name='org_source_review'`,
  ).get());
  const orgSourceSnapshot = hasOrgRegistry ? db.prepare(
    `SELECT s.snapshot_id AS snapshotId, s.snapshot_key AS snapshotKey,
            s.schema_version AS schemaVersion, s.captured_at AS capturedAt,
            s.source_url AS sourceUrl, s.source_checksum AS sourceChecksum,
            s.payload_checksum AS payloadChecksum, s.record_count AS recordCount,
            s.import_file AS importFile, s.extraction_method AS extractionMethod,
            s.status AS snapshotStatus, c.source_id AS sourceId,
            c.source_code AS sourceCode, c.name AS sourceName, c.base_url AS baseUrl
       FROM org_source_snapshot s
       JOIN org_source_catalog c ON c.source_id=s.source_id
      WHERE c.source_code='KMU_OFFICIAL_ORG_WEB'
        AND c.status='ACTIVE' AND s.status IN ('IMPORTED','VALIDATED')
      ORDER BY s.captured_at DESC, s.snapshot_id DESC LIMIT 1`,
  ).get() as any : null;
  const orgSourceNodes = orgSourceSnapshot ? db.prepare(
    `SELECT n.raw_node_id AS id, r.review_id AS reviewId,
            n.snapshot_id AS snapshotId, n.source_node_key AS sourceNodeKey,
            n.parent_source_node_key AS parentSourceNodeKey,
            parent.name_raw AS parentName, n.name_raw AS rawName,
            n.detail_url AS detailUrl, n.source_ordinal AS sourceOrdinal,
            r.review_status AS reviewStatus, r.canonical_name AS canonicalName,
            r.alias_target_raw_node_id AS aliasTargetNodeId,
            alias.name_raw AS aliasTargetRawName,
            r.legal_employer_code AS legalEmployerCode,
            r.staffing_unit_status AS staffingUnitStatus,
            r.individual_eval_unit_status AS individualEvalUnitStatus,
            r.dept_performance_unit_status AS deptPerformanceUnitStatus,
            r.reward_population_status AS rewardPopulationStatus,
            r.review_note AS reviewNote, r.reviewed_at AS reviewedAt,
            r.row_version AS rowVersion
       FROM org_source_raw_node n
       JOIN org_source_review r ON r.raw_node_id=n.raw_node_id
       LEFT JOIN org_source_raw_node parent
         ON parent.snapshot_id=n.snapshot_id
        AND parent.source_node_key=n.parent_source_node_key
       LEFT JOIN org_source_raw_node alias ON alias.raw_node_id=r.alias_target_raw_node_id
      WHERE n.snapshot_id=?
      ORDER BY n.source_ordinal, n.raw_node_id`,
  ).all(orgSourceSnapshot.snapshotId) as any[] : [];
  const orgReviewCounts = {
    total: orgSourceNodes.length,
    pending: orgSourceNodes.filter((n) => n.reviewStatus === "PENDING").length,
    include: orgSourceNodes.filter((n) => n.reviewStatus === "INCLUDE").length,
    container: orgSourceNodes.filter((n) => n.reviewStatus === "CONTAINER").length,
    alias: orgSourceNodes.filter((n) => n.reviewStatus === "ALIAS").length,
    exclude: orgSourceNodes.filter((n) => n.reviewStatus === "EXCLUDE").length,
    scopeReview: orgSourceNodes.filter((n) => [
      n.staffingUnitStatus,
      n.individualEvalUnitStatus,
      n.deptPerformanceUnitStatus,
      n.rewardPopulationStatus,
    ].includes("REVIEW")).length,
  };

  // DEMO 인력설계는 공식 조직원장과 dim_person을 변경하지 않는 sidecar다.
  // 013 전 DB에서도 관리자 전체 페이지가 깨지지 않도록 독립적으로 감지한다.
  const hasDemoStaffing = Boolean(db.prepare(
    `SELECT 1 FROM sqlite_master WHERE type='table' AND name='demo_org_plan'`,
  ).get()) && Boolean(db.prepare(
    `SELECT 1 FROM sqlite_master WHERE type='view' AND name='v_demo_staffing_preview'`,
  ).get());
  const legacyStaffing = db.prepare(
    `SELECT COUNT(*) AS personCount, COUNT(DISTINCT org_id) AS orgCount
       FROM dim_person
      WHERE person_type='STAFF' AND status='ACTIVE' AND person_code LIKE 'S-%'`,
  ).get() as { personCount: number; orgCount: number };
  let demoStaffing: any = {
    available: hasDemoStaffing,
    scenario: null,
    legacy: legacyStaffing,
    plans: [],
    sizeBands: [],
    counts: {
      rawTotal: 0,
      included: 0,
      primary: 0,
      reviewRequired: 0,
      excluded: 0,
      plannedHeadcount: 0,
      officialRegistryWrites: 0,
      actualProjection: 0,
      sourceReviewDrift: 0,
      byBand: {},
    },
    roleCounts: [],
    previewSample: [],
  };
  if (hasDemoStaffing) {
    const demoScenario = db.prepare(
      `SELECT scenario_id AS id, scenario_code AS code, name, scenario_kind AS kind,
              as_of_date AS asOfDate, source_snapshot_id AS sourceSnapshotId,
              seed_key AS seedKey, generator_version AS generatorVersion,
              status, data_class AS dataClass, max_preview_people AS maxPreviewPeople,
              input_checksum AS inputChecksum, preview_checksum AS previewChecksum,
              previewed_at AS previewedAt, row_version AS rowVersion
         FROM demo_scenario
        WHERE scenario_code='DEMO_ORG_2026_H2_V1'
        LIMIT 1`,
    ).get() as any;
    if (demoScenario) {
      const sizeBands = db.prepare(
        `SELECT band_code AS code, label, min_headcount AS minHeadcount,
                default_headcount AS baseHeadcount, max_headcount AS maxHeadcount,
                min_headcount-default_headcount AS minAdjustment,
                max_headcount-default_headcount AS maxAdjustment,
                assumption_note AS assumptionNote, row_version AS rowVersion
           FROM demo_org_size_band
          WHERE scenario_id=? ORDER BY default_headcount, band_code`,
      ).all(demoScenario.id) as any[];
      const demoPlans = db.prepare(
        `SELECT p.scenario_org_id AS id, p.scenario_id AS scenarioId,
                p.org_plan_code AS orgPlanCode, p.source_kind AS sourceKind,
                p.raw_node_id AS rawNodeId,
                COALESCE(n.source_node_key,p.org_plan_code) AS sourceNodeKey,
                COALESCE(n.name_raw,p.display_name) AS rawName,
                n.detail_url AS detailUrl, p.display_name AS displayName,
                p.candidate_group AS candidateClass,
                p.assumption_basis AS candidateReason,
                p.plan_status AS inclusionStatus, p.band_code AS sizeBandCode,
                p.headcount_adjustment AS headcountAdjustment,
                COALESCE(p.evaluation_group_code,'DEMO_NOT_EVALUATED') AS evaluationGroup,
                p.assumption_basis AS assumptionNote,
                COALESCE(r.review_status,p.source_review_status,'PENDING') AS officialReviewStatus,
                p.source_review_status AS sourceReviewStatus,
                p.source_review_row_version AS sourceReviewRowVersion,
                r.row_version AS currentSourceReviewRowVersion,
                p.row_version AS rowVersion
           FROM demo_org_plan p
           LEFT JOIN org_source_raw_node n ON n.raw_node_id=p.raw_node_id
           LEFT JOIN org_source_review r ON r.raw_node_id=p.raw_node_id
          WHERE p.scenario_id=? AND p.source_kind='OFFICIAL_RAW'
          ORDER BY COALESCE(n.source_ordinal,999999),p.scenario_org_id`,
      ).all(demoScenario.id) as any[];
      const previewRows = db.prepare(
        `SELECT v.scenario_org_id AS planId, v.staff_ordinal AS personOrdinal,
                v.display_name AS displayName, n.source_node_key AS sourceNodeKey,
                n.name_raw AS rawName, v.synthetic_role AS roleCode,
                v.evaluation_group_code AS evaluationGroup,
                v.job_grade AS jobGrade, v.position_code AS positionCode
           FROM v_demo_staffing_preview v
           LEFT JOIN org_source_raw_node n ON n.raw_node_id=v.raw_node_id
          WHERE v.scenario_id=?
          ORDER BY v.scenario_org_id,v.staff_ordinal LIMIT 20`,
      ).all(demoScenario.id) as any[];
      const roleCounts = db.prepare(
        `SELECT synthetic_role AS roleCode, COUNT(*) AS count
           FROM v_demo_staffing_preview WHERE scenario_id=?
          GROUP BY synthetic_role ORDER BY MIN(staff_ordinal),synthetic_role`,
      ).all(demoScenario.id) as any[];
      const rawTotal = Number((db.prepare(
        `SELECT COUNT(*) AS n FROM org_source_raw_node WHERE snapshot_id=?`,
      ).get(demoScenario.sourceSnapshotId) as any)?.n ?? 0);
      const byBand: Record<string, number> = {};
      for (const planRow of demoPlans) {
        if (planRow.inclusionStatus === "INCLUDED" && planRow.sizeBandCode) {
          byBand[planRow.sizeBandCode] = (byBand[planRow.sizeBandCode] ?? 0) + 1;
        }
      }
      demoStaffing = {
        available: true,
        scenario: demoScenario,
        legacy: legacyStaffing,
        plans: demoPlans,
        sizeBands,
        counts: {
          rawTotal,
          included: demoPlans.filter((p) => p.inclusionStatus === "INCLUDED").length,
          primary: demoPlans.filter((p) => p.candidateClass === "PRIMARY").length,
          reviewRequired: demoPlans.filter((p) => p.candidateClass === "REVIEW_REQUIRED").length,
          excluded: demoPlans.filter((p) => p.inclusionStatus === "EXCLUDED").length,
          plannedHeadcount: Number((db.prepare(
            `SELECT COUNT(*) AS n FROM v_demo_staffing_preview WHERE scenario_id=?`,
          ).get(demoScenario.id) as any)?.n ?? 0),
          // 2A는 preview만 제공하며 실제 투영 테이블/명령이 존재하지 않는다.
          officialRegistryWrites: 0,
          actualProjection: 0,
          sourceReviewDrift: demoPlans.filter((p) => p.sourceReviewStatus !== p.officialReviewStatus
            || p.sourceReviewRowVersion !== p.currentSourceReviewRowVersion).length,
          byBand,
        },
        roleCounts,
        previewSample: previewRows,
      };
    }
  }

  const policies = db.prepare(
    `SELECT policy_id AS id, policy_code AS code, version_label AS versionLabel, name, status,
            score_basis AS scoreBasis, population_unit AS populationUnit,
            ranking_direction AS rankingDirection, quota_rounding AS quotaRounding,
            tie_policy AS tiePolicy, minimum_population AS minimumPopulation,
            baseline_code AS baselineCode, baseline_semantics AS baselineSemantics,
            rate_table_id AS rateTableId, budget_cap_krw AS budgetCapKrw,
            clawback_mode AS clawbackMode, decision_note AS decisionNote, row_version AS rowVersion
       FROM reward_policy ORDER BY policy_id DESC`,
  ).all() as any[];
  const activePolicy = policies.find((p) => p.status === "DRAFT") ?? policies[0];
  const bands = activePolicy ? db.prepare(
    `SELECT band_id AS id, policy_id AS policyId, band_code AS code, label,
            lower_percentile AS lowerPercentile, upper_percentile AS upperPercentile,
            multiplier_bps AS multiplierBps, sort_order AS sortOrder, row_version AS rowVersion
       FROM reward_policy_band WHERE policy_id=? ORDER BY sort_order`,
  ).all(activePolicy.id) as any[] : [];

  const rateTables = db.prepare(
    `SELECT rate_table_id AS id, table_code AS code, version_label AS versionLabel, name, source_title AS sourceTitle,
            source_ref AS sourceRef, source_checksum AS sourceChecksum, amount_period AS amountPeriod,
            reference_month AS referenceMonth, reference_day AS referenceDay,
            baseline_mapping AS baselineMapping, status, note, row_version AS rowVersion
       FROM bnd_rate_table ORDER BY rate_table_id DESC`,
  ).all() as any[];
  const activeRateTable = rateTables.find((t) => t.id === activePolicy?.rateTableId) ?? rateTables[0];
  const bndRates = activeRateTable ? db.prepare(
    `SELECT rate_id AS id, rate_table_id AS tableId, source_row_no AS sourceRowNo,
            occupation_label AS occupationLabel, grade_label AS gradeLabel,
            annual_amount_krw AS annualAmountKrw, match_code AS matchCode,
            source_occupation_label AS sourceOccupationLabel, source_grade_label AS sourceGradeLabel,
            source_annual_amount_krw AS sourceAnnualAmountKrw, row_origin AS rowOrigin,
            is_active AS isActive, row_version AS rowVersion
       FROM bnd_rate_source_row WHERE rate_table_id=? ORDER BY source_row_no`,
  ).all(activeRateTable.id) as any[] : [];

  const deptCycles = db.prepare(
    `SELECT dept_cycle_id AS id, cycle_code AS code, name, status, score_method_version AS scoreMethodVersion
       FROM dept_eval_cycle ORDER BY dept_cycle_id DESC`,
  ).all() as any[];
  const activeDeptCycle = deptCycles[0];
  const deptCohort = activeDeptCycle ? db.prepare(
    `SELECT c.cohort_member_id AS id,c.dept_cycle_id AS cycleId,c.org_id AS orgId,o.name AS orgName,
            c.eligibility,c.reason,c.row_version AS rowVersion
       FROM dept_eval_cohort_member c JOIN dim_org o ON o.org_id=c.org_id
      WHERE c.dept_cycle_id=? ORDER BY CASE c.eligibility WHEN 'INCLUDED' THEN 0 ELSE 1 END,o.name`,
  ).all(activeDeptCycle.id) as any[] : [];
  const deptScores = activeDeptCycle ? db.prepare(
    `SELECT r.dept_result_id AS id, r.dept_cycle_id AS cycleId, r.org_id AS orgId, o.name AS orgName,
            r.raw_score AS rawScore, r.standardized_score AS standardizedScore, r.status,
            r.score_precision AS scorePrecision, r.row_version AS rowVersion
       FROM dept_eval_result r JOIN dim_org o ON o.org_id=r.org_id
      WHERE r.dept_cycle_id=? ORDER BY r.standardized_score DESC`,
  ).all(activeDeptCycle.id) as any[] : [];

  const preview = activePolicy ? buildRewardPreview(
    deptScores.map((r) => ({ orgId: r.orgId, orgName: r.orgName, score: r.standardizedScore, status: r.status, scorePrecision: r.scorePrecision })),
    activePolicy,
    bands,
    deptCohort.filter((r) => r.eligibility === "INCLUDED").map((r) => r.orgId),
  ) : null;

  return {
    asOfDate,
    plan,
    items,
    kpis,
    targets,
    maps,
    assignments,
    orgs,
    people,
    orgRegistry: {
      available: hasOrgRegistry,
      snapshot: orgSourceSnapshot,
      nodes: orgSourceNodes,
      counts: orgReviewCounts,
    },
    demoStaffing,
    policies,
    activePolicy,
    bands,
    rateTables,
    activeRateTable,
    bndRates,
    deptCycles,
    activeDeptCycle,
    deptCohort,
    deptScores,
    preview,
    counts: {
      strategies: items.filter((i) => i.kind === "STRATEGY" && i.isActive).length,
      coreTasks: items.filter((i) => i.kind === "CORE_TASK" && i.isActive).length,
      executionTasks: items.filter((i) => i.kind === "EXECUTION_TASK" && i.isActive).length,
      officialKpis: kpis.filter((k) => k.isOfficial && k.isActive).length,
      unresolvedMaps: maps.filter((m) => m.isActive && m.targetType !== "ORG").length,
      unassignedMaps: maps.filter((m) => m.isActive && m.targetType === "ORG" && m.assignmentCount === 0).length,
      includedDeptCohort: deptCohort.filter((m) => m.eligibility === "INCLUDED").length,
    },
  };
}

export type PerformanceAdminData = ReturnType<typeof loadPerformanceAdminData>;
