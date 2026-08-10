import crypto from "node:crypto";

export const DEMO_STAFFING_RULE_VERSION = "KMU_DEMO_STAFF_V1";
export const OFFICIAL_ORG_SOURCE_CODE = "KMU_OFFICIAL_ORG_WEB";
export const OFFICIAL_ORG_SOURCE_CHECKSUM = "9bf4904bf5211ebeab60218ab97a63404e2a735ea01361c96b2737e99a920ff8";
export const OFFICIAL_ORG_RECORD_COUNT = 330;

export type DemoCandidateClass =
  | "PRIMARY"
  | "REVIEW_REQUIRED"
  | "CONTAINER_LOCATION"
  | "DEFAULT_EXCLUDED";

export type DemoOrgCategory =
  | "CENTRAL_TEAM"
  | "CENTRAL_DIRECT_OFFICE"
  | "CENTRAL_CENTER"
  | "CENTRAL_PROGRAM"
  | "CENTRAL_CONTAINER"
  | "FUNCTIONAL_ROOM"
  | "COLLEGE_AFFAIRS"
  | "ACADEMIC_SUPPORT"
  | "COLLEGE_CONTAINER"
  | "TEACHING_UNIT"
  | "GRAD_ADMIN"
  | "GRAD_CONTAINER"
  | "AFFILIATE"
  | "RESEARCH_INSTITUTE"
  | "CONT_EDU"
  | "EXTERNAL_SCOPE";

export type DemoSizeBandCode = "DEMO_S" | "DEMO_M" | "DEMO_L" | "DEMO_V";

export type DemoEvaluationGroup =
  | "DEMO_CENTRAL"
  | "DEMO_ACADEMIC_ADMIN"
  | "DEMO_GRADUATE_ADMIN"
  | "DEMO_AFFILIATE_FACILITY"
  | "DEMO_NOT_EVALUATED";

export interface OfficialOrgRawNode {
  rawNodeId: number;
  sourceNodeKey: string;
  nameRaw: string;
}
export interface DemoSizeBandDefinition {
  code: DemoSizeBandCode;
  label: string;
  baseHeadcount: number;
  minHeadcount: number;
  maxHeadcount: number;
  adjustmentSpan: 1 | 2;
  note: string;
}

export interface DemoOrgPlanDefinition {
  rawNodeId: number;
  sourceNodeKey: string;
  nameRaw: string;
  category: DemoOrgCategory;
  candidateClass: DemoCandidateClass;
  inclusionStatus: "INCLUDED" | "EXCLUDED";
  evaluationGroup: DemoEvaluationGroup;
  sizeBandCode: DemoSizeBandCode | null;
  adjustment: number;
  plannedHeadcount: number;
  requiresInternalReview: boolean;
  note: string;
}

export const DEMO_SIZE_BANDS: readonly DemoSizeBandDefinition[] = [
  {
    code: "DEMO_S",
    label: "DEMO 소형",
    baseHeadcount: 3,
    minHeadcount: 2,
    maxHeadcount: 4,
    adjustmentSpan: 1,
    note: "DEMO_ASSUMPTION: 역할·예외 화면 검증용 3명 기준(실제 인원 추정 아님)",
  },
  {
    code: "DEMO_M",
    label: "DEMO 중형",
    baseHeadcount: 4,
    minHeadcount: 3,
    maxHeadcount: 5,
    adjustmentSpan: 1,
    note: "DEMO_ASSUMPTION: 역할·예외 화면 검증용 4명 기준(실제 인원 추정 아님)",
  },
  {
    code: "DEMO_L",
    label: "DEMO 대형",
    baseHeadcount: 5,
    minHeadcount: 4,
    maxHeadcount: 6,
    adjustmentSpan: 1,
    note: "DEMO_ASSUMPTION: 역할·예외 화면 검증용 5명 기준(실제 인원 추정 아님)",
  },
  {
    code: "DEMO_V",
    label: "DEMO 변동형",
    baseHeadcount: 4,
    minHeadcount: 2,
    maxHeadcount: 6,
    adjustmentSpan: 2,
    note: "DEMO_ASSUMPTION: 부속·시설의 다양한 화면 사례용 2~6명(실제 인원 추정 아님)",
  },
] as const;

