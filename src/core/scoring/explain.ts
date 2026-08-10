/**
 * 산출 근거(설명)의 구조화 타입 + 표현층 포매터 (A안: 구조화 팩터).
 * 엔진(score/composite)이 점수와 함께 factors를 반환하고, 표현층(queries 등)이
 * renderBasis로 사람이 읽는 근거 문자열을 재구성한다.
 *
 * 원칙: core는 로케일 독립. 여기에는 짧은 고정 라벨(factor.label)만 두고,
 * 값 종속 라벨(IF 밴드명·저자역할 등)은 호출측이 FactorLabels로 주입한다.
 */

export interface ScoreFactor {
  key: string; // "paper_band" | "author_factor" | "fusion_mult" | "grant_unit" | ...
  label: string; // 짧은 고정 한국어 라벨: "계단배점" | "저자환산" | "융복합" ...
  value: number;
  kind: "base" | "multiplier" | "divisor" | "addend" | "cap" | "input";
  source?: { paramGroup?: string; paramKey?: string; paramVersion?: number };
  detail?: Record<string, string | number>;
}

export interface Explanation {
  score: number;
  formula: string; // "PAPER_STEP" | "GRANT_FLAT" | "IP_UNIT" | "IP_TECH" | "ART_SHARE" | "BONUS_SUM" ...
  combine: "product" | "sum" | "custom";
  factors: ScoreFactor[];
  capApplied?: { key: string; cap: number; before: number } | null;
}

export interface Scored {
  score: number;
  explain: Explanation;
}

// ── 표현층 포매터 ──
export interface FactorLabels {
  bandLabel?: Record<string, string>; // IF 밴드 코드 → 사람이 읽는 라벨
  roleLabel?: Record<string, string>; // 저자역할 코드 → 라벨
}

/** 템플릿 리터럴(`${n}`)과 동일한 숫자 문자열화 (강제 소수점 없음) */
function n(x: number): string {
  return `${x}`;
}

/** 단일 팩터 → 근거 세그먼트 문자열. 값 종속 라벨은 labels로 주입. */
function renderFactor(f: ScoreFactor, labels?: FactorLabels): string {
  const d = f.detail ?? {};
  switch (f.key) {
    // ── R01 논문 ──
    case "paper_band": {
      const band = String(d.band ?? "");
      const bl = labels?.bandLabel?.[band] ?? band;
      return `${bl} ${f.label} ${n(f.value)}`; // "SCI 상위 5% 계단배점 8"
    }
    case "author_factor":
      return `${f.label} ${f.value.toFixed(3)}(N=${d.n},k=${d.k})`; // "저자환산 0.667(N=2,k=1)"
    case "fusion_mult":
      return `${f.label} ${n(f.value)}`; // "융복합 1.3"

    // ── R04 연구비 ──
    case "grant_amount":
      return `(${f.value.toFixed(0)}백만원 ÷ 100만)`; // "(50백만원 ÷ 100만)"
    case "grant_unit":
      return `${f.label} ${n(f.value)}`; // "종류단가 2"
    case "role_factor":
      return `${f.label} ${f.value.toFixed(3)}`; // "역할환산 0.500"

    // ── I01/I02 특허·기술이전 ──
    case "ip_unit":
      return `${f.label} ${n(f.value)}`; // "단가 5"
    case "inventor_share":
      return `${f.label} ${n(f.value)}`; // "발명자지분 0.5"
    case "ip_income":
      return `(${f.value.toFixed(0)}백만원 ÷ 100만)`;
    case "ip_tech_unit":
      return `${f.label} ${n(f.value)}`; // "기술이전단가 12"

    // ── R11 예체능 실기 ──
    case "art_base":
      return `${f.label} ${n(f.value)}`; // "배점 100"
    case "art_share":
      return `${f.label} ${d.sharePct}%(${d.participants}인)`; // "인원환산 80%(2인)"

    default:
      return `${f.label} ${n(f.value)}`;
  }
}

/**
 * Explanation → 근거 문자열. combine 규칙대로 팩터를 이어 붙이고 " = {score}점"을 덧붙인다.
 * (현행 드릴다운 basis 포맷과 동일 재현. 값 종속 라벨은 labels로 주입.)
 */
export function renderBasis(e: Explanation, labels?: FactorLabels): string {
  const sep = e.combine === "product" ? " × " : e.combine === "sum" ? " + " : " · ";
  const body = e.factors.map((f) => renderFactor(f, labels)).join(sep);
  return `${body} = ${e.score.toFixed(1)}점`;
}
