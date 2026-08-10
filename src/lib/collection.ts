/**
 * Stage 3 수집(collection) — 스테이징 매칭·claim·승격(promote) 순수 모듈.
 *   매칭   : 결정론적 우선순위 dedup → 외부식별자(강) → 이름·소속(약). 프라이버시(동명이인 차단).
 *   claim  : MATCHED 를 본인/HR 이 자기 실적으로 확정(CLAIMED).
 *   승격   : CLAIMED(사람) / MATCHED+autoPromotable(무인) 을 fact_activity + 상세 + 지표환산으로 반영.
 *
 * ★R6: 승격은 계산을 새로 하지 않는다. 상세를 생성기(activity.ts)와 동일 컬럼셋으로 넣고,
 *      환산은 core/scoring 의 *Explained 를 호출해 재집계한다(recomputeIndicatorScoreInTx).
 * ★쓰기 규율: 트랜잭션 진입은 tx.ts:withWrite 만 사용(검사 t). new Date 금지 → asOfISO(검사 x).
 *      *InTx 함수는 이미 열린 트랜잭션 안에서 raw statement 로 동작(seed 신뢰 로더가 직접 호출).
 *      공개 함수(claimStaging/promoteStaging)는 can() 게이트 + withWrite(감사) 로 앱 경로를 감싼다.
 */
import type BetterSqlite3 from "better-sqlite3";
import { getDb } from "./db";
import { withWrite, type WriteActor } from "./tx";
import { resolveActorUserId } from "./actor";
import { asOfISO } from "./asof";
import { computeDedupKey } from "../core/dedup";
import { termIdFromDate, defaultDateBasis } from "./term";
import { can } from "../server/auth/roles";
import { loadParams, type Params } from "../core/scoring/params";
import { paperScoreExplained, grantScoreExplained, ipScoreExplained } from "../core/scoring/score";
import type { Session } from "./rbac";

const PV = 2; // param_version_id (seedData.PARAM_VERSION_ID)

// 지표 → fact_activity.activity_type (승격 상세 라우팅). 생성기 activity.ts 와 동일 규약.
const ACTIVITY_TYPE: Record<string, string> = { R01: "PAPER", R04: "GRANT", I01: "IP", I02: "TECH_TRANSFER" };

export type MatchStatus = "DUP_OF_EXISTING" | "EXCLUDED" | "MATCHED" | "AMBIGUOUS" | "UNMATCHED";

export interface MatchDecision {
  status: MatchStatus;
  personId: number | null;
  confidence: number | null;
  autoPromotable: boolean;
  features: Record<string, unknown>;
}

export interface MatchPolicy {
  threshold: number;
  homonymBlock: boolean;
}

export interface StagingRec {
  staging_id: number;
  indicator_id: string | null;
  source_key: string;
  source_record_id: string;
  candidate_name: string | null;
  candidate_affil: string | null;
  proposed_attributes: string | null;
  dedup_key: string | null;
  dedup_key_kind: string | null;
}

function parseJson(s: string | null | undefined): any {
  if (!s) return {};
  try { return JSON.parse(s); } catch { return {}; }
}

/** system_setting 에서 매칭 임계·정책 로드(하드코딩 금지). */
export function loadMatchPolicy(db: BetterSqlite3.Database): MatchPolicy {
  const get = (k: string, dflt: string): string => {
    const r = db.prepare(`SELECT value FROM system_setting WHERE key=?`).get(k) as { value: string | null } | undefined;
    return r?.value ?? dflt;
  };
  return {
    threshold: parseFloat(get("match_confidence_threshold", "0.7")),
    homonymBlock: get("match_homonym_block", "1") === "1",
  };
}

/**
 * 기존 fact_activity 의 dedup 키 집합(DUP_OF_EXISTING 판정용). 노멀라이저와 동일 입력형상으로 재구성해
 * computeDedupKey 로 계산(논문=DOI, 특허=IP_NO, 연구비=TITLE_YEAR). 42k 회 1회성 계산(매칭 배치당 1번).
 */