// 홈페이지 이름을 매 실행마다 다시 추론하지 않는다. 2026-08-10 공식 raw snapshot의 deptCd를
// 사람이 검토한 명시적 기준선이며, 새 코드·누락·중복은 buildDemoOrgPlans가 즉시 거부한다.
export const EXPLICIT_DEPT_CODES: Readonly<Record<DemoOrgCategory, readonly string[]>> = {
  CENTRAL_TEAM: ["10072", "10074", "10082", "10084", "10197", "10142", "10242", "10246", "10092", "10125", "10112", "10351", "10352", "10164", "10217", "10180", "10152", "10153", "10376", "10278", "10225", "10056", "10226", "10302", "10391"],
  CENTRAL_DIRECT_OFFICE: ["10003"],
  CENTRAL_CENTER: ["10064", "10369", "10238", "10198", "10347", "10372", "10373", "10350", "10177"],
  CENTRAL_PROGRAM: ["10264", "10328", "10345", "10384", "10275", "10295", "10343", "10216", "10370", "10375", "10054", "10294", "10364", "10382"],
  CENTRAL_CONTAINER: ["10070", "10080", "10195", "10140", "10240", "10090", "10057", "10075", "10150"],
  FUNCTIONAL_ROOM: ["10243", "10094", "10095", "10096", "10269", "10270", "10167", "10155"],
  COLLEGE_AFFAIRS: ["20286", "20011", "20048", "20058", "20629", "20159", "20472", "20224", "20249", "20343", "20469", "20392", "20616", "20582", "20429"],
  ACADEMIC_SUPPORT: ["20644", "20247", "20587", "20409", "20410"],
  COLLEGE_CONTAINER: ["20279", "20010", "20047", "20057", "20628", "20158", "20285", "20223", "20248", "20340", "20284", "20391", "20615", "20622", "20581", "20428"],
  TEACHING_UNIT: ["20287", "20288", "20289", "20290", "20291", "20292", "20607", "20296", "20504", "20273", "20274", "20531", "20532", "20533", "20301", "20546", "20606", "20608", "20609", "20557", "20568", "20049", "20050", "20051", "20435", "20376", "20377", "20630", "20632", "20633", "20634", "20635", "20636", "20637", "20638", "20639", "20640", "20642", "20643", "20161", "20162", "20166", "20167", "20164", "20453", "20371", "20419", "20540", "20473", "20474", "20475", "20510", "20511", "20512", "20477", "20478", "20612", "20225", "20226", "20227", "20228", "20229", "20231", "20232", "20233", "20234", "20421", "20422", "20236", "20513", "20514", "20515", "20341", "20344", "20534", "20384", "20613", "20541", "20386", "20387", "20575", "20470", "20471", "20542", "20543", "20393", "20394", "20614", "20617", "20618", "20619", "20620", "20621", "20583", "20584", "20585", "20576", "20577", "20578", "20430", "20434", "20442", "20443", "20444", "20445", "20446", "20447", "20491", "20492", "20493", "20494", "20495", "20496", "20497", "20498", "20499", "20500", "20501", "20502", "20503", "20509", "20536", "20556"],
  GRAD_ADMIN: ["36315"],
  GRAD_CONTAINER: ["30001", "36373", "30073", "36418", "30091", "30120", "30147", "30704", "30180", "30201", "30207", "30424", "30227", "30701", "36272", "36379", "36401"],
  AFFILIATE: ["40069", "40083", "40086", "40024", "40053", "40055", "40057", "40061", "40070", "40027", "40001"],
  RESEARCH_INSTITUTE: ["50001", "50003", "50004", "50006", "50007", "50008", "50009", "50010", "50011", "50012", "50016", "50015", "50017", "50019", "50020", "50029", "50024", "50025", "50026", "50005", "50014", "50028", "50031", "50033", "50035", "50032", "50036", "50038", "50040", "50041", "50044", "50046", "50048", "50050", "50051", "50052", "50053", "50055", "50056", "50057", "50058", "50060", "50061", "50062", "50064", "50065", "50066", "50068", "50069", "50070", "50071", "50072", "50073", "50074", "50075", "50076", "50077", "50078", "50079", "50080", "50081", "50082", "50083", "50084", "50085", "50086", "50087", "50088", "50089", "50090", "50091", "50092"],
  CONT_EDU: ["60048", "60046"],
  EXTERNAL_SCOPE: ["80004", "80005"],
} as const;

type CategoryRule = {
  candidateClass: DemoCandidateClass;
  evaluationGroup: DemoEvaluationGroup;
  sizeBandCode: DemoSizeBandCode | null;
  requiresInternalReview: boolean;
  rationale: string;
};

