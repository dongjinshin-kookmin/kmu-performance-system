/**
 * 결정론적 MOCK 하베스터 4소스 (Stage 3 수집 MOCK).
 *   MOCK_KCI      — 국내 논문 원장(KCI/DOM) 에코 + DOI. sourceRecordId=KCI-<aid>.
 *   MOCK_OPENALEX — 국제 논문(SCI/SCOPUS) 에코 + 일부 KCI 논문 동일 DOI 재보고(소스간 클러스터)
 *                   + lexicon 신규 논문 M건(원장 미존재·신규 DOI). sourceRecordId=OA-<aid>/OA-DUP-<aid>/OA-NEW-<i>.
 *   MOCK_NTIS     — 연구비(R04) 에코 → 과제고유번호 미제공(TITLE_YEAR 약키). sourceRecordId=NTIS-<aid>.
 *   MOCK_KIPRIS   — 특허(I01) 에코 → 출원/등록번호(IP_NO 강키) + 특허고객번호(007 person 파생·무인승격 데모).
 *                   무캡(쿼터 PARTIAL/재개 시연). sourceRecordId=KIPRIS-<aid>.
 * payload 는 소스별 원본형상 JSON. candidateName/Affil 은 dim_person·dim_org 조인(실 저자명·소속).
 * fact_* 는 조회만(읽기). 어떤 fact 테이블에도 쓰지 않는다.
 */
import type BetterSqlite3 from "better-sqlite3";
import { Rng } from "../../generator/rng";
import { DEPARTMENTS } from "../../generator/content/departments";
import * as Lex from "../../generator/content/lexicon";
import type { HarvesterAdapter, HarvestWindow, FetchResult, RawRecord } from "../types";

// 데모 규모 상한(결정론적 LIMIT). KIPRIS 는 무캡(쿼터 시연).
const CAP_KCI = 400;
const CAP_OA_INTL = 400;
const OVERLAP_N = 15; // OpenAlex 가 KCI 와 동일 DOI 로 재보고할 국내 논문 수(소스간 강키 클러스터)
const NEW_M = 12; // OpenAlex lexicon 신규 논문(원장 미존재)

const yearOf = (occ: string | null): number | null => (occ ? Number(occ.slice(0, 4)) : null);

/** 커서(오프셋)·예산 페이지네이션. */
function paginate(all: RawRecord[], cursor: string | null, budget: number): FetchResult {
  const offset = cursor ? parseInt(cursor, 10) : 0;
  const take = Math.max(0, Math.min(budget, all.length - offset));
  const records = all.slice(offset, offset + take);
  const nextOffset = offset + records.length;
  const exhausted = nextOffset >= all.length;
  return { records, nextCursor: exhausted ? null : String(nextOffset), exhausted };
}

/** 소스별 창·정렬 확정 record 리스트를 (window 키로) 메모이즈해 재개(resume) 간 동일성을 보장한다. */
function memoAdapter(sourceKey: string, build: (win: HarvestWindow) => RawRecord[]): HarvesterAdapter {
  const cache = new Map<string, RawRecord[]>();
  return {
    sourceKey,
    fetch(win, cursor, budget) {
      const k = `${win.from ?? "-"}..${win.to ?? "-"}`;
      let all = cache.get(k);
      if (!all) { all = build(win); cache.set(k, all); }
      return paginate(all, cursor, budget);
    },
  };
}

type PaperRow = { aid: number; title: string; occ: string | null; attrs: string; author: string; affil: string; code: string };
type GrantRow = { aid: number; title: string; occ: string | null; attrs: string; manager: string; morg: string };
type IpRow = { aid: number; title: string; occ: string | null; attrs: string; pid: number; applicant: string; affil: string };

const PAPER_SQL = (grades: string[]) => `
  SELECT fa.activity_id aid, fa.title title, fa.occurred_on occ, fa.attributes attrs,
         p.name author, o.name affil, o.org_code code
  FROM fact_activity fa
  JOIN act_paper ap ON ap.activity_id=fa.activity_id
  JOIN dim_person p ON p.person_id=fa.person_id
  JOIN dim_org o ON o.org_id=p.org_id
  WHERE fa.indicator_id='R01' AND ap.grade IN (${grades.map(() => "?").join(",")})
    AND (? IS NULL OR fa.occurred_on >= ?) AND (? IS NULL OR fa.occurred_on <= ?)
  ORDER BY fa.activity_id LIMIT ?`;

function kciPayload(row: PaperRow): RawRecord {
  const at = JSON.parse(row.attrs);
  return {
    sourceRecordId: `KCI-${row.aid}`,
    payload: {
      db: "KCI", articleId: `ART${row.aid}`, titleKor: row.title, journalKor: at.journal,
      doi: at.doi, pubYear: yearOf(row.occ), volume: at.volume, issue: at.issue, page: at.pages,
      authors: [{ name: row.author, affil: row.affil, role: at.author_role_label }], citationDb: "KCI",
    },
  };
}

function openAlexEcho(row: PaperRow, srid: string): RawRecord {
  const at = JSON.parse(row.attrs);
  return {
    sourceRecordId: srid,
    payload: {
      source: "openalex", id: srid, title: row.title, doi: at.doi, publication_year: yearOf(row.occ),
      host_venue: at.journal,
      authorships: [{ author: { display_name: row.author }, institutions: [{ display_name: row.affil }] }],
    },
  };
}