export function buildExistingDedupKeys(db: BetterSqlite3.Database): Set<string> {
  const set = new Set<string>();
  const rows = db.prepare(`SELECT title, occurred_on, attributes FROM fact_activity`)
    .all() as { title: string | null; occurred_on: string | null; attributes: string | null }[];
  for (const r of rows) {
    const a = parseJson(r.attributes);
    const year = r.occurred_on ? Number(r.occurred_on.slice(0, 4)) : (a.year ?? null);
    const k = computeDedupKey({
      doi: a.doi, project_no: a.project_no, issn: a.issn, volume: a.volume,
      startPage: a.startPage ?? a.start_page, ip_number: a.number ?? a.ip_number,
      title: r.title, year,
    });
    if (k) set.add(k.key);
  }
  return set;
}

/** proposed_attributes 에서 후보 외부식별자 추출(ORCID·특허고객번호). */
function externalIdsOf(attrs: any): { orcid: string | null; customerNo: string | null } {
  const orcid = attrs.orcid ?? attrs.ORCID ?? attrs.attributes?.orcid ?? null;
  const customerNo = attrs.customer_no ?? attrs.attributes?.customer_no ?? null;
  return { orcid: orcid ? String(orcid) : null, customerNo: customerNo ? String(customerNo) : null };
}

interface MatchCtx { existingKeys: Set<string>; }

/**
 * 단일 스테이징 → 매칭 결정. 결정론적 우선순위:
 *  ① dedup: 기존 fact_activity 에 같은 dedup_key 존재 → DUP_OF_EXISTING.
 *  ② exclusion: match_exclusion 히트 → EXCLUDED(재부상 차단).
 *  ③ 외부식별자 강매칭: person_external_id(verify≥SELF_CONFIRMED) → confidence 1.0. KIPRIS_CUST_NO 는 autoPromotable.
 *  ④ 이름+소속 약매칭: 동명이인>1 & homonymBlock → AMBIGUOUS(person NULL);
 *                     동명이인==1 & confidence≥θ → MATCHED(사람 claim 필요); 그 외 AMBIGUOUS.
 */
export function matchOne(db: BetterSqlite3.Database, rec: StagingRec, policy: MatchPolicy, ctx: MatchCtx): MatchDecision {
  const attrs = parseJson(rec.proposed_attributes);
  const ext = externalIdsOf(attrs);

  // ① dedup
  if (rec.dedup_key && ctx.existingKeys.has(rec.dedup_key))
    return { status: "DUP_OF_EXISTING", personId: null, confidence: null, autoPromotable: false, features: { reason: "dedup", key: rec.dedup_key } };

  // ② exclusion (DEDUP_KEY · SOURCE_RECORD · EXT_AUTHOR_KEY)
  const srcRecKey = `${rec.source_key}|${rec.source_record_id}`;
  const excl = db.prepare(
    `SELECT person_id, scope_kind FROM match_exclusion
     WHERE (scope_kind='DEDUP_KEY' AND scope_value=?)
        OR (scope_kind='SOURCE_RECORD' AND scope_value=?)
        OR (scope_kind='EXT_AUTHOR_KEY' AND scope_value IN (?,?)) LIMIT 1`
  ).get(rec.dedup_key ?? "", srcRecKey, ext.orcid ?? "", ext.customerNo ?? "") as
    | { person_id: number | null; scope_kind: string } | undefined;
  if (excl)
    return { status: "EXCLUDED", personId: excl.person_id ?? null, confidence: null, autoPromotable: false, features: { reason: "exclusion", scope: excl.scope_kind } };

  // ③ 외부식별자 강매칭
  const strong = matchExternalId(db, ext);
  if (strong)
    return {
      status: "MATCHED", personId: strong.personId, confidence: 1.0,
      autoPromotable: strong.idType === "KIPRIS_CUST_NO",
      features: { reason: "ext_id", idType: strong.idType },
    };

  // ④ 이름+소속 약매칭
  return matchByNameAffil(db, rec, policy);
}