const CATEGORY_RULES: Readonly<Record<DemoOrgCategory, CategoryRule>> = {
  CENTRAL_TEAM: { candidateClass: "PRIMARY", evaluationGroup: "DEMO_CENTRAL", sizeBandCode: "DEMO_M", requiresInternalReview: true, rationale: "홈페이지 명칭상 중앙 운영팀" },
  CENTRAL_DIRECT_OFFICE: { candidateClass: "PRIMARY", evaluationGroup: "DEMO_CENTRAL", sizeBandCode: "DEMO_S", requiresInternalReview: true, rationale: "홈페이지 명칭상 중앙 직속 실" },
  CENTRAL_CENTER: { candidateClass: "PRIMARY", evaluationGroup: "DEMO_CENTRAL", sizeBandCode: "DEMO_M", requiresInternalReview: true, rationale: "홈페이지 명칭상 중앙 서비스센터" },
  CENTRAL_PROGRAM: { candidateClass: "REVIEW_REQUIRED", evaluationGroup: "DEMO_CENTRAL", sizeBandCode: "DEMO_S", requiresInternalReview: true, rationale: "단·원·사업단·허브·연대는 상근인력·임시성·법인·하위조직 경계 확인 필요" },
  CENTRAL_CONTAINER: { candidateClass: "CONTAINER_LOCATION", evaluationGroup: "DEMO_NOT_EVALUATED", sizeBandCode: null, requiresInternalReview: true, rationale: "처는 하위 팀과 중복되지 않도록 컨테이너로 우선 분류" },
  FUNCTIONAL_ROOM: { candidateClass: "CONTAINER_LOCATION", evaluationGroup: "DEMO_NOT_EVALUATED", sizeBandCode: null, requiresInternalReview: true, rationale: "괄호 기능실은 독립 평가단위가 아닌 근무장소로 우선 분류" },
  COLLEGE_AFFAIRS: { candidateClass: "PRIMARY", evaluationGroup: "DEMO_ACADEMIC_ADMIN", sizeBandCode: "DEMO_L", requiresInternalReview: true, rationale: "홈페이지 명칭상 단과대 교학팀" },
  ACADEMIC_SUPPORT: { candidateClass: "REVIEW_REQUIRED", evaluationGroup: "DEMO_ACADEMIC_ADMIN", sizeBandCode: "DEMO_S", requiresInternalReview: true, rationale: "학사지원 기능은 직원배치·중복코드·평가선 확인 필요" },
  COLLEGE_CONTAINER: { candidateClass: "CONTAINER_LOCATION", evaluationGroup: "DEMO_NOT_EVALUATED", sizeBandCode: null, requiresInternalReview: true, rationale: "단과대 명칭은 교학팀과 구분되는 상위 컨테이너로 우선 분류" },
  TEACHING_UNIT: { candidateClass: "DEFAULT_EXCLUDED", evaluationGroup: "DEMO_NOT_EVALUATED", sizeBandCode: null, requiresInternalReview: true, rationale: "학부·학과·전공·교과는 상근 직원과 독립 평가선 근거가 있을 때만 포함" },
  GRAD_ADMIN: { candidateClass: "PRIMARY", evaluationGroup: "DEMO_GRADUATE_ADMIN", sizeBandCode: "DEMO_M", requiresInternalReview: true, rationale: "홈페이지에 명시된 대학원 행정팀" },
  GRAD_CONTAINER: { candidateClass: "CONTAINER_LOCATION", evaluationGroup: "DEMO_NOT_EVALUATED", sizeBandCode: null, requiresInternalReview: true, rationale: "대학원 명칭은 별도 행정팀 확인 전 상위 컨테이너로 분류" },
  AFFILIATE: { candidateClass: "REVIEW_REQUIRED", evaluationGroup: "DEMO_AFFILIATE_FACILITY", sizeBandCode: "DEMO_V", requiresInternalReview: true, rationale: "부속·시설은 상근인력·독립 평가단위·법인 확인 필요" },
  RESEARCH_INSTITUTE: { candidateClass: "DEFAULT_EXCLUDED", evaluationGroup: "DEMO_NOT_EVALUATED", sizeBandCode: null, requiresInternalReview: true, rationale: "연구소는 상근 직원과 직원평가 적용 근거가 있을 때만 포함" },
  CONT_EDU: { candidateClass: "REVIEW_REQUIRED", evaluationGroup: "DEMO_AFFILIATE_FACILITY", sizeBandCode: "DEMO_S", requiresInternalReview: true, rationale: "교육기관은 상근인력·독립 평가단위 확인 필요" },
  EXTERNAL_SCOPE: { candidateClass: "DEFAULT_EXCLUDED", evaluationGroup: "DEMO_NOT_EVALUATED", sizeBandCode: null, requiresInternalReview: true, rationale: "노조·생협은 고용주와 직원평가 적용범위 확인 전 제외" },
};

const BAND_BY_CODE = new Map(DEMO_SIZE_BANDS.map((band) => [band.code, band]));

