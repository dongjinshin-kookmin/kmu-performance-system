/**
 * What-if 시뮬레이션 코어(D22 파라미터 거버넌스) — simPV 로 코호트 평가를 재현·비교한다.
 * ★신규 계산 0·미영속: 배점·환산·종합·가점·등급·게이트는 전부 core/scoring 엔진 + lib/recompute 호출.
 *   자체 산술·계수식 없음(정적검사 u 유지), 임시 트랜잭션 없음(t 유지), as-of new Date 없음(x 유지).
 *
 * ★미영속 하드보장: simulate 는 전달받은 db 로 SELECT 만 한다(쓰기 0). 앱/검증 호출측은 반드시
 *   readonly 커넥션 `new Database(DB_PATH, { readonly: true })` 를 주입해 물리적으로 쓰기를 봉쇄한다.
 *   (정적검사 bd 가 이 파일의 쓰기 토큰 0 을 재확인한다.)
 *
 * 로직(B 설계):
 *   basePV = resolveParamVersion(cycleId) · changedGroups = diff(base,sim)
 *   등급 코호트 = display cohort 가 걸친 series_group 전체(상대배분은 계열그룹 내 판정이므로)
 *   각 교원: 변경 계수군에 속한 지표만 convertedScoreOf(simParams) 로 재환산(미변경군은 영속값=정확)
 *            → areaRawSim → computeComposite(FROZEN 벤치, simParams 트랙가중) + computeBonusExplained
 *            → score → series_group 별 assignGrades(simParams.absCut/relDist)
 *            → base(fact_evaluation 영속) 대비 delta / movers / gradeDist / gate.
 *   benchmarkMode 기본 FROZEN(base 벤치 재사용=fact_evaluation_area.benchmark).
 *   exact=false ⟺ 변경군이 팬텀지표(E02/E03/S01/S02: 입력 미영속, 재환산 불가)를 침범.
 */
import type BetterSqlite3 from "better-sqlite3";
import { Params, loadParams, TrackWeight } from "../core/scoring/params";
import { convertedScoreOf } from "./recompute";
import { computeComposite, computeBonusExplained, AREAS, type Area } from "../core/scoring/composite";
import { assignGrades, type Cand } from "../core/scoring/grade";
import { countBands, qualityGatePass, mtPass } from "../core/scoring/gate";
import { resolveParamVersion } from "./paramVersion";

const EVAL_YEAR = 2025;
const RECAL_TARGET = 85; // RECALIBRATE 목표 평균(evaluation.ts 캘리브레이션과 동일 앵커)

/** display 코호트 선택 규격(등급 코호트는 이들이 걸친 series_group 전체로 확장). */
export type CohortSpec =
  | { kind: "ALL" }
  | { kind: "GROUP"; groups: string[] }    // series_group 코드(G_HSSP 등)
  | { kind: "FIELD"; fields: string[] }    // series(field: 인문/사회/…)
  | { kind: "DEPT"; orgIds: number[] }     // 학과 org_id
  | { kind: "PERSONS"; personIds: number[] };

export interface SimPerson {
  personId: number;
  seriesGroup: string;
  field: string | null;
  track: string;
  areaRawBase: Record<Area, number>;
  areaRawSim: Record<Area, number>;
  compositeBase: number;   // 영속 composite_score
  compositeSim: number;
  bonusBase: number;       // 영속 bonus_score
  bonusSim: number;
  scoreBase: number;       // 영속 composite+bonus
  scoreSim: number;
  gradeBase: string | null; // 영속 grade_rel
  gradeSim: string | null;
  gatePassBase: number | null; // 영속 quality_gate_pass(V_2024 만)
  gatePassSim: number | null;
  exact: boolean;
}

export interface SimResult {
  basePV: number;
  simPV: number;
  period: number;
  benchmarkMode: "FROZEN" | "RECALIBRATE";
  changedGroups: string[];   // 변경된 계수군 + (트랙가중/등급정책 변경 시) 'track_weight'/'grade_policy'
  exact: boolean;            // 변경군이 팬텀지표를 침범하지 않았는가
  perPerson: SimPerson[];    // 등급 코호트 전원(display 코호트가 걸친 series_group 전체)
  movers: { personId: number; from: string | null; to: string | null }[];
  gradeDist: { base: Record<string, number>; sim: Record<string, number>; delta: Record<string, number> };
  gate: { base: number; sim: number; delta: number; total: number };
}