function matchExternalId(db: BetterSqlite3.Database, ext: { orcid: string | null; customerNo: string | null }): { personId: number; idType: string } | null {
  const cands: { idType: string; value: string }[] = [];
  if (ext.customerNo) cands.push({ idType: "KIPRIS_CUST_NO", value: ext.customerNo });
  if (ext.orcid) cands.push({ idType: "ORCID", value: ext.orcid });
  for (const c of cands) {
    const rows = db.prepare(
      `SELECT person_id FROM person_external_id
       WHERE id_type=? AND id_value=? AND is_active=1 AND verify_status IN ('SELF_CONFIRMED','ADMIN_VERIFIED')`
    ).all(c.idType, c.value) as { person_id: number }[];
    if (rows.length === 1) return { personId: rows[0].person_id, idType: c.idType };
  }
  return null;
}

function matchByNameAffil(db: BetterSqlite3.Database, rec: StagingRec, policy: MatchPolicy): MatchDecision {
  const name = rec.candidate_name;
  if (!name)
    return { status: "UNMATCHED", personId: null, confidence: null, autoPromotable: false, features: { reason: "no_name" } };
  const cands = db.prepare(
    `SELECT p.person_id personId, o.name org FROM dim_person p JOIN dim_org o ON o.org_id=p.org_id WHERE p.name=?`
  ).all(name) as { personId: number; org: string | null }[];
  const homonym = cands.length;
  if (homonym === 0)
    return { status: "UNMATCHED", personId: null, confidence: null, autoPromotable: false, features: { reason: "no_candidate", name } };

  const affil = rec.candidate_affil;
  const affilMatch = !!affil && cands.some((c) => c.org === affil);
  const confidence = affilMatch ? 0.9 : 0.6; // 이름=0.6, 이름+소속=0.9 (매칭 휴리스틱; 점수계수 아님)

  if (homonym > 1 && policy.homonymBlock)
    return { status: "AMBIGUOUS", personId: null, confidence, autoPromotable: false, features: { reason: "homonym", n: homonym } };
  if (homonym === 1 && confidence >= policy.threshold)
    return { status: "MATCHED", personId: cands[0].personId, confidence, autoPromotable: false, features: { reason: "name_affil", affilMatch } };
  return { status: "AMBIGUOUS", personId: null, confidence, autoPromotable: false, features: { reason: "low_confidence", n: homonym } };
}

export interface MatchReport {
  total: number;
  counts: Record<MatchStatus, number>;
  autoPromotableIds: number[];
  matchedIds: number[];
  ambiguousIds: number[];
  threshold: number;
}

/**
 * UNMATCHED 스테이징 전수 매칭 → person_id·match_status·confidence·features 를 raw UPDATE.
 * 007 이 해소한(≠UNMATCHED) 행은 WHERE 가드로 미변경. seed 의 바깥 트랜잭션 안에서 합성(withWrite 미사용).
 */
export function matchStagingRecords(db: BetterSqlite3.Database, opts?: { policy?: MatchPolicy }): MatchReport {
  const policy = opts?.policy ?? loadMatchPolicy(db);
  const ctx: MatchCtx = { existingKeys: buildExistingDedupKeys(db) };
  const rows = db.prepare(
    `SELECT staging_id, indicator_id, source_key, source_record_id, candidate_name, candidate_affil,
            proposed_attributes, dedup_key, dedup_key_kind
     FROM staging_activity WHERE match_status='UNMATCHED' ORDER BY staging_id`
  ).all() as StagingRec[];
  const upd = db.prepare(
    `UPDATE staging_activity SET person_id=?, match_status=?, match_confidence=?, match_features=?, updated_at=?
     WHERE staging_id=? AND match_status='UNMATCHED'`
  );
  const now = asOfISO();
  const counts: Record<MatchStatus, number> = { DUP_OF_EXISTING: 0, EXCLUDED: 0, MATCHED: 0, AMBIGUOUS: 0, UNMATCHED: 0 };
  const autoPromotableIds: number[] = [], matchedIds: number[] = [], ambiguousIds: number[] = [];
  for (const r of rows) {
    const d = matchOne(db, r, policy, ctx);
    const features = JSON.stringify({ ...d.features, autoPromotable: d.autoPromotable, confidence: d.confidence });
    upd.run(d.personId, d.status, d.confidence, features, now, r.staging_id);
    counts[d.status]++;
    if (d.status === "MATCHED") { matchedIds.push(r.staging_id); if (d.autoPromotable) autoPromotableIds.push(r.staging_id); }
    if (d.status === "AMBIGUOUS") ambiguousIds.push(r.staging_id);
  }
  return { total: rows.length, counts, autoPromotableIds, matchedIds, ambiguousIds, threshold: policy.threshold };
}