export function makeMockAdapters(db: BetterSqlite3.Database, rng: Rng): Record<string, HarvesterAdapter> {
  const KCI = memoAdapter("MOCK_KCI", (win) => {
    const rows = db.prepare(PAPER_SQL(["KCI", "KCI_CAND", "DOM"]))
      .all("KCI", "KCI_CAND", "DOM", win.from, win.from, win.to, win.to, CAP_KCI) as PaperRow[];
    return rows.map(kciPayload);
  });

  const OPENALEX = memoAdapter("MOCK_OPENALEX", (win) => {
    // (1) 국제 논문 에코
    const intl = db.prepare(PAPER_SQL(["SCI", "SSCI_AHCI", "SCOPUS"]))
      .all("SCI", "SSCI_AHCI", "SCOPUS", win.from, win.from, win.to, win.to, CAP_OA_INTL) as PaperRow[];
    // (2) KCI 국내 논문 일부를 동일 DOI 로 재보고 → 소스간 강키(DOI) 클러스터
    const overlap = db.prepare(PAPER_SQL(["KCI", "KCI_CAND", "DOM"]))
      .all("KCI", "KCI_CAND", "DOM", win.from, win.from, win.to, win.to, OVERLAP_N) as PaperRow[];
    // (3) 원장 미존재 신규 논문 M건(lexicon) — 신규 DOI(강키·단일 클러스터)
    const fac = db.prepare(
      `SELECT p.person_id pid, p.name author, o.name affil, o.org_code code
       FROM dim_person p JOIN dim_org o ON o.org_id=p.org_id WHERE p.person_type='FACULTY' ORDER BY p.person_id`
    ).all() as { pid: number; author: string; affil: string; code: string }[];
    const picks = rng.sample(fac, Math.min(NEW_M, fac.length));
    const news: RawRecord[] = picks.map((f, i) => {
      const dept = DEPARTMENTS.find((d) => d.code === f.code) ?? DEPARTMENTS[0];
      const { title } = Lex.paperTitle(rng, dept, true);
      const year = rng.int(2021, 2025);
      const doi = `10.48550/oa.${year}.${String(rng.int(1, 999999)).padStart(6, "0")}`;
      return {
        sourceRecordId: `OA-NEW-${i}`,
        payload: {
          source: "openalex", id: `OA-NEW-${i}`, title, doi, publication_year: year,
          host_venue: Lex.journalName(rng, dept, "SCIE_GEN"),
          authorships: [{ author: { display_name: f.author }, institutions: [{ display_name: f.affil }] }],
        },
      };
    });
    return [
      ...intl.map((r) => openAlexEcho(r, `OA-${r.aid}`)),
      ...overlap.map((r) => openAlexEcho(r, `OA-DUP-${r.aid}`)),
      ...news,
    ];
  });

  const NTIS = memoAdapter("MOCK_NTIS", (win) => {
    const rows = db.prepare(
      `SELECT fa.activity_id aid, fa.title title, fa.occurred_on occ, fa.attributes attrs,
              p.name manager, o.name morg
       FROM fact_activity fa JOIN act_grant ag ON ag.activity_id=fa.activity_id
       JOIN dim_person p ON p.person_id=fa.person_id JOIN dim_org o ON o.org_id=p.org_id
       WHERE fa.indicator_id='R04' AND (? IS NULL OR fa.occurred_on >= ?) AND (? IS NULL OR fa.occurred_on <= ?)
       ORDER BY fa.activity_id LIMIT 300`
    ).all(win.from, win.from, win.to, win.to) as GrantRow[];
    return rows.map((row) => {
      const at = JSON.parse(row.attrs);
      return {
        sourceRecordId: `NTIS-${row.aid}`,
        payload: {
          agency: "NTIS", projectTitle: row.title, year: yearOf(row.occ), budgetKRW: at.total_amount,
          sponsor: at.funder, program: at.program, role: at.role,
          manager: { name: row.manager, org: row.morg }, // 과제고유번호 미제공(원장 한계) → TITLE_YEAR
        },
      };
    });
  });

  const KIPRIS = memoAdapter("MOCK_KIPRIS", (win) => {
    const rows = db.prepare(
      `SELECT fa.activity_id aid, fa.title title, fa.occurred_on occ, fa.attributes attrs,
              fa.person_id pid, p.name applicant, o.name affil
       FROM fact_activity fa JOIN act_ip ai ON ai.activity_id=fa.activity_id
       JOIN dim_person p ON p.person_id=fa.person_id JOIN dim_org o ON o.org_id=p.org_id
       WHERE fa.indicator_id='I01' AND (? IS NULL OR fa.occurred_on >= ?) AND (? IS NULL OR fa.occurred_on <= ?)
       ORDER BY fa.activity_id`
    ).all(win.from, win.from, win.to, win.to) as IpRow[];
    return rows.map((row) => {
      const at = JSON.parse(row.attrs);
      const customerNo = `4-2021-${String(1000000 + row.pid).slice(-7)}`; // 특허고객번호(결정론적·person 파생)
      return {
        sourceRecordId: `KIPRIS-${row.aid}`,
        payload: {
          office: "KIPRIS", applicationNumber: at.number, inventionTitle: row.title,
          applicantName: row.applicant, customerNo, regStatus: at.registered ? "REGISTERED" : "PENDING",
          appYear: yearOf(row.occ), ipcKind: at.ip_kind,
        },
      };
    });
  });

  return { MOCK_KCI: KCI, MOCK_OPENALEX: OPENALEX, MOCK_NTIS: NTIS, MOCK_KIPRIS: KIPRIS };
}
