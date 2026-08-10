/**
 * 영역 표준화 → 트랙 가중 → 종합점수 + 가점.
 * 절대 합산형 기본(01 §1.3): std = 영역원점수 / 영역기준상수 × 100 (하드실링 200).
 */
import { Params, coefVal } from "./params";
import { Explanation } from "./explain";

export const HARD_CEILING = 200;
export type Area = "R" | "E" | "I" | "S";
export const AREAS: Area[] = ["R", "E", "I", "S"];

export function standardize(raw: number, benchmark: number): number {
  if (benchmark <= 0) return 0;
  return Math.min((raw / benchmark) * 100, HARD_CEILING);
}

export interface AreaResult {
  area: Area;
  raw: number;
  benchmark: number;
  std: number;
  weight: number;
  weighted: number;
}

export function computeComposite(
  areaRaw: Record<Area, number>,
  benchmarks: Record<Area, number>,
  weights: Record<Area, number>
): { areas: AreaResult[]; composite: number } {
  const areas: AreaResult[] = AREAS.map((a) => {
    const std = standardize(areaRaw[a], benchmarks[a]);
    const weighted = (std * weights[a]) / 100;
    return { area: a, raw: areaRaw[a], benchmark: benchmarks[a], std, weight: weights[a], weighted };
  });
  const composite = areas.reduce((s, x) => s + x.weighted, 0);
  return { areas, composite };
}

/** 신설 2단계 가점 5종 (v1.2 §13: R05·R07·R08·E06·I04). 개별·합 상한 param bonus_cap. */
export interface BonusInputs {
  fwci: number;      // R05
  intlRatio: number; // R07
  oaRatio: number;   // R08 (v1.2 신규 승격)
  e06Count: number;  // E06
  startupCount: number; // I04(창업 신설분)
}
/** 가점 5종의 단위환산 상수·표시라벨(짧은 고정). 계산 상수는 여기 한 곳에서만 관리. */
const BONUS_SPECS: { key: string; label: string; unit: number; raw: (b: BonusInputs) => number; metric: (b: BonusInputs) => number }[] = [
  { key: "R05", label: "FWCI", unit: 1.5, raw: (b) => Math.max(0, b.fwci - 1.0), metric: (b) => b.fwci },
  { key: "R07", label: "국제공동", unit: 3.0, raw: (b) => b.intlRatio, metric: (b) => b.intlRatio },
  { key: "R08", label: "오픈액세스", unit: 2.0, raw: (b) => b.oaRatio, metric: (b) => b.oaRatio },
  { key: "E06", label: "AI·디지털", unit: 0.25, raw: (b) => b.e06Count, metric: (b) => b.e06Count },
  { key: "I04", label: "창업지도", unit: 0.5, raw: (b) => b.startupCount, metric: (b) => b.startupCount },
];

/** 신설 2단계 가점 5종을 팩터로 산출. 개별 상한(bonus_cap.<key>)·합 상한(bonus_cap.total) 적용. */
export function computeBonusExplained(b: BonusInputs, p: Params): Explanation {
  const cap = (k: string) => coefVal(p, "bonus_cap", k, 0);
  const factors = BONUS_SPECS.map((s) => {
    const c = cap(s.key);
    const pts = clamp(s.raw(b) * s.unit, 0, c);
    return {
      key: s.key, label: s.label, value: pts, kind: "addend" as const,
      source: { paramGroup: "bonus_cap", paramKey: s.key, paramVersion: p.version },
      detail: { unit: s.unit, cap: c, metric: s.metric(b) },
    };
  });
  const raw = factors.reduce((sum, f) => sum + f.value, 0);
  const totalCap = cap("total");
  const score = Math.min(raw, totalCap);
  return {
    score, formula: "BONUS_SUM", combine: "sum", factors,
    capApplied: raw > totalCap ? { key: "total", cap: totalCap, before: raw } : null,
  };
}

export function computeBonus(b: BonusInputs, p: Params): { total: number; parts: Record<string, number> } {
  const e = computeBonusExplained(b, p);
  const parts: Record<string, number> = {};
  for (const f of e.factors) parts[f.key] = f.value;
  return { total: e.score, parts };
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}