// ─────────────────────────── claim ───────────────────────────

/** MATCHED → CLAIMED (본인/HR 이 자기 실적으로 확정). 이미 열린 트랜잭션 안에서 raw statement. */
export function claimStagingInTx(db: BetterSqlite3.Database, session: Session, stagingId: number): { stagingId: number; personId: number } {
  const rec = db.prepare(`SELECT person_id, match_status FROM staging_activity WHERE staging_id=?`).get(stagingId) as
    | { person_id: number | null; match_status: string } | undefined;
  if (!rec) throw new Error("스테이징 레코드를 찾을 수 없습니다.");
  if (rec.match_status !== "MATCHED") throw new Error(`MATCHED 상태만 claim 가능(현재 ${rec.match_status}).`);
  if (rec.person_id == null) throw new Error("매칭된 person 이 없습니다.");
  const uid = resolveActorUserId(db, { role: session.role, viewer: session.viewer, userId: session.userId });
  const now = asOfISO();
  const res = db.prepare(
    `UPDATE staging_activity SET match_status='CLAIMED', claimed_by=?, claimed_at=?, updated_at=? WHERE staging_id=? AND match_status='MATCHED'`
  ).run(uid, now, now, stagingId);
  if (res.changes !== 1) throw new Error("claim 경쟁 실패(상태가 이미 변경됨).");
  return { stagingId, personId: rec.person_id };
}

/** 앱 경로 claim: 권한(본인 OR ORG_ALL_READ) + withWrite(감사 CLAIM_STAGING). */
export function claimStaging(session: Session, stagingId: number): { stagingId: number; personId: number } {
  const db = getDb();
  const rec = db.prepare(`SELECT person_id FROM staging_activity WHERE staging_id=?`).get(stagingId) as { person_id: number | null } | undefined;
  if (!rec) throw new Error("스테이징 레코드를 찾을 수 없습니다.");
  const isSelf = session.viewer != null && session.viewer === rec.person_id;
  if (!isSelf && !can(session, "ORG_ALL_READ")) throw new Error("claim 권한이 없습니다.");
  return withWrite(
    actorOf(session),
    (d) => claimStagingInTx(d, session, stagingId),
    (r) => ({ action: "CLAIM_STAGING", targetTable: "staging_activity", targetId: stagingId, detail: { personId: r.personId } }),
  );
}

// ─────────────────────────── 승격(promote) ───────────────────────────

export interface PromoteResult { activityId: number; personId: number; indicatorId: string; periodId: number; mode: "AUTO" | "CLAIMED" }

/**
 * CLAIMED(사람) / MATCHED+autoPromotable(무인) → fact_activity + 상세 + 지표환산 반영.
 * 가드(상태·person·frozen)는 모두 mutation 이전에 평가한다. uq_activity_dedup 가 중복승격을 하드차단.
 * 이미 열린 트랜잭션 안에서 raw statement(seed) 또는 withWrite 콜백(앱)으로 실행.
 */
