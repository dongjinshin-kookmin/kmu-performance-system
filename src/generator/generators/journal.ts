/**
 * 저널 등급 마스터(D24) MOCK 시더 + R01 논문 링크. 배선(seed.ts 호출)은 B2 담당 — 여기선 함수만 export.
 * ★결정성: RNG 미사용. 저널명 정규화 해시로 등급을 결정론 배정한다(독립 재현).
 *   - 상위(Science/Nature/Cell)→SNC, 그 외 해시 버킷으로 P5~KCI 사다리 배정.
 *   - 일부 저널 2 카테고리 행(resolveJournalMetric MAX percentile 시연).
 *   - 일부 저널 연도간 percentile/if_band 차등(규칙1↔규칙2 flip 시연).
 * 밴드 리터럴은 여기(마스터 데이터 저자링)에서만 사용한다 — 소비측(lib/journal)은 저장분을 읽는다.
 */
import type BetterSqlite3 from "better-sqlite3";
import { normalizeJournal, resolveJournalMetricAt, type JcrRule } from "../../lib/journal";

const MASTER_VERSION = 1;
const ELITE = new Set(["science", "nature", "cell"]);

// 상위→하위 밴드 사다리(if_band·quartile·percentile·source).
const LADDER: { band: string; quartile: string; pct: number; source: string; ify: number }[] = [
  { band: "SCIE_P5", quartile: "Q1", pct: 96, source: "JCR", ify: 18.5 },
  { band: "SCIE_P10", quartile: "Q1", pct: 90, source: "JCR", ify: 11.0 },
  { band: "SCIE_P25", quartile: "Q1", pct: 78, source: "JCR", ify: 6.2 },
  { band: "SSCI_AHCI", quartile: "Q2", pct: 62, source: "JCR", ify: 3.1 },
  { band: "SCIE_P50", quartile: "Q2", pct: 54, source: "JCR", ify: 2.8 },
  { band: "SCIE_GEN", quartile: "Q3", pct: 33, source: "JCR", ify: 1.4 },
  { band: "SCOPUS", quartile: "Q3", pct: 38, source: "SCOPUS_JM", ify: 0 },
  { band: "KCI", quartile: "Q4", pct: 17, source: "KCI", ify: 0 },
];
const SNC = { band: "SNC", quartile: "Q1", pct: 99, source: "JCR", ify: 45.0 };
const CATEGORIES = [
  "Materials Science", "Engineering", "Computer Science", "Chemistry", "Physics",
  "Social Sciences", "Business", "Arts & Humanities", "Multidisciplinary",
];

/** 결정론 해시(문자코드 롤링). RNG 미사용. */
function hashCode(s: string): number {
  let x = 0;
  for (let i = 0; i < s.length; i++) x = (x * 31 + s.charCodeAt(i)) >>> 0;
  return x;
}

/** 결정론 ISSN 합성 (NNNN-NNNN). */
function synthIssn(h: number): string {
  const a = String(1000 + (h % 9000)).padStart(4, "0");
  const b = String(1000 + ((h >>> 7) % 9000)).padStart(4, "0");
  return `${a}-${b}`;
}

/**
 * lexicon 저널 풀(활동에 실체화된 fact_activity.attributes.journal)로 journal_metric 을 MOCK 적재.
 * master_version=1, metric_year∈{2024,2025}, published_at∈{2025-06,2026-06}.
 */
export function seedJournalMaster(db: BetterSqlite3.Database): void {
  const journalSet = new Set<string>();
  const rows = db.prepare(
    `SELECT attributes FROM fact_activity WHERE indicator_id='R01' AND claim_status<>'REJECTED'`
  ).all() as { attributes: string | null }[];
  for (const r of rows) {
    if (!r.attributes) continue;
    let j = "";
    try { j = String((JSON.parse(r.attributes) as { journal?: unknown }).journal ?? ""); } catch { j = ""; }
    if (j) journalSet.add(j);
  }

  const ins = db.prepare(
    `INSERT OR IGNORE INTO journal_metric
       (master_version,source,issn,journal_title,journal_norm,metric_year,published_at,category,percentile,if_value,quartile,if_band)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  );

  for (const title of journalSet) {
    const norm = normalizeJournal(title);
    if (!norm) continue;
    const h = hashCode(norm);
    const base = ELITE.has(norm) ? SNC : LADDER[h % LADDER.length];
    const issn = synthIssn(h);
    const category = CATEGORIES[h % CATEGORIES.length];
    const flip = h % 5 === 0;         // 일부 저널: 2025 등급 한 단계 상승(연도간 flip)
    const twoCat = h % 7 === 0;       // 일부 저널: 2 카테고리 행(MAX percentile 시연)

    // metric_year 2024 (published_at 2025-06)
    ins.run(MASTER_VERSION, base.source, issn, title, norm, 2024, "2025-06", category,
      base.pct, base.ify, base.quartile, base.band);
    // metric_year 2025 (published_at 2026-06) — flip 대상은 한 단계 상위 밴드
    const up = flip ? LADDER[Math.max(0, (h % LADDER.length) - 1)] : base;
    const y2025 = ELITE.has(norm) ? SNC : up;
    ins.run(MASTER_VERSION, y2025.source, issn, title, norm, 2025, "2026-06", category,
      y2025.pct, y2025.ify, y2025.quartile, y2025.band);

    // 2 카테고리 행: 다른 category 에 더 유리한 percentile(→ resolveJournalMetric MAX 선택)
    if (twoCat) {
      const altCat = CATEGORIES[(h + 3) % CATEGORIES.length];
      if (altCat !== category) {
        const altPct = Math.min(99, base.pct + 8);
        ins.run(MASTER_VERSION, base.source, issn, title, norm, 2024, "2025-06", altCat,
          altPct, base.ify, base.quartile, base.band);
      }
    }
  }
}

/**
 * R01 논문 전수 → act_paper.jm_id / journal_match UPDATE. RNG 미사용.
 * 규칙은 system_setting.jcr_version_rule(기본 PUB_YEAR_LATEST_AT_PUB).
 */
export function normalizeAndLinkPapers(db: BetterSqlite3.Database, masterVersion: number): { linked: number; unmatched: number } {
  const ruleRow = db.prepare(`SELECT value v FROM system_setting WHERE key='jcr_version_rule'`).get() as
    | { v: string | null } | undefined;
  const rule = (ruleRow?.v ?? "PUB_YEAR_LATEST_AT_PUB") as JcrRule;

  const papers = db.prepare(
    `SELECT ap.activity_id aid, fa.period_id yr, fa.attributes attrs
     FROM act_paper ap JOIN fact_activity fa ON fa.activity_id=ap.activity_id
     WHERE fa.indicator_id='R01'`
  ).all() as { aid: number; yr: number; attrs: string | null }[];

  const upd = db.prepare(`UPDATE act_paper SET jm_id=?, journal_match=? WHERE activity_id=?`);
  let linked = 0, unmatched = 0;
  for (const p of papers) {
    let journal = "";
    if (p.attrs) { try { journal = String((JSON.parse(p.attrs) as { journal?: unknown }).journal ?? ""); } catch { journal = ""; } }
    const m = resolveJournalMetricAt(db, journal, p.yr, rule, masterVersion);
    upd.run(m.jm_id, m.match, p.aid);
    if (m.match === "NORM") linked++; else unmatched++;
  }
  return { linked, unmatched };
}