// SCORE 지표 → 의존 계수군(변경 시 재환산 대상). R10·E01 은 계수 무관(재환산 불가·영속).
const INDICATOR_COEF_GROUPS: Record<string, string[]> = {
  R01: ["paper_band", "author", "fusion"],
  R02: ["book", "author"],
  R03: ["cw_R03"],
  R04: ["grant_kind"],
  R11: ["art_share"],
  I01: ["ip_unit"],
  I02: ["ip_unit"],
  I03: ["cw_I03"],
  I04: ["cw_I04"],
  E02: ["cw_E02"],
  E03: ["cw_E03"],
  S01: ["cw_S01"],
  S02: ["cw_S02"],
};
// 입력 미영속(재환산 불가) SCORE 지표 — 변경군이 이들을 침범하면 결과 inexact(영속값 유지).
const PHANTOM_SCORE = new Set(["E02", "E03", "S01", "S02"]);

const ZERO_AREA = (): Record<Area, number> => ({ R: 0, E: 0, I: 0, S: 0 });
const ZERO_DIST = (): Record<string, number> => ({ S: 0, A: 0, B: 0, C: 0, D: 0 });

function parseJson(s: string | null | undefined): Record<string, unknown> {
  if (!s) return {};
  try { return JSON.parse(s) as Record<string, unknown>; } catch { return {}; }
}

/** 두 파라미터 세트의 차이: 변경된 계수군 집합 + 트랙가중/등급정책 변경 여부. */
function diffParams(base: Params, sim: Params): { coef: Set<string>; track: boolean; grade: boolean } {
  const coef = new Set<string>();
  const groups = new Set<string>([...base.coef.keys(), ...sim.coef.keys()]);
  for (const g of groups) {
    const b = base.coef.get(g) ?? new Map<string, number>();
    const s = sim.coef.get(g) ?? new Map<string, number>();
    const keys = new Set<string>([...b.keys(), ...s.keys()]);
    for (const k of keys) {
      if (b.get(k) !== s.get(k)) { coef.add(g); break; }
    }
  }
  let track = false;
  const tcodes = new Set<string>([...base.track.keys(), ...sim.track.keys()]);
  for (const tc of tcodes) {
    const b = base.track.get(tc); const s = sim.track.get(tc);
    if (!b || !s || b.w_R !== s.w_R || b.w_E !== s.w_E || b.w_I !== s.w_I || b.w_S !== s.w_S) { track = true; break; }
  }
  const gradeKey = (arr: { grade: string; cut_score?: number | null; dist_ratio?: number | null }[]) =>
    arr.map((x) => `${x.grade}:${x.cut_score ?? "-"}:${x.dist_ratio ?? "-"}`).sort().join("|");
  const grade = gradeKey(base.absCut) !== gradeKey(sim.absCut) || gradeKey(base.relDist) !== gradeKey(sim.relDist);
  return { coef, track, grade };
}

function weightsOf(tw: TrackWeight | undefined): Record<Area, number> {
  if (!tw) return { R: 0, E: 0, I: 0, S: 0 };
  return { R: tw.w_R, E: tw.w_E, I: tw.w_I, S: tw.w_S };
}

interface CohortRow {
  pid: number; sg: string; field: string | null; track: string; orgId: number; evalId: number;
  comp: number; bonus: number; grel: string | null; gate: number | null; mtr: number | null; av: string | null;
}

/**
 * What-if 시뮬레이션. db 는 반드시 readonly 커넥션을 주입한다(미영속 하드보장). SELECT 만 수행.
 */
