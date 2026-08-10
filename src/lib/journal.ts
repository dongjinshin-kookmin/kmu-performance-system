/**
 * 저널 등급 마스터(D24) — 정규화·검증·영향리포트 용도.
 * ★소급 재계산 안 함: 기존 생성 if_band(act_paper) 는 그대로 두고, 규칙(유권해석) 차이가
 *   밴드·게이트를 어떻게 뒤집는지 "영향"만 리포트한다. 밴드는 journal_metric.if_band 저장분을
 *   사용하며 코드 리터럴 밴드 매핑을 두지 않는다.
 * 읽기 전용(무쓰기): 정적검사 t·x 무관. (u) 계수 인라인식 없음(게이트는 core/scoring 엔진 호출).
 */
import type BetterSqlite3 from "better-sqlite3";
import { loadParams } from "../core/scoring/params";
import { countBands, qualityGatePass } from "../core/scoring/gate";
import { activePV } from "./paramVersion";

export type JcrRule = "PUB_YEAR_LATEST_AT_PUB" | "PUB_YEAR_METRIC";

export interface JournalMatch {
  jm_id: number | null;
  if_band: string | null;
  quartile: string | null;
  percentile: number | null;
  category: string | null;
  match: "NORM" | "NONE";
}

export interface JournalImpact {
  flipCount: number;      // 규칙1↔규칙2 로 if_band 가 갈리는 R01 편수
  affectedFaculty: number; // 1편 이상 flip 이 발생한 교원 수
  gateChanges: number;    // V_2024 교원 중 qualityGate pass 결과가 규칙에 따라 바뀌는 인원
}

interface JMRow {
  jm_id: number; metric_year: number; published_at: string | null;
  category: string | null; percentile: number | null; quartile: string | null; if_band: string | null;
}

function parseJson(s: string | null | undefined): Record<string, unknown> {
  if (!s) return {};
  try { return JSON.parse(s) as Record<string, unknown>; } catch { return {}; }
}

