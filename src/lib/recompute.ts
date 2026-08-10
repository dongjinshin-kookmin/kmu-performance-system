/**
 * R6 단일 재환산 소스 — (person,indicator,period) 의 fact_activity 전수를 core/scoring 엔진으로
 * 재집계해 raw/conv 를 산출한다. 읽기 전용(무쓰기): 어떤 것도 DB 에 쓰지 않는다.
 *
 * ★신규 계산 금지 — 배점·환산은 전부 엔진(*Explained) 호출. 정적검사 유지:
 *   (t) '.transaction(' 없음, (x) 'new Date(' 없음, (u) 인라인 계수식('.base *'·coef_value 산술) 없음.
 *
 * 생성기 activity.ts 의 raw/conv 규약과 정확히 동일:
 *   R01 raw=편수 · conv=Σpaper / R02 raw=권수 · conv=Σbook / R03 raw=건수 · conv=Σcw
 *   R04 raw=Σamount · conv=Σgrant / R11 raw=0 · conv=Σart / I01·I02 raw=건수 · conv=Σip
 *   I03·I04 raw=Σ내부건수 · conv=Σcw.
 * 예외:
 *   R10·E01 = param 무관·영속값(exact=true, 엔진 재계산 없이 영속 converted 반환)
 *   E02·E03(및 R05~R09·E06·S01~S03 등 입력 미영속 팬텀) = exact=false, 영속 converted 유지.
 */
import type BetterSqlite3 from "better-sqlite3";
import { Params } from "../core/scoring/params";
import {
  paperScoreExplained, grantScoreExplained, ipScoreExplained,
  bookScoreExplained, artScoreExplained, countWeightScore,
} from "../core/scoring/score";

export interface ConvResult {
  raw: number;
  conv: number;
  exact: boolean; // true=엔진 재계산 또는 param무관 영속값 / false=팬텀(입력 미영속, 영속 converted 유지)
}

// COUNT_WEIGHT 재구성 가능(attributes 키가 계수군과 정합) 지표 → coef_group.
const COUNT_WEIGHT_GROUP: Record<string, string> = { R03: "cw_R03", I03: "cw_I03", I04: "cw_I04" };

// param 무관·영속 지표(엔진 재계산 없이 영속 converted 반환, exact=true).
const PERSISTED_EXACT = new Set(["R10", "E01"]);

function parseJson(s: string | null | undefined): Record<string, unknown> {
  if (!s) return {};
  try { return JSON.parse(s) as Record<string, unknown>; } catch { return {}; }
}

/** attributes 중 수치형 카운트만 추출(문자열·배열·객체 제외). COUNT_WEIGHT 재구성 입력. */
function numericAttrs(attrs: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(attrs)) if (typeof v === "number") out[k] = v;
  return out;
}

/** 영속 PERSON 지표점수(fact_indicator_score) 반환. 없으면 0. */
function persisted(
  db: BetterSqlite3.Database, personId: number, indicatorId: string, periodId: number, pv: number, exact: boolean
): ConvResult {
  const row = db.prepare(
    `SELECT raw_value r, converted_score c FROM fact_indicator_score
     WHERE indicator_id=? AND person_id=? AND period_id=? AND param_version_id=? AND grain='PERSON'`
  ).get(indicatorId, personId, periodId, pv) as { r: number | null; c: number | null } | undefined;
  return { raw: row?.r ?? 0, conv: row?.c ?? 0, exact };
}

/**
 * (person,indicator,period) converted 재환산. claim_status<>'REJECTED' 활동 전수를 엔진으로 재집계.
 * 활동은 activity_id 오름차순(=생성기 삽입순)으로 합산해 부동소수 합 순서까지 등가 재현한다.
 */
