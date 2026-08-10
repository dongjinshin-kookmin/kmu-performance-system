/**
 * 지표 환산 엔진 (v1.2) — formula_type별 계산. 계수는 Params에서(하드코딩 금지).
 * 생성기(가상)와 런타임(앱) 공용(원칙 P6).
 *
 * 각 지표는 *Explained(→ Explanation: 점수 + 산출 팩터)를 1차로 계산하고,
 * 기존 순수 점수함수(paperScore 등)는 *Explained(...).score 얇은 래퍼로 유지한다.
 */
import { Params, coefVal } from "./params";
import { Explanation, ScoreFactor } from "./explain";

// ── 저자환산 f = 2/(N+k) (주저자·교신) / 1/(N+k) (공동), N≤max_n ──
export function authorFactor(role: string, n: number, k: number, p: Params): number {
  const maxN = coefVal(p, "author", "max_n", 15);
  const nn = Math.min(n, maxN);
  if (role === "SOLE") return 1.0;
  if (role === "FIRST" || role === "CORRESP") return 2 / (nn + k);
  return 1 / (nn + k);
}

export interface PaperInput {
  if_band: string;   // SNC/SCIE_P5.../KCI/DOM_GEN...
  author_role: string;
  author_n: number;
  author_k: number;
  is_fusion: boolean;
}

/** R01 단일 논문 = IF 계단배점 × 저자환산 × 융복합가산(×1.3) */
export function paperScoreExplained(pp: PaperInput, p: Params): Explanation {
  const base = coefVal(p, "paper_band", pp.if_band, 0);
  const f = authorFactor(pp.author_role, pp.author_n, pp.author_k, p);
  const mult = pp.is_fusion ? coefVal(p, "fusion", "mult", 1) : 1;
  const score = base * f * mult;
  const factors: ScoreFactor[] = [
    {
      key: "paper_band", label: "계단배점", value: base, kind: "base",
      source: { paramGroup: "paper_band", paramKey: pp.if_band, paramVersion: p.version },
      detail: { band: pp.if_band },
    },
    {
      key: "author_factor", label: "저자환산", value: f, kind: "multiplier",
      detail: { n: pp.author_n, k: pp.author_k, role: pp.author_role },
    },
  ];
  if (pp.is_fusion) {
    factors.push({
      key: "fusion_mult", label: "융복합", value: mult, kind: "multiplier",
      source: { paramGroup: "fusion", paramKey: "mult", paramVersion: p.version },
    });
  }
  return { score, formula: "PAPER_STEP", combine: "product", factors };
}
export function paperScore(pp: PaperInput, p: Params): number {
  return paperScoreExplained(pp, p).score;
}

// ── R02 저·역서 (종류별 배점 × 저자환산 1/min(M, book_max_n)) ──
/**
 * R02 도서 1건 = 종류배점 × 저자환산. 생성기 activity.ts R02 규약과 동일:
 *   base = coefVal(book, kind, 100);  f = M===1 ? 1 : 1/min(M, coefVal(author, book_max_n, 10)).
 * (activity.ts 는 리터럴 10 을 사용하나 book_max_n=10 이라 값 동일 — 여기서 파라미터로 단일화.)
 */
export function bookScoreExplained(kind: string, authorsM: number, p: Params): Explanation {
  const base = coefVal(p, "book", kind, 100);
  const maxN = coefVal(p, "author", "book_max_n", 10);
  const f = authorsM === 1 ? 1 : 1 / Math.min(authorsM, maxN);
  const score = base * f;
  return {
    score, formula: "BOOK_SHARE", combine: "product",
    factors: [
      {
        key: "book_base", label: "저서배점", value: base, kind: "base",
        source: { paramGroup: "book", paramKey: kind, paramVersion: p.version },
        detail: { kind },
      },
      {
        key: "book_share", label: "저자환산", value: f, kind: "multiplier",
        detail: { authorsM },
      },
    ],
  };
}
export function bookScore(kind: string, authorsM: number, p: Params): number {
  return bookScoreExplained(kind, authorsM, p).score;
}

