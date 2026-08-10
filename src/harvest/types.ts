/**
 * 하베스트 골격 타입 (Stage 3 수집 MOCK).
 * 어댑터는 외부/내부 소스의 원형상 레코드를 창(window)·커서·예산(budget) 규약으로 페이지네이션하고,
 * 노멀라이저는 소스별 payload 를 지표 라우팅 + 후보(candidate) + 정규화 속성(NormalizedActivity)으로 접는다.
 * 정규화 속성은 그대로 staging_activity.proposed_attributes 로 직렬화되어 dedup 재계산의 기준이 된다.
 */

/** 수집 창(포함 경계, ISO yyyy-mm-dd). null = 무제한. */
export interface HarvestWindow {
  from: string | null;
  to: string | null;
}

/** 소스 원형상 1건. sourceRecordId 는 소스 내 안정 식별자(재수집 시 동일). */
export interface RawRecord {
  sourceRecordId: string;
  payload: Record<string, any>;
}

/** 어댑터 fetch 결과. exhausted=false 면 nextCursor 로 재개(PARTIAL). */
export interface FetchResult {
  records: RawRecord[];
  nextCursor: string | null;
  exhausted: boolean;
}

/** 하베스터 어댑터: 소스 1종의 창·커서·예산 페치. 순수 조회(fact_* 미변경). */
export interface HarvesterAdapter {
  sourceKey: string;
  fetch(win: HarvestWindow, cursor: string | null, budget: number): FetchResult;
}

/** dedup 키 계산 입력이자 proposed_attributes 로 저장되는 정규화 속성. */
export interface NormalizedActivity {
  title?: string;
  year?: number;
  doi?: string;
  ip_number?: string;
  project_no?: string;
  issn?: string;
  volume?: number;
  startPage?: number;
  attributes?: Record<string, any>;
  [k: string]: any;
}

/** 노멀라이저 산출: 지표(indicator_source_map 라우팅)·후보 표시명/소속·정규화 속성. */
export interface NormalizeResult {
  indicatorId: string | null;
  candidateName: string | null;
  candidateAffil: string | null;
  attrs: NormalizedActivity;
}

/** payload → NormalizeResult. sourceKey 로 소스별 원형상을 분기한다. */
export interface Normalizer {
  normalize(sourceKey: string, raw: RawRecord): NormalizeResult;
}