export function simulate(
  db: BetterSqlite3.Database,
  opts: { simPV: number; cohort: CohortSpec; cycleId?: number; benchmarkMode?: "FROZEN" | "RECALIBRATE"; asOf?: string }
): SimResult {
  void opts.asOf; // as-of 파라미터 해석은 상위(resolveParamVersion·dim_cycle)에서 확정 — 시뮬은 시점 미주입.
  const simPV = opts.simPV;
  const cycleId = opts.cycleId ?? EVAL_YEAR;
  const basePV = resolveParamVersion(db, cycleId);
  const benchmarkMode = opts.benchmarkMode ?? "FROZEN";
  const cy = db.prepare(`SELECT year y FROM dim_cycle WHERE cycle_id=?`).get(cycleId) as { y: number } | undefined;
  const period = cy?.y ?? cycleId;

  const baseParams = loadParams(db, basePV);
  const simParams = loadParams(db, simPV);
  const diff = diffParams(baseParams, simParams);
  const changedGroups = [...diff.coef];
  if (diff.track) changedGroups.push("track_weight");
  if (diff.grade) changedGroups.push("grade_policy");
  // 변경군이 팬텀지표(재환산 불가)를 건드리면 inexact. 팬텀 계수군 = 팬텀지표의 의존군.
  const phantomGroups = new Set<string>();
  for (const ind of PHANTOM_SCORE) for (const g of INDICATOR_COEF_GROUPS[ind] ?? []) phantomGroups.add(g);
  const exact = ![...diff.coef].some((g) => phantomGroups.has(g));

  // 재환산 대상 지표: 의존 계수군이 변경군에 걸린 SCORE 지표(팬텀 제외 — 팬텀은 영속값 유지·delta 0).
  const reconvInds = new Set<string>();
  for (const [ind, groups] of Object.entries(INDICATOR_COEF_GROUPS)) {
    if (PHANTOM_SCORE.has(ind)) continue;
    if (groups.some((g) => diff.coef.has(g))) reconvInds.add(ind);
  }

  // SCORE 지표 → area (동적: dim_indicator).
  const scoreAreaOf = new Map<string, Area>();
  for (const r of db.prepare(
    `SELECT indicator_id id, area FROM dim_indicator WHERE target_type='FACULTY' AND reflect_stage='SCORE'`
  ).all() as { id: string; area: string }[]) {
    if (r.area === "R" || r.area === "E" || r.area === "I" || r.area === "S") scoreAreaOf.set(r.id, r.area);
  }

  // ── 코호트 해석: display 선택 → 걸친 series_group → 등급 코호트(그 series_group 전원) ──
  const allRows = db.prepare(
    `SELECT e.person_id pid, o.series_group sg, o.series field, e.track_code track, p.org_id orgId, e.eval_id evalId,
            e.composite_score comp, e.bonus_score bonus, e.grade_rel grel, e.quality_gate_pass gate,
            e.moving_target_rate mtr, p.appointed_version av
     FROM fact_evaluation e
     JOIN dim_person p ON p.person_id=e.person_id
     JOIN dim_org o ON o.org_id=p.org_id
     WHERE e.cycle_id=? AND p.person_type='FACULTY'`
  ).all(cycleId) as CohortRow[];

  const selected = selectDisplay(allRows, opts.cohort);
  const spannedGroups = new Set(selected.map((r) => r.sg).filter(Boolean));
  const cohort = allRows.filter((r) => r.sg != null && spannedGroups.has(r.sg));

  // ── 준비된 조회문 ──
  const areaStmt = db.prepare(`SELECT area, raw_score, benchmark FROM fact_evaluation_area WHERE eval_id=?`);
  const scoreStmt = db.prepare(
    `SELECT indicator_id id, raw_value raw, converted_score conv FROM fact_indicator_score
     WHERE person_id=? AND period_id=? AND param_version_id=? AND grain='PERSON'`
  );
  const i04Stmt = db.prepare(
    `SELECT attributes a FROM fact_activity WHERE person_id=? AND period_id=? AND indicator_id='I04' ORDER BY activity_id LIMIT 1`
  );
  const paperStmt = db.prepare(
    `SELECT ap.if_band if_band, ap.author_role author_role FROM act_paper ap
     JOIN fact_activity fa ON fa.activity_id=ap.activity_id WHERE fa.person_id=?`
  );

  // RECALIBRATE: 시뮬 area raw 로 field×area 벤치 재도출(1패스 평균 캘리브레이션, evaluation.ts 앵커 재사용).
  const recalBench = benchmarkMode === "RECALIBRATE" ? new Map<string, Record<Area, number>>() : null;

  // 1차 순회: 각 교원 areaRawSim·bonus·gate·composite(FROZEN) 산출.
  const people: SimPerson[] = [];
  const scoreSimByPid = new Map<number, number>();
  for (const r of cohort) {
    const areaRows = areaStmt.all(r.evalId) as { area: string; raw_score: number; benchmark: number }[];
    const areaRawBase = ZERO_AREA(); const benchmark = ZERO_AREA();
    for (const a of areaRows) {
      if (a.area === "R" || a.area === "E" || a.area === "I" || a.area === "S") {
        areaRawBase[a.area] = a.raw_score; benchmark[a.area] = a.benchmark;
      }
    }
    // 영속 PERSON 환산(basePV) 맵.
    const persist = new Map<string, number>();
    const rawv = new Map<string, number>();
    for (const s of scoreStmt.all(r.pid, period, basePV) as { id: string; raw: number | null; conv: number | null }[]) {
      persist.set(s.id, s.conv ?? 0); rawv.set(s.id, s.raw ?? 0);
    }

    // areaRawSim = 영속 area raw + Σ(재환산 - 영속) over 변경군 재환산지표.
    const areaRawSim = { ...areaRawBase };
    for (const ind of reconvInds) {
      const area = scoreAreaOf.get(ind);
      if (!area) continue;
      const rc = convertedScoreOf(db, r.pid, ind, period, simParams);
      areaRawSim[area] += rc.conv - (persist.get(ind) ?? 0);
    }

    // 가점(simParams): 지표 raw(영속) + I04 startup_guide.
    const i04 = i04Stmt.get(r.pid, period) as { a: string | null } | undefined;
    const startup = i04 ? Number(parseJson(i04.a).startup_guide ?? 0) : 0;
    const bonusSim = computeBonusExplained(
      { fwci: rawv.get("R05") ?? 0, intlRatio: rawv.get("R07") ?? 0, oaRatio: rawv.get("R08") ?? 0, e06Count: rawv.get("E06") ?? 0, startupCount: startup },
      simParams
    ).score;

    // 종합(FROZEN 벤치·simParams 트랙가중). RECALIBRATE 는 2차 순회에서 벤치 교체.
    const weights = weightsOf(simParams.track.get(r.track));
    const compFrozen = computeComposite(areaRawSim, benchmark, weights).composite;
    const scoreSim = compFrozen + bonusSim;
    scoreSimByPid.set(r.pid, scoreSim);

    // 게이트(V_2024): IF 게이트(simParams) OR Moving Target(영속 rate·simParams pass_rate).
    let gatePassSim: number | null = null;
    if (r.gate != null) {
      const papers = paperStmt.all(r.pid) as { if_band: string; author_role: string }[];
      const ifOk = r.field ? qualityGatePass(r.field, countBands(papers), simParams) : false;
      const mtOk = r.mtr != null ? mtPass(r.mtr, simParams) : false;
      gatePassSim = ifOk || mtOk ? 1 : 0;
    }

    people.push({
      personId: r.pid, seriesGroup: r.sg, field: r.field, track: r.track,
      areaRawBase, areaRawSim,
      compositeBase: r.comp, compositeSim: +compFrozen.toFixed(2),
      bonusBase: r.bonus, bonusSim: +bonusSim.toFixed(2),
      scoreBase: +(r.comp + r.bonus).toFixed(2), scoreSim: +scoreSim.toFixed(2),
      gradeBase: r.grel, gradeSim: null,
      gatePassBase: r.gate, gatePassSim, exact,
    });

    if (recalBench) {
      const key = r.field ?? "?";
      if (!recalBench.has(key)) recalBench.set(key, ZERO_AREA());
    }
  }

  // RECALIBRATE(선택): field×area 시뮬 평균으로 벤치 재도출 후 composite 재산출(FROZEN 이 기본이라 통상 미실행).
  if (recalBench && benchmarkMode === "RECALIBRATE") {
    recalibrate(people, cohort, recalBench, simParams, scoreSimByPid);
    for (const pp of people) pp.scoreSim = +(pp.compositeSim + pp.bonusSim).toFixed(2);
  }

  // ── 등급: series_group 코호트별 assignGrades(simParams 정책) ──
  const byGroup = new Map<string, SimPerson[]>();
  for (const pp of people) (byGroup.get(pp.seriesGroup) ?? byGroup.set(pp.seriesGroup, []).get(pp.seriesGroup)!).push(pp);
  for (const [, members] of byGroup) {
    const cands: Cand[] = members.map((m) => ({ id: m.personId, score: scoreSimByPid.get(m.personId) ?? m.scoreSim }));
    const g = assignGrades(cands, simParams.absCut, simParams.relDist);
    for (const m of members) m.gradeSim = g.get(m.personId)?.rel ?? null;
  }

  // ── 집계: movers · gradeDist · gate ──
  const movers = people
    .filter((p) => p.gradeSim !== p.gradeBase)
    .map((p) => ({ personId: p.personId, from: p.gradeBase, to: p.gradeSim }));
  const distBase = ZERO_DIST(); const distSim = ZERO_DIST();
  for (const p of people) {
    if (p.gradeBase && distBase[p.gradeBase] !== undefined) distBase[p.gradeBase]++;
    if (p.gradeSim && distSim[p.gradeSim] !== undefined) distSim[p.gradeSim]++;
  }
  const distDelta: Record<string, number> = {};
  for (const k of Object.keys(distBase)) distDelta[k] = distSim[k] - distBase[k];

  let gateBase = 0, gateSim = 0, gateTotal = 0;
  for (const p of people) {
    if (p.gatePassBase != null) { gateTotal++; if (p.gatePassBase === 1) gateBase++; if (p.gatePassSim === 1) gateSim++; }
  }

  return {
    basePV, simPV, period, benchmarkMode, changedGroups, exact,
    perPerson: people, movers,
    gradeDist: { base: distBase, sim: distSim, delta: distDelta },
    gate: { base: gateBase, sim: gateSim, delta: gateSim - gateBase, total: gateTotal },
  };
}