// ── R04 연구비 (종류별 정액, 계열계수 없음) ──
export interface GrantInput {
  amount_won: number;
  kind: string;      // TECH_TRANSFER/REGIONAL/EXTERNAL/INDUSTRY/EQUIP_REVENUE
  role: string;      // PI/CO
  researcher_n: number;
}
export function grantScoreExplained(g: GrantInput, p: Params): Explanation {
  const unit = coefVal(p, "grant_kind", g.kind, 2);
  const r = Math.max(1, g.researcher_n);
  const f = g.role === "PI" ? 2 / (r + 1) : 1 / (r + 1);
  const millions = g.amount_won / 1_000_000;
  const score = millions * unit * f;
  return {
    score, formula: "GRANT_FLAT", combine: "product",
    factors: [
      { key: "grant_amount", label: "연구비", value: millions, kind: "base", detail: { amountWon: g.amount_won } },
      {
        key: "grant_unit", label: "종류단가", value: unit, kind: "multiplier",
        source: { paramGroup: "grant_kind", paramKey: g.kind, paramVersion: p.version },
      },
      { key: "role_factor", label: "역할환산", value: f, kind: "multiplier", detail: { role: g.role, researcherN: g.researcher_n } },
    ],
  };
}
export function grantScore(g: GrantInput, p: Params): number {
  return grantScoreExplained(g, p).score;
}

// ── I01/I02 특허·기술이전 ──
export interface IpInput {
  ip_kind: string;
  inventor_share: number;
  income_won: number | null;
}
export function ipScoreExplained(ip: IpInput, p: Params): Explanation {
  if (ip.ip_kind === "TECH_TRANSFER") {
    const millions = (ip.income_won ?? 0) / 1_000_000;
    const unit = coefVal(p, "ip_unit", "TECH_PER_1M", 12);
    return {
      score: millions * unit, formula: "IP_TECH", combine: "product",
      factors: [
        { key: "ip_income", label: "기술료", value: millions, kind: "base", detail: { incomeWon: ip.income_won ?? 0 } },
        {
          key: "ip_tech_unit", label: "기술이전단가", value: unit, kind: "multiplier",
          source: { paramGroup: "ip_unit", paramKey: "TECH_PER_1M", paramVersion: p.version },
        },
      ],
    };
  }
  const unit = coefVal(p, "ip_unit", ip.ip_kind, 0);
  return {
    score: unit * ip.inventor_share, formula: "IP_UNIT", combine: "product",
    factors: [
      {
        key: "ip_unit", label: "단가", value: unit, kind: "base",
        source: { paramGroup: "ip_unit", paramKey: ip.ip_kind, paramVersion: p.version },
      },
      { key: "inventor_share", label: "발명자지분", value: ip.inventor_share, kind: "multiplier" },
    ],
  };
}
export function ipScore(ip: IpInput, p: Params): number {
  return ipScoreExplained(ip, p).score;
}

// ── R11 예체능 실기 (배점 × 인원 환산율%) ──
export function artScoreExplained(base: number, participants: number, p: Params): Explanation {
  const key = String(Math.min(Math.max(participants, 1), 6));
  const sharePct = coefVal(p, "art_share", key, 100);
  const share = sharePct / 100;
  return {
    score: base * share, formula: "ART_SHARE", combine: "product",
    factors: [
      { key: "art_base", label: "배점", value: base, kind: "base" },
      {
        key: "art_share", label: "인원환산", value: share, kind: "multiplier",
        source: { paramGroup: "art_share", paramKey: key, paramVersion: p.version },
        detail: { sharePct, participants },
      },
    ],
  };
}
export function artScore(base: number, participants: number, p: Params): number {
  return artScoreExplained(base, participants, p).score;
}

// ── COUNT_WEIGHT: attributes 항목 × 단가, 상한 ──
export function countWeightScore(attrs: Record<string, number>, coefGroup: string, p: Params): number {
  const group = p.coef.get(coefGroup);
  if (!group) return 0;
  let sum = 0;
  for (const [key, qty] of Object.entries(attrs)) {
    const unit = group.get(key);
    if (unit !== undefined) sum += unit * qty;
  }
  const cap = group.get("cap");
  return cap !== undefined ? Math.min(sum, cap) : sum;
}

// ── E01 강의평가 수강규모 가중평균 ──
export function weightedAvg(items: { value: number; weight: number }[]): number {
  const wsum = items.reduce((s, it) => s + it.weight, 0);
  if (wsum === 0) return 0;
  return items.reduce((s, it) => s + it.value * it.weight, 0) / wsum;
}

export function applyCap(value: number, capKey: string, group: string, p: Params): number {
  const cap = coefVal(p, group, capKey, Infinity);
  return Math.min(value, cap);
}