function categoryIndex(): Map<string, DemoOrgCategory> {
  const result = new Map<string, DemoOrgCategory>();
  for (const [category, codes] of Object.entries(EXPLICIT_DEPT_CODES) as [DemoOrgCategory, readonly string[]][]) {
    for (const code of codes) {
      if (result.has(code)) throw new Error(`[demo-staffing] deptCd 중복 분류: ${code}`);
      result.set(code, category);
    }
  }
  if (result.size !== OFFICIAL_ORG_RECORD_COUNT) {
    throw new Error(`[demo-staffing] 명시적 deptCd 분류는 ${OFFICIAL_ORG_RECORD_COUNT}개여야 합니다: ${result.size}`);
  }
  return result;
}

const CATEGORY_BY_CODE = categoryIndex();

export function deterministicAdjustment(sourceNodeKey: string, span: 1 | 2): number {
  const digest = crypto.createHash("sha256").update(`${DEMO_STAFFING_RULE_VERSION}|${sourceNodeKey}`, "utf8").digest();
  return digest.readUInt32BE(0) % (span * 2 + 1) - span;
}

export function buildDemoOrgPlans(rawNodes: readonly OfficialOrgRawNode[]): DemoOrgPlanDefinition[] {
  if (rawNodes.length !== OFFICIAL_ORG_RECORD_COUNT) {
    throw new Error(`[demo-staffing] 공식 snapshot raw는 ${OFFICIAL_ORG_RECORD_COUNT}개여야 합니다: ${rawNodes.length}`);
  }
  const rawKeys = new Set<string>();
  for (const node of rawNodes) {
    if (rawKeys.has(node.sourceNodeKey)) throw new Error(`[demo-staffing] snapshot 내 중복 deptCd: ${node.sourceNodeKey}`);
    rawKeys.add(node.sourceNodeKey);
  }
  const missing = [...CATEGORY_BY_CODE.keys()].filter((code) => !rawKeys.has(code));
  const unexpected = [...rawKeys].filter((code) => !CATEGORY_BY_CODE.has(code));
  if (missing.length || unexpected.length) {
    throw new Error(`[demo-staffing] 공식 snapshot deptCd 기준선 불일치 — missing=${missing.join(",") || "-"} unexpected=${unexpected.join(",") || "-"}`);
  }

  return rawNodes.map((node) => {
    const category = CATEGORY_BY_CODE.get(node.sourceNodeKey)!;
    const rule = CATEGORY_RULES[category];
    const inclusionStatus = rule.candidateClass === "PRIMARY" || rule.candidateClass === "REVIEW_REQUIRED" ? "INCLUDED" : "EXCLUDED";
    const band = rule.sizeBandCode ? BAND_BY_CODE.get(rule.sizeBandCode)! : null;
    const adjustment = band ? deterministicAdjustment(node.sourceNodeKey, band.adjustmentSpan) : 0;
    const plannedHeadcount = band ? band.baseHeadcount + adjustment : 0;
    if (band && (plannedHeadcount < band.minHeadcount || plannedHeadcount > band.maxHeadcount)) {
      throw new Error(`[demo-staffing] ${node.sourceNodeKey} 계획인원이 ${band.code} 범위를 벗어났습니다.`);
    }
    const reviewLabel = rule.candidateClass === "PRIMARY"
      ? "내부확인=필수(직원배치·평가단위 승인 전)"
      : rule.candidateClass === "REVIEW_REQUIRED"
        ? "내부확인=필수(조직경계·법인·상근인력 우선검수)"
        : "내부확인=필수(재분류 근거가 있을 때만 변경)";
    return {
      rawNodeId: node.rawNodeId,
      sourceNodeKey: node.sourceNodeKey,
      nameRaw: node.nameRaw,
      category,
      candidateClass: rule.candidateClass,
      inclusionStatus,
      evaluationGroup: rule.evaluationGroup,
      sizeBandCode: rule.sizeBandCode,
      adjustment,
      plannedHeadcount,
      requiresInternalReview: rule.requiresInternalReview,
      note: `DEMO_ASSUMPTION | ${rule.rationale} | ${reviewLabel} | 실제 인원 추정 아님`,
    };
  });
}

export function classificationCounts(): Record<DemoCandidateClass, number> {
  const result: Record<DemoCandidateClass, number> = {
    PRIMARY: 0,
    REVIEW_REQUIRED: 0,
    CONTAINER_LOCATION: 0,
    DEFAULT_EXCLUDED: 0,
  };
  for (const category of CATEGORY_BY_CODE.values()) result[CATEGORY_RULES[category].candidateClass]++;
  return result;
}