export function convertedScoreOf(
  db: BetterSqlite3.Database, personId: number, indicatorId: string, periodId: number, params: Params
): ConvResult {
  const pv = params.version;

  // param 무관·영속(재계산 없이 영속값).
  if (PERSISTED_EXACT.has(indicatorId)) return persisted(db, personId, indicatorId, periodId, pv, true);

  const acts = db.prepare(
    `SELECT activity_id, attributes FROM fact_activity
     WHERE person_id=? AND indicator_id=? AND period_id=? AND claim_status<>'REJECTED'
     ORDER BY activity_id`
  ).all(personId, indicatorId, periodId) as { activity_id: number; attributes: string | null }[];

  // 활동 미영속(E02·E03·R05~R09·S03 등 팬텀) → 영속 converted 유지, exact=false.
  if (acts.length === 0) return persisted(db, personId, indicatorId, periodId, pv, false);

  let raw = 0, conv = 0;

  if (indicatorId === "R01") {
    for (const a of acts) {
      const pr = db.prepare(
        `SELECT if_band, author_role, author_n, author_k, is_fusion FROM act_paper WHERE activity_id=?`
      ).get(a.activity_id) as
        | { if_band: string; author_role: string; author_n: number; author_k: number; is_fusion: number }
        | undefined;
      if (!pr) continue;
      raw += 1;
      conv += paperScoreExplained(
        { if_band: pr.if_band, author_role: pr.author_role, author_n: pr.author_n, author_k: pr.author_k, is_fusion: !!pr.is_fusion },
        params
      ).score;
    }
    return { raw, conv, exact: true };
  }

  if (indicatorId === "R04") {
    for (const a of acts) {
      const g = db.prepare(
        `SELECT amount_won, role, researcher_n FROM act_grant WHERE activity_id=?`
      ).get(a.activity_id) as { amount_won: number; role: string; researcher_n: number } | undefined;
      if (!g) continue;
      const at = parseJson(a.attributes);
      raw += g.amount_won;
      conv += grantScoreExplained(
        { amount_won: g.amount_won, kind: String(at.kind ?? ""), role: g.role, researcher_n: g.researcher_n },
        params
      ).score;
    }
    return { raw, conv, exact: true };
  }

  if (indicatorId === "I01" || indicatorId === "I02") {
    for (const a of acts) {
      const ip = db.prepare(
        `SELECT ip_kind, inventor_share, income_won FROM act_ip WHERE activity_id=?`
      ).get(a.activity_id) as { ip_kind: string; inventor_share: number; income_won: number | null } | undefined;
      if (!ip) continue;
      raw += 1;
      conv += ipScoreExplained(
        { ip_kind: ip.ip_kind, inventor_share: ip.inventor_share, income_won: indicatorId === "I02" ? ip.income_won : null },
        params
      ).score;
    }
    return { raw, conv, exact: true };
  }

  if (indicatorId === "R02") {
    for (const a of acts) {
      const at = parseJson(a.attributes);
      raw += 1;
      conv += bookScoreExplained(String(at.kind ?? ""), Number(at.authors_m ?? 1), params).score;
    }
    return { raw, conv, exact: true };
  }

  if (indicatorId === "R11") {
    // 생성기 규약: score("R11", year, 0, r11) — raw 고정 0.
    for (const a of acts) {
      const at = parseJson(a.attributes);
      conv += artScoreExplained(Number(at.base ?? 0), Number(at.participants ?? 1), params).score;
    }
    return { raw: 0, conv, exact: true };
  }

  const cwGroup = COUNT_WEIGHT_GROUP[indicatorId];
  if (cwGroup) {
    for (const a of acts) {
      const nums = numericAttrs(parseJson(a.attributes));
      for (const v of Object.values(nums)) raw += v;
      conv += countWeightScore(nums, cwGroup, params);
    }
    return { raw, conv, exact: true };
  }

  // 재구성 불가(E06·S01·S02 등 attributes 형상 미정합) → 영속 converted 유지, exact=false.
  return persisted(db, personId, indicatorId, periodId, pv, false);
}