/** display 코호트 선택. */
function selectDisplay(rows: CohortRow[], spec: CohortSpec): CohortRow[] {
  switch (spec.kind) {
    case "ALL": return rows;
    case "GROUP": { const s = new Set(spec.groups); return rows.filter((r) => s.has(r.sg)); }
    case "FIELD": { const s = new Set(spec.fields); return rows.filter((r) => r.field != null && s.has(r.field)); }
    case "DEPT": { const s = new Set(spec.orgIds); return rows.filter((r) => s.has(r.orgId)); }
    case "PERSONS": { const s = new Set(spec.personIds); return rows.filter((r) => s.has(r.pid)); }
  }
}

/** RECALIBRATE: field×area 시뮬 area raw 평균 → 벤치(목표평균 앵커) → computeComposite 재산출. */
function recalibrate(
  people: SimPerson[], cohort: CohortRow[], bench: Map<string, Record<Area, number>>,
  simParams: Params, scoreSimByPid: Map<number, number>
): void {
  const sum = new Map<string, Record<Area, number>>(); const cnt = new Map<string, number>();
  for (const p of people) {
    const key = p.field ?? "?";
    if (!sum.has(key)) { sum.set(key, ZERO_AREA()); cnt.set(key, 0); }
    const s = sum.get(key)!;
    for (const a of AREAS) s[a] += p.areaRawSim[a];
    cnt.set(key, (cnt.get(key) ?? 0) + 1);
  }
  for (const [key, s] of sum) {
    const n = cnt.get(key) || 1; const bm = ZERO_AREA();
    for (const a of AREAS) bm[a] = Math.max(1, s[a] / n / (RECAL_TARGET / 100));
    bench.set(key, bm);
  }
  const trackOf = new Map(cohort.map((r) => [r.pid, r.track]));
  for (const p of people) {
    const bm = bench.get(p.field ?? "?") ?? ZERO_AREA();
    const weights = weightsOf(simParams.track.get(trackOf.get(p.personId) ?? p.track));
    const comp = computeComposite(p.areaRawSim, bm, weights).composite;
    p.compositeSim = +comp.toFixed(2);
    scoreSimByPid.set(p.personId, comp + p.bonusSim);
  }
}