export function promoteStagingInTx(db: BetterSqlite3.Database, session: Session, stagingId: number, params: Params): PromoteResult {
  const rec = db.prepare(
    `SELECT staging_id, indicator_id, source_key, candidate_name, proposed_attributes, match_features, match_status, person_id, dedup_key, dedup_key_kind
     FROM staging_activity WHERE staging_id=?`
  ).get(stagingId) as (StagingRec & { match_features: string | null; match_status: string; person_id: number | null }) | undefined;
  if (!rec) throw new Error("스테이징 레코드를 찾을 수 없습니다.");

  // ── 상태 → 승격 모드 ──
  const feat = parseJson(rec.match_features);
  let mode: "AUTO" | "CLAIMED";
  if (rec.match_status === "CLAIMED") mode = "CLAIMED";
  else if (rec.match_status === "MATCHED" && feat.autoPromotable) mode = "AUTO";
  else throw new Error(`승격 불가 상태: ${rec.match_status}(autoPromotable=${!!feat.autoPromotable}).`);

  const personId = rec.person_id;
  if (personId == null) throw new Error("승격 대상 person 이 없습니다.");
  const indicator = rec.indicator_id;
  if (!indicator) throw new Error("indicator_id 가 없습니다.");
  const person = db.prepare(`SELECT person_type, org_id FROM dim_person WHERE person_id=?`).get(personId) as
    | { person_type: string; org_id: number } | undefined;
  if (!person) throw new Error("person 을 찾을 수 없습니다.");

  const attrs = parseJson(rec.proposed_attributes);
  const activityType = ACTIVITY_TYPE[indicator] ?? "PAPER";
  const occurredOn: string | null = attrs.occurred_on ?? (attrs.year != null ? `${attrs.year}-06-15` : null);
  const anchor = occurredOn ?? asOfISO();
  const yr = Number(anchor.slice(0, 4));
  const mo = Number(anchor.slice(5, 7));
  const periodId = person.person_type === "FACULTY" ? yr : yr * 10 + (mo <= 6 ? 1 : 2);
  const termId = termIdFromDate(occurredOn, periodId);
  const dateBasis = attrs.date_basis ?? defaultDateBasis(activityType, occurredOn);

  // ── 소급 frozen 가드(mutation 이전) ──
  if (termId != null) {
    const frozen = db.prepare(
      `SELECT 1 FROM fact_term_attestation WHERE person_id=? AND term_id=? AND frozen_at IS NOT NULL LIMIT 1`
    ).get(personId, termId);
    if (frozen) throw new Error(`학기(term ${termId}) 확정(frozen) — 소급 승격 차단.`);
  }

  // ── FK 보장: period·term period 선삽입 ──
  ensurePeriod(db, periodId);
  if (termId != null) ensurePeriod(db, termId);

  // ── fact_activity (provenance 포함). uq_activity_dedup 가 (person,dedup_key) 중복승격 차단 ──
  const aid = Number((db.prepare(`SELECT COALESCE(MAX(activity_id),0)+1 m FROM fact_activity`).get() as { m: number }).m);
  const claimStatus = mode === "AUTO" ? "AUTO" : "CLAIMED";
  const title = attrs.title ?? rec.candidate_name ?? "(제목 미상)";
  const evidenceUrl = attrs.doi ? `https://doi.org/${attrs.doi}` : (attrs.evidence_url ?? null);
  db.prepare(
    `INSERT INTO fact_activity
       (activity_id,person_id,indicator_id,period_id,activity_type,title,occurred_on,attributes,claim_status,evidence_url,source,term_id,date_basis,staging_id,dedup_key,dedup_key_kind)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(aid, personId, indicator, periodId, activityType, title, occurredOn, JSON.stringify(attrs),
    claimStatus, evidenceUrl, rec.source_key, termId, dateBasis, stagingId, rec.dedup_key, rec.dedup_key_kind);

  // ── 상세(act_paper/act_grant/act_ip) — 생성기 activity.ts 와 동일 컬럼셋 ──
  insertDetail(db, indicator, aid, attrs);

  // ── ★R6 엔진 재집계(신규 계산 금지) ──
  recomputeIndicatorScoreInTx(db, personId, indicator, periodId, params);

  // ── 스테이징 승격 마감 ──
  const uid = resolveActorUserId(db, { role: session.role, viewer: session.viewer, userId: session.userId });
  const res = db.prepare(
    `UPDATE staging_activity SET match_status='PROMOTED', promoted_activity_id=?, resolved_by=?, updated_at=? WHERE staging_id=? AND match_status=?`
  ).run(aid, uid, asOfISO(), stagingId, rec.match_status);
  if (res.changes !== 1) throw new Error("승격 경쟁 실패(상태가 이미 변경됨).");

  return { activityId: aid, personId, indicatorId: indicator, periodId, mode };
}

/** 앱 경로 승격: AUTO=시스템(HR)·CLAIMED=ORG_ALL_READ||MANAGE_ASSIGNMENT 권한 + withWrite(감사 PROMOTE_STAGING). */
export function promoteStaging(session: Session, stagingId: number): PromoteResult {
  const db = getDb();
  const rec = db.prepare(`SELECT match_status, match_features FROM staging_activity WHERE staging_id=?`).get(stagingId) as
    | { match_status: string; match_features: string | null } | undefined;
  if (!rec) throw new Error("스테이징 레코드를 찾을 수 없습니다.");
  const feat = parseJson(rec.match_features);
  const isAuto = rec.match_status === "MATCHED" && feat.autoPromotable;
  const allowed = isAuto
    ? (can(session, "ORG_ALL_READ") || can(session, "MANAGE_ASSIGNMENT")) // 무인승격 = 시스템(HR)
    : (can(session, "ORG_ALL_READ") || can(session, "MANAGE_ASSIGNMENT"));
  if (!allowed) throw new Error("승격 권한이 없습니다.");
  const params = loadParams(db, PV);
  return withWrite(
    actorOf(session),
    (d) => promoteStagingInTx(d, session, stagingId, params),
    (r) => ({ action: "PROMOTE_STAGING", targetTable: "staging_activity", targetId: stagingId, detail: { activityId: r.activityId, mode: r.mode } }),
  );
}

function insertDetail(db: BetterSqlite3.Database, indicator: string, aid: number, attrs: any): void {
  if (indicator === "R01") {
    db.prepare(
      `INSERT INTO act_paper (activity_id,grade,if_band,author_role,author_n,author_k,jcr_quartile,is_intl_coauth,is_oa,asjc_field,is_fusion,citations_3y,fwci)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(aid, attrs.grade ?? "SCI", attrs.if_band ?? "SCIE_GEN", attrs.author_role ?? "FIRST",
      attrs.author_n ?? 1, attrs.author_k ?? 1, attrs.jcr_quartile ?? null, attrs.is_intl_coauth ? 1 : 0,
      attrs.is_oa ? 1 : 0, attrs.asjc_field ?? null, attrs.is_fusion ? 1 : 0, attrs.citations_3y ?? 0, attrs.fwci ?? null);
  } else if (indicator === "R04") {
    db.prepare(`INSERT INTO act_grant (activity_id,amount_won,role,researcher_n,fund_source) VALUES (?,?,?,?,?)`)
      .run(aid, attrs.amount ?? attrs.amount_won ?? 0, attrs.role ?? "PI", attrs.researcher_n ?? 1, attrs.funder ?? attrs.fund_source ?? null);
  } else if (indicator === "I01" || indicator === "I02") {
    const income = indicator === "I02" ? (attrs.income_won ?? 0) : null;
    db.prepare(`INSERT INTO act_ip (activity_id,ip_kind,inventor_share,income_won) VALUES (?,?,?,?)`)
      .run(aid, attrs.ip_kind ?? "DOM_REG", attrs.inventor_share ?? 1.0, income);
  }
}