/** 저널명 정규화: NFC → 소문자 → 구두점 제거 → 공백 정규화. 매칭 키(journal_norm)와 동일 규칙. */
export function normalizeJournal(name: string): string {
  return (name ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 현행 저널마스터 버전(system_setting.journal_master_version). 미설정 시 1. */
export function currentMasterVersion(db: BetterSqlite3.Database): number {
  const r = db.prepare(`SELECT value v FROM system_setting WHERE key='journal_master_version'`).get() as
    | { v: string | null } | undefined;
  const n = r?.v != null ? parseInt(r.v, 10) : NaN;
  return Number.isFinite(n) ? n : 1;
}

/** rule 에 따라 사용할 metric_year 선택. */
function pickMetricYear(rows: JMRow[], pubYear: number, rule: JcrRule): number | null {
  const years = [...new Set(rows.map((r) => r.metric_year))];
  if (years.length === 0) return null;
  if (rule === "PUB_YEAR_METRIC") {
    // 게재연도 대응 metric(사후 확정치). 없으면 게재연도 이하 최신, 그래도 없으면 최소.
    if (years.includes(pubYear)) return pubYear;
    const le = years.filter((y) => y <= pubYear);
    return le.length ? Math.max(...le) : Math.min(...years);
  }
  // PUB_YEAR_LATEST_AT_PUB: 게재시점(연도) 이전 published_at 중 가장 최신 metric_year(발표시차 반영).
  const availAtPub = rows.filter((r) => (r.published_at ?? "").slice(0, 4) <= String(pubYear));
  if (availAtPub.length) return Math.max(...availAtPub.map((r) => r.metric_year));
  const le = years.filter((y) => y <= pubYear);
  return le.length ? Math.max(...le) : Math.min(...years);
}

/** masterVersion 명시 해석. 복수 카테고리는 MAX(percentile) 유리값. */
export function resolveJournalMetricAt(
  db: BetterSqlite3.Database, journalRaw: string, pubYear: number, rule: JcrRule, masterVersion: number
): JournalMatch {
  const norm = normalizeJournal(journalRaw);
  const none: JournalMatch = { jm_id: null, if_band: null, quartile: null, percentile: null, category: null, match: "NONE" };
  if (!norm) return none;
  const rows = db.prepare(
    `SELECT jm_id, metric_year, published_at, category, percentile, quartile, if_band
     FROM journal_metric WHERE master_version=? AND journal_norm=?`
  ).all(masterVersion, norm) as JMRow[];
  if (rows.length === 0) return none;
  const year = pickMetricYear(rows, pubYear, rule);
  if (year == null) return none;
  const cands = rows.filter((r) => r.metric_year === year);
  if (cands.length === 0) return none;
  let best = cands[0];
  for (const r of cands) if ((r.percentile ?? -1) > (best.percentile ?? -1)) best = r; // 유리값(MAX percentile)
  return {
    jm_id: best.jm_id, if_band: best.if_band, quartile: best.quartile,
    percentile: best.percentile, category: best.category, match: "NORM",
  };
}

/** (person 무관) 저널 원문명 + 게재연도 + 규칙 → 매칭 결과. 현행 마스터 버전 스코프. */
export function resolveJournalMetric(
  db: BetterSqlite3.Database, journalRaw: string, pubYear: number, rule: JcrRule
): JournalMatch {
  return resolveJournalMetricAt(db, journalRaw, pubYear, rule, currentMasterVersion(db));
}

function pushBand(m: Map<number, { if_band: string; author_role: string }[]>, pid: number, v: { if_band: string; author_role: string }): void {
  const arr = m.get(pid);
  if (arr) arr.push(v); else m.set(pid, [v]);
}

/**
 * 유권해석 규칙1(PUB_YEAR_LATEST_AT_PUB) vs 규칙2(PUB_YEAR_METRIC) 의 밴드·게이트 영향.
 * journal_metric 미시드 시 flip=0(match NONE 다수) → 0 리포트. B2 가 시드 후 유의미.
 */
export function journalImpactReport(db: BetterSqlite3.Database, masterVersion: number): JournalImpact {
  const rule1: JcrRule = "PUB_YEAR_LATEST_AT_PUB";
  const rule2: JcrRule = "PUB_YEAR_METRIC";
  const papers = db.prepare(
    `SELECT fa.person_id pid, fa.period_id yr, fa.attributes attrs, ap.author_role role, ap.if_band band
     FROM act_paper ap JOIN fact_activity fa ON fa.activity_id=ap.activity_id
     WHERE fa.indicator_id='R01' AND fa.claim_status<>'REJECTED'`
  ).all() as { pid: number; yr: number; attrs: string | null; role: string; band: string | null }[];

  const affected = new Set<number>();
  let flipCount = 0;
  const byPerson1 = new Map<number, { if_band: string; author_role: string }[]>();
  const byPerson2 = new Map<number, { if_band: string; author_role: string }[]>();

  for (const p of papers) {
    const journal = String(parseJson(p.attrs).journal ?? "");
    const m1 = resolveJournalMetricAt(db, journal, p.yr, rule1, masterVersion);
    const m2 = resolveJournalMetricAt(db, journal, p.yr, rule2, masterVersion);
    const b1 = m1.if_band ?? p.band ?? "";
    const b2 = m2.if_band ?? p.band ?? "";
    if (m1.match !== "NONE" && m2.match !== "NONE" && b1 !== b2) { flipCount++; affected.add(p.pid); }
    pushBand(byPerson1, p.pid, { if_band: b1, author_role: p.role });
    pushBand(byPerson2, p.pid, { if_band: b2, author_role: p.role });
  }

  const params = loadParams(db, activePV(db));
  const fac = db.prepare(
    `SELECT p.person_id pid, o.series field FROM dim_person p JOIN dim_org o ON o.org_id=p.org_id
     WHERE p.person_type='FACULTY' AND p.appointed_version='V_2024'`
  ).all() as { pid: number; field: string | null }[];
  let gateChanges = 0;
  for (const f of fac) {
    if (!f.field) continue;
    const g1 = qualityGatePass(f.field, countBands(byPerson1.get(f.pid) ?? []), params);
    const g2 = qualityGatePass(f.field, countBands(byPerson2.get(f.pid) ?? []), params);
    if (g1 !== g2) gateChanges++;
  }
  return { flipCount, affectedFaculty: affected.size, gateChanges };
}
