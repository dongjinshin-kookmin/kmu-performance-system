/**
 * payload → NormalizeResult 노멀라이저 (Stage 3 수집 MOCK).
 * 지표는 indicator_source_map(PRIMARY 역할)로 라우팅 → staging 의 (indicator_id,source_key)는 항상 맵에 존재.
 * attrs 는 computeDedupKey 입력이자 staging_activity.proposed_attributes 로 저장(JSON 왕복 후 재계산 일치).
 * 논문=DOI(강), 특허=IP_NO(강, attributes.number), 연구비=과제고유번호 미제공→TITLE_YEAR(약).
 */
import type BetterSqlite3 from "better-sqlite3";
import type { Normalizer, NormalizeResult, RawRecord } from "../types";

export function makeNormalizer(db: BetterSqlite3.Database): Normalizer {
  // 소스별 지표 라우팅: 역할 우선순위 PRIMARY > SECONDARY > VERIFY 로 1개 채택(멀티맵 대비).
  const rows = db.prepare(`SELECT source_key, indicator_id, role FROM indicator_source_map`)
    .all() as { source_key: string; indicator_id: string; role: string }[];
  const rank: Record<string, number> = { PRIMARY: 0, SECONDARY: 1, VERIFY: 2 };
  const best = new Map<string, { indicator_id: string; role: string }>();
  for (const r of rows) {
    const cur = best.get(r.source_key);
    if (!cur || (rank[r.role] ?? 9) < (rank[cur.role] ?? 9)) best.set(r.source_key, { indicator_id: r.indicator_id, role: r.role });
  }
  const indBySource = new Map([...best].map(([k, v]) => [k, v.indicator_id]));

  return {
    normalize(sourceKey: string, raw: RawRecord): NormalizeResult {
      const ind = indBySource.get(sourceKey) ?? null;
      const p = raw.payload;
      switch (sourceKey) {
        case "MOCK_KCI": {
          const a = p.authors?.[0] ?? {};
          return {
            indicatorId: ind, candidateName: a.name ?? null, candidateAffil: a.affil ?? null,
            attrs: { source_kind: "PAPER", title: p.titleKor, year: p.pubYear, doi: p.doi,
              journal: p.journalKor, volume: p.volume, issue: p.issue, pages: p.page },
          };
        }
        case "MOCK_OPENALEX": {
          const auth = p.authorships?.[0] ?? {};
          return {
            indicatorId: ind,
            candidateName: auth.author?.display_name ?? null,
            candidateAffil: auth.institutions?.[0]?.display_name ?? null,
            attrs: { source_kind: "PAPER", title: p.title, year: p.publication_year, doi: p.doi, journal: p.host_venue },
          };
        }
        case "MOCK_NTIS":
          return {
            indicatorId: ind, candidateName: p.manager?.name ?? null, candidateAffil: p.manager?.org ?? null,
            attrs: { source_kind: "GRANT", title: p.projectTitle, year: p.year, funder: p.sponsor, amount: p.budgetKRW },
          };
        case "MOCK_KIPRIS":
          return {
            indicatorId: ind, candidateName: p.applicantName ?? null, candidateAffil: null,
            attrs: { source_kind: "IP", title: p.inventionTitle, year: p.appYear, ip_kind: p.ipcKind,
              registered: p.regStatus === "REGISTERED",
              attributes: { number: p.applicationNumber, customer_no: p.customerNo } },
          };
        default:
          return { indicatorId: ind, candidateName: null, candidateAffil: null, attrs: {} };
      }
    },
  };
}