function ensurePeriod(db: BetterSqlite3.Database, pid: number): void {
  const ins = db.prepare(`INSERT OR IGNORE INTO dim_period (period_id,year,half,semester,label) VALUES (?,?,?,?,?)`);
  if (pid >= 10000) { const y = Math.floor(pid / 10), h = pid % 10; ins.run(pid, y, h, h, `${y}-${h}학기`); }
  else ins.run(pid, pid, null, null, String(pid));
}

/**
 * ★R6 핵심 — (person,indicator,period) 의 fact_activity 전수(claim_status≠REJECTED)를 *Explained 로 재집계.
 * raw/conv 규약은 생성기 activity.ts 와 동일(R01 raw=편수·conv=Σpaper, R04 raw=Σamount·conv=Σgrant, I01 raw=건수·conv=Σip).
 * PERSON grain 은 ON CONFLICT UPSERT. ORG grain 은 person_id IS NULL 이라 ON CONFLICT 미발화 → 명시적 UPDATE-else-INSERT
 * (SUM(PERSON) GROUP BY indicator,org,period) 로 (a) 개인합=ORG 불변식을 보존한다.
 */
export function recomputeIndicatorScoreInTx(db: BetterSqlite3.Database, personId: number, indicatorId: string, periodId: number, params: Params): void {
  const orgRow = db.prepare(`SELECT org_id FROM dim_person WHERE person_id=?`).get(personId) as { org_id: number } | undefined;
  if (!orgRow) throw new Error("person org 을 찾을 수 없습니다.");
  const orgId = orgRow.org_id;
  const pv = params.version;

  const acts = db.prepare(
    `SELECT activity_id, attributes FROM fact_activity WHERE person_id=? AND indicator_id=? AND period_id=? AND claim_status<>'REJECTED'`
  ).all(personId, indicatorId, periodId) as { activity_id: number; attributes: string | null }[];

  let raw = 0, conv = 0;
  if (indicatorId === "R01") {
    for (const a of acts) {
      const pr = db.prepare(`SELECT if_band, author_role, author_n, author_k, is_fusion FROM act_paper WHERE activity_id=?`).get(a.activity_id) as any;
      if (!pr) continue;
      raw += 1;
      conv += paperScoreExplained({ if_band: pr.if_band, author_role: pr.author_role, author_n: pr.author_n, author_k: pr.author_k, is_fusion: !!pr.is_fusion }, params).score;
    }
  } else if (indicatorId === "R04") {
    for (const a of acts) {
      const g = db.prepare(`SELECT amount_won, role, researcher_n FROM act_grant WHERE activity_id=?`).get(a.activity_id) as any;
      if (!g) continue;
      const at = parseJson(a.attributes);
      raw += g.amount_won;
      conv += grantScoreExplained({ amount_won: g.amount_won, kind: at.kind, role: g.role, researcher_n: g.researcher_n }, params).score;
    }
  } else if (indicatorId === "I01" || indicatorId === "I02") {
    for (const a of acts) {
      const ip = db.prepare(`SELECT ip_kind, inventor_share, income_won FROM act_ip WHERE activity_id=?`).get(a.activity_id) as any;
      if (!ip) continue;
      raw += 1;
      conv += ipScoreExplained({ ip_kind: ip.ip_kind, inventor_share: ip.inventor_share, income_won: indicatorId === "I02" ? ip.income_won : null }, params).score;
    }
  } else {
    return; // 승격 대상 지표만 재집계(그 외는 생성기가 소유)
  }
  const convR = +conv.toFixed(4);

  // PERSON grain UPSERT
  db.prepare(
    `INSERT INTO fact_indicator_score (indicator_id,person_id,org_id,period_id,param_version_id,raw_value,converted_score,grain)
     VALUES (?,?,?,?,?,?,?, 'PERSON')
     ON CONFLICT (indicator_id,person_id,org_id,period_id,param_version_id)
     DO UPDATE SET raw_value=excluded.raw_value, converted_score=excluded.converted_score, computed_at=CURRENT_TIMESTAMP`
  ).run(indicatorId, personId, orgId, periodId, pv, raw, convR);

  // ORG grain — person_id IS NULL → 명시적 UPDATE-else-INSERT(SUM(PERSON))
  const agg = db.prepare(
    `SELECT COALESCE(SUM(raw_value),0) r, COALESCE(SUM(converted_score),0) c FROM fact_indicator_score
     WHERE grain='PERSON' AND indicator_id=? AND org_id=? AND period_id=? AND param_version_id=?`
  ).get(indicatorId, orgId, periodId, pv) as { r: number; c: number };
  const orgConv = +agg.c.toFixed(4);
  const updOrg = db.prepare(
    `UPDATE fact_indicator_score SET raw_value=?, converted_score=?, computed_at=CURRENT_TIMESTAMP
     WHERE grain='ORG' AND indicator_id=? AND org_id=? AND period_id=? AND param_version_id=? AND person_id IS NULL`
  ).run(agg.r, orgConv, indicatorId, orgId, periodId, pv);
  if (updOrg.changes === 0)
    db.prepare(
      `INSERT INTO fact_indicator_score (indicator_id,person_id,org_id,period_id,param_version_id,raw_value,converted_score,grain)
       VALUES (?,NULL,?,?,?,?,?, 'ORG')`
    ).run(indicatorId, orgId, periodId, pv, agg.r, orgConv);
}

function actorOf(session: Session): WriteActor {
  return { role: session.role, viewer: session.viewer, userId: session.userId, impersonating: session.impersonating };
}
