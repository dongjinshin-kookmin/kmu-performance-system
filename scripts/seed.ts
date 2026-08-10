/**
 * 가상 데이터 생성 오케스트레이터.
 * 순서: 파라미터 → 조직/인물/계정 → 실적+상세+환산 → 집계/공시/캘리브레이션/평가.
 * 사용: npm run db:seed [-- --seed=kmu-perf-2026]
 */
import Database from "better-sqlite3";
import path from "node:path";
import crypto from "node:crypto";
import { Rng } from "../src/generator/rng";
import { computeDedupKey } from "../src/core/dedup";
import { matchStagingRecords, claimStagingInTx, promoteStagingInTx } from "../src/lib/collection";
import type { Session } from "../src/lib/rbac";
import { seedParams, PARAM_VERSION_ID } from "../src/generator/seedData";
import { seedStaffParams } from "../src/generator/staffData";
import { loadParams } from "../src/core/scoring/params";
import { generateCore } from "../src/generator/generators/core";
import { generateActivities } from "../src/generator/generators/activity";
import { generateEvaluation } from "../src/generator/generators/evaluation";
import { generateStaff } from "../src/generator/generators/staff";
import { generateFeedback } from "../src/generator/generators/feedback";
import { generateWorklog } from "../src/generator/generators/worklog";
import { seedJournalMaster, normalizeAndLinkPapers } from "../src/generator/generators/journal";
import { seedHarvest } from "../src/generator/generators/harvest";
import { generateAssignment } from "../src/generator/generators/assignment";
import { countUnassigned } from "../src/lib/assignment";
import { seedWfTransitions } from "../src/generator/wfData";
import { fileCorrectionInTx, applyCorrectionInTx } from "../src/lib/correction";
import { applyTransitionInTx } from "../src/lib/workflow";

const DB_PATH = process.env.KMU_DB_PATH || path.join(process.cwd(), "data", "kmu.db");

function argSeed(): string {
  const a = process.argv.find((x) => x.startsWith("--seed="));
  return a ? a.split("=")[1] : "kmu-perf-2026";
}

/**
 * Stage 1 시간축 운영행 — 002_timeaxis.sql (F)와 동일 값으로 확정(멱등).
 * migrate가 seed보다 먼저 실행돼 빈스키마 경로에선 (F)가 부모행 부재로 스킵됐을 수 있으므로
 * seed에서 param_version·dim_period가 갖춰진 뒤 다시 INSERT OR IGNORE 로 확정한다. RNG 미사용(스트림 불변).
 */
function seedOperational(db: Database.Database): void {
  db.prepare(
    `INSERT OR IGNORE INTO dim_cycle (cycle_id,target_type,year,half,param_version_id,score_model,grade_mode,layer_mode,open_at,close_at,status)
     SELECT 2026,'FACULTY',2026,NULL,pv.param_version_id,'ABSOLUTE','BOTH','REG_ONLY','2026-02-01','2027-03-31','PLANNED'
     FROM param_version pv WHERE pv.is_default=1 LIMIT 1`
  ).run();
  db.prepare(
    `INSERT OR IGNORE INTO term_window (term_id,target_type,wf_key,wf_version,input_open_at,input_close_at,attest_due_at,status)
     SELECT v.term_id,'FACULTY','FACULTY_TERM_ATTEST',1,v.io,v.ic,v.ad,'PLANNED'
     FROM (SELECT 20252 term_id,'2025-09-01' io,'2026-02-28' ic,'2026-03-15' ad
           UNION ALL SELECT 20261,'2026-03-01','2026-09-15','2026-09-30') v
     JOIN dim_period p ON p.period_id=v.term_id`
  ).run();
  // fact_term_attestation 데모: 교원 8명(term 20252) — 1명 CLOSED(frozen) + 7명 OPEN.
  const demo = db.prepare(
    `SELECT person_id FROM dim_person WHERE person_type='FACULTY' ORDER BY person_id LIMIT 8`
  ).all() as { person_id: number }[];
  const insAtt = db.prepare(
    `INSERT OR IGNORE INTO fact_term_attestation (person_id,term_id,status,current_step,submitted_at,frozen_at) VALUES (?,?,?,?,?,?)`
  );
  demo.forEach((r, i) => {
    if (i === 0) insAtt.run(r.person_id, 20252, "CLOSED", 3, "2026-01-20", "2026-02-25");
    else insAtt.run(r.person_id, 20252, "OPEN", 1, null, null);
  });
}

/**
 * Stage 4 (A2) — reg_domain 재백필(소급 정의역). 008 (D) 와 동일 UPDATE SQL 문자열.
 * 008 백필은 기존DB 전용(fresh=0행)이므로, dim_indicator 전 삽입(seedParams/seedStaffParams) 이후·freeze 이전에
 * 여기서 재실행해 fresh 경로를 채운다. area='R'·I01/I02→RESEARCH, area='E'→EDUCATION, area='S'→SERVICE, 나머지 NULL 유지.
 * RNG 미사용(마스터 스트림 불변).
 */
function backfillRegDomain(db: Database.Database): void {
  db.exec(`
    UPDATE dim_indicator SET reg_domain='RESEARCH' WHERE reg_domain IS NULL AND (area='R' OR indicator_id IN ('I01','I02'));
    UPDATE dim_indicator SET reg_domain='EDUCATION' WHERE reg_domain IS NULL AND area='E';
    UPDATE dim_indicator SET reg_domain='SERVICE' WHERE reg_domain IS NULL AND area='S';
  `);
}

/**
 * Stage 4 (A2) — 증빙 MOCK. 실파일 없이 evidence_file 메타행만 적재(sha256=MOCK 해시 = `id|filename`).
 * fact_activity 4건(R01·I01 선두 3 + 소급 APPLIED 결과 1) + 정정요청 1건. scan_status='UNSCANNED', retention_until=NULL(U5 규정공백).
 * storage_path=/app/data/evidence/<sha256>. UNIQUE(sha256,target_table,target_id) 는 id별 해시로 자연 충족. RNG 미사용.
 */
function seedEvidenceMock(db: Database.Database, correctionId: number, appliedActivityId: number | null): number {
  const sha256 = (t: string) => crypto.createHash("sha256").update(t, "utf8").digest("hex");
  const hrUid = (db.prepare(`SELECT user_id FROM app_user WHERE login_id='hr_team'`).get() as { user_id: number } | undefined)?.user_id ?? null;
  const ins = db.prepare(
    `INSERT OR IGNORE INTO evidence_file (sha256,byte_size,mime,orig_filename,storage_path,target_table,target_id,uploaded_by,uploaded_at,scan_status,retention_until)
     VALUES (?,?,?,?,?,?,?,?, '2026-08-04', 'UNSCANNED', NULL)`
  );
  const acts = (db.prepare(`SELECT activity_id FROM fact_activity WHERE indicator_id IN ('R01','I01') ORDER BY activity_id LIMIT 3`).all() as { activity_id: number }[]).map((r) => r.activity_id);
  if (appliedActivityId != null) acts.push(appliedActivityId);
  let n = 0;
  for (const aid of acts) {
    const fn = `evidence_activity_${aid}.pdf`;
    const h = sha256(`${aid}|${fn}`);
    n += ins.run(h, 120000 + aid, "application/pdf", fn, `/app/data/evidence/${h}`, "fact_activity", aid, hrUid).changes;
  }
  const cfn = `correction_${correctionId}.pdf`;
  const ch = sha256(`corr|${correctionId}|${cfn}`);
  n += ins.run(ch, 98304, "application/pdf", cfn, `/app/data/evidence/${ch}`, "fact_correction_request", correctionId, hrUid).changes;
  return n;
}

/**
 * Stage 4 (A2) — 정정요청 데모 3상태(FILED·REVIEWING·APPLIED). reg_domain 백필·freeze(seedOperational) 이후 호출.
 * APPLIED 는 연구(R01) 소급 1건: 확정학기(faculty[0]/20252 frozen)에 소급 ADD → 008 freeze 트리거의
 *   'RESEARCH & is_retroactive=1 통과' 경로를 실제로 태운다(applyCorrectionInTx 가 retro 승인 표식 동봉).
 *   spillover(2026-01 게재 → period 2026·term 20252)로 2025 통계와 격리(recompute 는 period 2026).
 * RNG 미사용. 전 과정은 seed 의 열린 트랜잭션 안에서 *InTx 로 동작.
 */
function seedCorrectionDemo(db: Database.Database): { filed: number; reviewing: number; appliedCorrectionId: number; appliedActivityId: number | null; appliedRetro: number } {
  const hr: Session = { role: "HR_TEAM", viewer: null };
  const fac = (db.prepare(`SELECT person_id FROM dim_person WHERE person_type='FACULTY' ORDER BY person_id`).all() as { person_id: number }[]).map((r) => r.person_id);
  const f0 = fac[0], f1 = fac[1], f2 = fac[2]; // f0 = seedOperational 의 20252 CLOSED(frozen) 대상

  // ── FILED: f1 연구 실적 추가 요청(심의 전) ──
  const filed = fileCorrectionInTx(db, hr, {
    subjectPersonId: f1, termId: null, requestKind: "ADD", indicatorId: "R01", reasonCode: "OTHER",
    proposedChange: { indicatorId: "R01", periodId: 2026, occurredOn: "2026-05-01", title: "(정정데모) 신규 논문 추가 요청",
      attributes: { grade: "SCI", if_band: "SCIE_GEN", author_role: "FIRST", author_n: 1, author_k: 1, topic: "(정정데모)" } },
  });

  // ── REVIEWING: f2 특허 추가 요청(심의 중) ──
  const rev = fileCorrectionInTx(db, hr, {
    subjectPersonId: f2, termId: null, requestKind: "ADD", indicatorId: "I01", reasonCode: "OTHER",
    proposedChange: { indicatorId: "I01", periodId: 2026, occurredOn: "2026-04-01", title: "(정정데모) 특허 추가 심의중",
      attributes: { ip_kind: "DOM_REG", inventor_share: 1.0 } },
  });
  applyTransitionInTx(db, hr, { entityKind: "CORRECTION", entityId: rev.correctionId, action: "REVIEW" });

  // ── APPLIED: f0 확정학기(20252 frozen) 소급 연구(R01) — 008 트리거의 RESEARCH·is_retroactive=1 통과 경로 ──
  const app = fileCorrectionInTx(db, hr, {
    subjectPersonId: f0, termId: 20252, requestKind: "ADD", indicatorId: "R01", reasonCode: "OTHER",
    proposedChange: { indicatorId: "R01", periodId: 2026, occurredOn: "2026-01-20", title: "(소급정정) 확정학기 후 등재 확인 논문",
      attributes: { grade: "SCI", if_band: "SCIE_P25", author_role: "FIRST", author_n: 2, author_k: 1, topic: "(소급정정)" } },
  });
  applyTransitionInTx(db, hr, { entityKind: "CORRECTION", entityId: app.correctionId, action: "REVIEW" });
  applyTransitionInTx(db, hr, { entityKind: "CORRECTION", entityId: app.correctionId, action: "ACCEPT", comment: "소급 정정 승인(연구 R01, 제29조 단서)" });
  const applied = applyCorrectionInTx(db, hr, app.correctionId);
  const retroFlag = applied.appliedActivityId != null
    ? ((db.prepare(`SELECT is_retroactive r FROM fact_activity WHERE activity_id=?`).get(applied.appliedActivityId) as { r: number } | undefined)?.r ?? 0)
    : 0;

  return { filed: filed.correctionId, reviewing: rev.correctionId, appliedCorrectionId: app.correctionId, appliedActivityId: applied.appliedActivityId, appliedRetro: retroFlag };
}

/**
 * 조직위계·직위·권한 정합(양경로 멱등) — 005_org_rbac_assignment.sql 의 투영을 fresh 경로에서 재확정.
 * 005 는 seed 前(팀·HQ·직원 부재) 실행돼 처 10행만 삽입되고 재부모화/백필은 0행이므로,
 * seed 가 조직·인물을 만든 뒤 동일 멱등 UPDATE 를 여기서 실행한다. 기존DB 경로에선 005 가 이미 처리(여기 미실행).
 * RNG 미사용(생성 스트림 불변).
 */
function finalizeOrgRbac(db: Database.Database): void {
  db.exec(`
    -- (A) 조직위계 표식 백필
    UPDATE dim_org SET org_class='HQ'   WHERE org_class IS NULL AND org_kind='ADMIN' AND level='본부';
    UPDATE dim_org SET org_class='TEAM' WHERE org_class IS NULL AND org_kind='ADMIN' AND level='부서';
    -- (B) 처(OFFICE) 부모 = 대학본부(HQ) 로 해소(005 fresh 경로에서 NULL 로 남겨둔 것)
    UPDATE dim_org SET parent_id=(SELECT h.org_id FROM dim_org h WHERE h.org_kind='ADMIN' AND h.level='본부' LIMIT 1)
      WHERE org_class='OFFICE' AND parent_id IS NULL;
    -- 팀을 dept_type 일치 처 밑으로 재부모화
    UPDATE dim_org SET parent_id=(SELECT o.org_id FROM dim_org o WHERE o.org_class='OFFICE' AND o.dept_type=dim_org.dept_type)
      WHERE org_class='TEAM'
        AND parent_id=(SELECT h.org_id FROM dim_org h WHERE h.org_kind='ADMIN' AND h.level='본부' LIMIT 1)
        AND EXISTS (SELECT 1 FROM dim_org o WHERE o.org_class='OFFICE' AND o.dept_type=dim_org.dept_type);
    -- 산학협력단 → 파견(DISPATCH)
    UPDATE dim_org SET org_class='DISPATCH' WHERE name='산학협력단' AND org_class='TEAM';
    -- (D) 직위 투영
    UPDATE staff_profile SET position_code=(SELECT g.position_code FROM dim_staff_grade g WHERE g.job_grade=staff_profile.job_grade) WHERE position_code IS NULL;
    UPDATE staff_profile SET is_team_lead=1 WHERE is_team_lead=0 AND mgr_role IN ('DEPT_HEAD','TEAM_LEAD');
    -- (E) 역할 권한 JSON 백필(seedData 가 role 1~8 을 permissions 없이 삽입 → 기본 '[]'). 캐논=roleModel.ROLE_PERMISSIONS.
    UPDATE role SET permissions=CASE role_code
      WHEN 'FACULTY' THEN '["SEE_RAW"]' WHEN 'DEPT_CHAIR' THEN '["SEE_RAW"]'
      WHEN 'EVAL_COMMITTEE' THEN '["SEE_RAW","SEE_PREDISCLOSURE_GRADE"]'
      WHEN 'HR_TEAM' THEN '["SEE_RAW","SEE_PREDISCLOSURE_GRADE","IMPERSONATE","ORG_ALL_READ","EVAL_STAFF","MANAGE_ASSIGNMENT"]'
      WHEN 'PRESIDENT' THEN '["ORG_ALL_READ"]' WHEN 'STAFF' THEN '["SEE_RAW"]'
      WHEN 'TEAM_LEAD' THEN '["SEE_RAW","EVAL_STAFF"]' WHEN 'DEPT_HEAD' THEN '["SEE_RAW","EVAL_STAFF"]'
      WHEN 'OFFICE_HEAD' THEN '["SEE_RAW","EVAL_STAFF"]' WHEN 'HQ_HEAD' THEN '["SEE_RAW","ORG_ALL_READ"]'
      WHEN 'PUBLIC_DEMO' THEN '["ORG_ALL_READ"]'
      ELSE permissions END WHERE permissions IN ('[]','');
  `);
}

/**
 * Stage 3 매칭·claim·승격 데모 (seedHarvest 다음, seed 트랜잭션 안). 마스터 RNG 미접촉(독립 결정성).
 * ★2026 표적 신규 후보만 승격 → 기존 2021~2025 분포검사((a)(d)(r)(s))와 격리(2025 통계 불변).
 *  D1 특허고객번호 강매칭→AUTO 무인승격 / D2 ORCID 강매칭→본인 claim→승격 / D3 이름+소속 약매칭→HR claim→승격
 *  D4 동명이인→AMBIGUOUS(개인 인박스 미노출) / D5 거절기억(match_exclusion)→EXCLUDED / D6 frozen 학기(20252 CLOSED)→승격 차단.
 */
function seedCollectionDemo(db: Database.Database, params: ReturnType<typeof loadParams>) {
  const now = "2026-08-04"; // 데모 고정 시각(결정론)
  const sha256 = (t: string) => crypto.createHash("sha256").update(t, "utf8").digest("hex");

  const fac = db.prepare(
    `SELECT p.person_id pid, p.name nm, o.name org FROM dim_person p JOIN dim_org o ON o.org_id=p.org_id
     WHERE p.person_type='FACULTY' ORDER BY p.person_id`
  ).all() as { pid: number; nm: string; org: string }[];
  const f0 = fac[0], f1 = fac[1], f3 = fac[3]; // f0 = seedOperational 의 20252 CLOSED(frozen) 대상
  const uniq = db.prepare(
    `SELECT p.person_id pid, p.name nm, o.name org FROM dim_person p JOIN dim_org o ON o.org_id=p.org_id
     WHERE p.person_type='FACULTY' AND p.name IN
       (SELECT name FROM dim_person GROUP BY name HAVING COUNT(*)=1)
     ORDER BY p.person_id LIMIT 1`
  ).get() as { pid: number; nm: string; org: string } | undefined;
  const dup = db.prepare(
    `SELECT name nm FROM dim_person WHERE person_type='FACULTY' GROUP BY name HAVING COUNT(*)>1 ORDER BY name LIMIT 1`
  ).get() as { nm: string } | undefined;

  // ── person_external_id (강근거) ──
  const cust = (pid: number) => `4-2026-${String(9000000 + pid).slice(-7)}`;
  const orcid = (pid: number) => `0000-0002-${String(1000 + (pid % 9000)).padStart(4, "0")}-${String(1000 + (pid % 9000)).padStart(4, "0")}`;
  const insExt = db.prepare(`INSERT OR IGNORE INTO person_external_id (person_id,id_type,id_value,verify_status,is_active) VALUES (?,?,?,?,1)`);
  insExt.run(f0.pid, "KIPRIS_CUST_NO", cust(f0.pid), "ADMIN_VERIFIED");
  insExt.run(f1.pid, "ORCID", orcid(f1.pid), "SELF_CONFIRMED");

  // ── 데모 스테이징(2026 신규 후보) ──
  const paperAttrs = (occ: string, doi: string, extra: Record<string, any>) => ({
    source_kind: "PAPER", title: `[수집데모] 2026 신규 논문 ${doi}`, year: 2026, occurred_on: occ,
    doi, journal: "Journal of KMU Collection", volume: 1, issue: 1, pages: "1-10", ...extra,
  });
  const ipAttrs = (occ: string, number: string, extra: Record<string, any>) => ({
    source_kind: "IP", title: `[수집데모] 2026 신규 특허 ${number}`, year: 2026, occurred_on: occ,
    ip_kind: extra.ip_kind ?? "DOM_REG", registered: true, inventor_share: extra.inventor_share ?? 1.0,
    attributes: { number, ...(extra.customer_no ? { customer_no: extra.customer_no } : {}) },
  });
  type Demo = { key: string; sourceKey: string; srid: string; indicator: string; name: string | null; affil: string | null; attrs: Record<string, any> };
  const demos: Demo[] = [
    { key: "D1", sourceKey: "MOCK_KIPRIS", srid: "DEMO-KIPRIS-1", indicator: "I01", name: f0.nm, affil: f0.org,
      attrs: ipAttrs("2026-05-10", "10-2026-7990001", { ip_kind: "DOM_REG", inventor_share: 0.5, customer_no: cust(f0.pid) }) },
    { key: "D2", sourceKey: "MOCK_OPENALEX", srid: "DEMO-OA-2", indicator: "R01", name: f1.nm, affil: f1.org,
      attrs: paperAttrs("2026-04-15", "10.9999/demo.2026.0002", { orcid: orcid(f1.pid), if_band: "SCIE_P25", grade: "SCI", author_role: "FIRST", author_n: 3, author_k: 1, is_fusion: false }) },
    { key: "D5", sourceKey: "MOCK_KIPRIS", srid: "DEMO-KIPRIS-5", indicator: "I01", name: f3.nm, affil: f3.org,
      attrs: ipAttrs("2026-06-01", "10-2026-7990005", { ip_kind: "DOM_REG", inventor_share: 1.0 }) },
    { key: "D6", sourceKey: "MOCK_KIPRIS", srid: "DEMO-KIPRIS-6", indicator: "I01", name: f0.nm, affil: f0.org,
      attrs: ipAttrs("2026-01-15", "10-2026-7990006", { ip_kind: "SW", inventor_share: 0.5, customer_no: cust(f0.pid) }) },
  ];
  if (uniq) demos.push({ key: "D3", sourceKey: "MOCK_OPENALEX", srid: "DEMO-OA-3", indicator: "R01", name: uniq.nm, affil: uniq.org,
    attrs: paperAttrs("2026-03-20", "10.9999/demo.2026.0003", { if_band: "KCI", grade: "KCI", author_role: "SOLE", author_n: 1, author_k: 1 }) });
  if (dup) demos.push({ key: "D4", sourceKey: "MOCK_OPENALEX", srid: "DEMO-OA-4", indicator: "R01", name: dup.nm, affil: null,
    attrs: paperAttrs("2026-02-10", "10.9999/demo.2026.0004", { if_band: "SCIE_GEN", grade: "SCI", author_role: "CO", author_n: 5, author_k: 1 }) });

  const insRaw = db.prepare(`INSERT INTO harvest_raw (source_key, source_record_id, payload, payload_hash, fetched_at) VALUES (?,?,?,?,?)`);
  const insStg = db.prepare(
    `INSERT INTO staging_activity (raw_id, source_key, source_record_id, indicator_id, candidate_name, candidate_affil, proposed_attributes, dedup_key, dedup_key_kind, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`
  );
  const idOf: Record<string, number> = {}, dkOf: Record<string, string | null> = {};
  for (const d of demos) {
    const payload = JSON.stringify(d.attrs);
    const rawId = Number(insRaw.run(d.sourceKey, d.srid, payload, sha256(`${d.sourceKey}|${d.srid}|${payload}`), now).lastInsertRowid);
    const dk = computeDedupKey(d.attrs);
    const sid = Number(insStg.run(rawId, d.sourceKey, d.srid, d.indicator, d.name, d.affil, payload, dk?.key ?? null, dk?.kind ?? null, now).lastInsertRowid);
    db.prepare(`UPDATE staging_activity SET cluster_id=? WHERE staging_id=?`).run(sid, sid); // 단일 dk 클러스터 = 자기자신(ap 정합)
    idOf[d.key] = sid; dkOf[d.key] = dk?.key ?? null;
  }

  // ── 거절 기억: D5 dedup_key 를 DEDUP_KEY 스코프로 차단 → EXCLUDED ──
  if (dkOf["D5"]) db.prepare(
    `INSERT OR IGNORE INTO match_exclusion (person_id, scope_kind, scope_value, reason_code) VALUES (?, 'DEDUP_KEY', ?, 'DUPLICATE')`
  ).run(f3.pid, dkOf["D5"]);

  // ── 매칭(전 UNMATCHED: 실 echo 1305 + 데모) ──
  const matchReport = matchStagingRecords(db);

  // ── 승격 데모(2026 표적만) ──
  const hr: Session = { role: "HR_TEAM", viewer: null };
  const selfF1: Session = { role: "FACULTY", viewer: f1.pid };
  let promotedAuto = 0, promotedClaimed = 0, frozenBlocked = 0;
  const tryRun = (fn: () => void, onErr?: (e: any) => void) => { try { fn(); } catch (e) { onErr?.(e); } };
  tryRun(() => { promoteStagingInTx(db, hr, idOf["D1"], params); promotedAuto++; });
  tryRun(() => { claimStagingInTx(db, selfF1, idOf["D2"]); promoteStagingInTx(db, hr, idOf["D2"], params); promotedClaimed++; });
  if (idOf["D3"]) tryRun(() => { claimStagingInTx(db, hr, idOf["D3"]); promoteStagingInTx(db, hr, idOf["D3"], params); promotedClaimed++; });
  tryRun(() => { promoteStagingInTx(db, hr, idOf["D6"], params); }, (e) => { if (String(e?.message ?? e).includes("frozen")) frozenBlocked++; });

  const st = (sid: number | undefined) => sid == null ? "-" : ((db.prepare(`SELECT match_status s FROM staging_activity WHERE staging_id=?`).get(sid) as any)?.s ?? "-");
  return {
    extIds: 2, demoInserted: demos.length, matchReport, promotedAuto, promotedClaimed, frozenBlocked,
    demoStatus: { D1: st(idOf["D1"]), D2: st(idOf["D2"]), D3: st(idOf["D3"]), D4: st(idOf["D4"]), D5: st(idOf["D5"]), D6: st(idOf["D6"]) },
  };
}

/**
 * Stage 4 (B2) — What-if 시뮬 대체버전 데모. PV=3 DRAFT(derived_from=2) 를 시드한다.
 *  PV=2 의 param_coefficient·param_track_weight·param_grade_policy 를 전량 복제한 뒤
 *  한 계수군(paper_band 상위밴드)만 소폭 상향 → simulate(simPV=3) 의 R01 재환산 데모 기준.
 * ★PV=2(ACTIVE·is_default) 불변 · 기존 fact 미영향(시뮬은 미영속) · RNG 미접촉(마스터 스트림 불변).
 *   track_weight·grade_policy 도 복제(미복제 시 loadParams(3) 의 트랙가중·등급정책 공란 → 시뮬 불능).
 */
function seedSimDraftPV(db: Database.Database): { changedKeys: number } {
  db.exec(`
    INSERT OR IGNORE INTO param_version
      (param_version_id,label,effective_from,is_default,note,status,derived_from,created_at,benchmark_stale)
    VALUES (3,'지표체계 v1.2 시뮬 초안(paper_band 상향)','2026-07-20',0,
            'What-if 시뮬 대체버전 데모 — paper_band 상위밴드 +10%(재환산 시연). ACTIVE 아님·미배선.',
            'DRAFT',2,'2026-07-20',1);
    INSERT INTO param_coefficient (param_version_id,coef_group,coef_key,coef_value,note)
      SELECT 3,coef_group,coef_key,coef_value,note FROM param_coefficient WHERE param_version_id=2;
    INSERT INTO param_track_weight (param_version_id,track_code,track_name,w_R,w_E,w_I,w_S,is_default_track)
      SELECT 3,track_code,track_name,w_R,w_E,w_I,w_S,is_default_track FROM param_track_weight WHERE param_version_id=2;
    INSERT INTO param_grade_policy (param_version_id,target_type,mode,grade,cut_score,dist_ratio)
      SELECT 3,target_type,mode,grade,cut_score,dist_ratio FROM param_grade_policy WHERE param_version_id=2;
    UPDATE param_coefficient SET coef_value=ROUND(coef_value*1.1,2)
      WHERE param_version_id=3 AND coef_group='paper_band' AND coef_key IN ('SNC','SCIE_P5','SCIE_P10','SCIE_P25');
    INSERT INTO param_version_event (param_version_id,from_status,to_status,reason)
      VALUES (3,NULL,'DRAFT','시뮬 대체버전 초안 생성(paper_band 상향)');
  `);
  const changedKeys = (db.prepare(
    `SELECT COUNT(*) n FROM param_coefficient a JOIN param_coefficient b
       ON a.coef_group=b.coef_group AND a.coef_key=b.coef_key
     WHERE a.param_version_id=3 AND b.param_version_id=2 AND a.coef_value<>b.coef_value`
  ).get() as { n: number }).n;
  return { changedKeys };
}

function main() {
  const t0 = Date.now();
  const seed = argSeed();
  const db = new Database(DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  const existing = db.prepare("SELECT COUNT(*) n FROM dim_person").get() as { n: number };
  if (existing.n > 0) {
    console.error("[seed] 이미 데이터가 있습니다. 먼저 npm run db:init 을 실행하세요.");
    process.exit(1);
  }

  const rng = new Rng(seed);
  console.log(`[seed] 시드='${seed}' 로 생성 시작`);

  db.exec("BEGIN");
  seedParams(db);
  seedStaffParams(db);
  const params = loadParams(db, PARAM_VERSION_ID);
  const { faculty, depts, staff, adminDepts } = generateCore(db, rng.derive("core"));
  console.log(`[seed] 조직·인물 완료 — 교수 ${faculty.length}명, 학과 ${depts.length}개, 직원 ${staff.length}명, 부서 ${adminDepts.length}개`);

  // 워크플로 전이표(A1) — generateCore(role 삽입) 이후에 삽입(actor_role_code → role FK). RNG 미사용(스트림 불변).
  const wf = seedWfTransitions(db);
  console.log(`[seed] 워크플로 전이표 — ${wf.wfKeys}개 wf_key, 전이 ${wf.transitions}건`, wf.byKey);

  const pymap = generateActivities(db, rng.derive("activity"), faculty, params);
  const nAct = (db.prepare("SELECT COUNT(*) n FROM fact_activity").get() as { n: number }).n;
  console.log(`[seed] 교수 실적 완료 — fact_activity ${nAct}건`);

  const report = generateEvaluation(db, rng.derive("eval"), faculty, pymap, params, depts);

  const staffRep = generateStaff(db, rng.derive("staff"), staff, adminDepts, params);
  console.log(`[seed] 직원 완료 — 평가 ${staffRep.nEval}건, 활동 ${staffRep.nAct}건, 2025-2 평균 ${staffRep.avgComposite}, 등급`, staffRep.gradeDist);

  const fbRep = generateFeedback(db, rng.derive("feedback"), staff, params);
  console.log(`[seed] 동료평가 360° — ${fbRep.nRows}행(대상 ${fbRep.nSubjects}명), 응답 ${fbRep.responded}/${fbRep.invited}, 평균 ${fbRep.meanOverall}/5, 관계분포`, fbRep.relDist);

  const wlRep = generateWorklog(db, rng.derive("worklog"), staff);
  console.log(`[seed] 업무일지(SELF_REPORT) — ${wlRep.nRows}행(직원 ${wlRep.nStaff}명, 반기당 평균 ${wlRep.perHalfAvg}건, 부서특화 ${wlRep.deptSpecific})`);

  // Stage 3 수집 MOCK — 하베스트·스테이징(006). 독립 Rng(마스터 스트림 미접촉 → 생성기 6스트림·수치 완전 불변).
  // ★fact_* 미변경(신규 테이블에만 적재) → 교수/직원 40종 비회귀. staging 전행 UNMATCHED·person_id NULL(007 미개입).
  const harvestRng = new Rng(`${seed}::harvest`);
  const hvRep = seedHarvest(db, harvestRng);
  console.log(
    `[seed] 수집 스테이징(MOCK) — staging ${hvRep.stagingTotal}행, 클러스터 ${hvRep.clusters}개(강키 size≥2 ${hvRep.strongClusters}, 소스간 ${hvRep.crossSourceClusters}), 전행 UNMATCHED(비UNMATCHED ${hvRep.nonUnmatched}·person NOT NULL ${hvRep.personNotNull})`,
    hvRep.bySource
  );
  for (const r of hvRep.runs)
    console.log(`         · ${r.label}: fetched ${r.result.fetched} / new ${r.result.inserted} / dup ${r.result.dup} / ${r.result.status}${r.result.resumeCursor ? ` (resume=${r.result.resumeCursor})` : ""}`);

  finalizeOrgRbac(db);
  // 011은 fresh 경로에서 직원 조직 생성 전에 적용되므로, PDF 관련부서 원문명 중 정확히 일치하는
  // 조직만 이 시점에 FK로 해소한다. 유사명은 임의 연결하지 않고 관리자 검수 상태로 유지한다.
  db.exec(`
    UPDATE strategy_org_map
       SET org_id=(SELECT MIN(o.org_id) FROM dim_org o WHERE o.name=strategy_org_map.target_label AND o.is_active=1),
           target_type='ORG'
     WHERE target_type='UNRESOLVED_LABEL'
       AND EXISTS (SELECT 1 FROM dim_org o WHERE o.name=strategy_org_map.target_label AND o.is_active=1);
  `);
  const nOff = (db.prepare("SELECT COUNT(*) n FROM dim_org WHERE org_class='OFFICE'").get() as { n: number }).n;
  const nTeamBad = (db.prepare("SELECT COUNT(*) n FROM dim_org WHERE org_class='TEAM' AND parent_id NOT IN (SELECT org_id FROM dim_org WHERE org_class='OFFICE')").get() as { n: number }).n;
  console.log(`[seed] 조직위계·직위·권한 정합 — 처(OFFICE) ${nOff}개, 처 밖 팀 ${nTeamBad}개(0이어야 정상), position_code·role.permissions 백필`);
  // B2 평가자 배정 (RNG 미사용·멱등) — finalizeOrgRbac 이후 조직·직원·사이클 확정 시점에서 실행.
  const asg = generateAssignment(db);
  console.log(`[seed] 평가자 배정 — 승격 처장 ${asg.promotedOffices}·본부장 ${asg.promotedHq}, 위원scope ${asg.committeeScopeBackfilled} · STAFF 1차 ${asg.staffFirst}/2차 ${asg.staffSecond} · COMMITTEE ${asg.committee} · 미배정(20252) ${countUnassigned(db, 20252)}, basis`, asg.basisDist);
  // Stage 4 (A2) 소급 정의역 확정 — freeze(seedOperational) 이전에 reg_domain 백필(fresh 경로).
  backfillRegDomain(db);
  const rdDist = db.prepare(`SELECT COALESCE(reg_domain,'(NULL)') d, COUNT(*) n FROM dim_indicator GROUP BY reg_domain ORDER BY reg_domain`).all() as { d: string; n: number }[];
  console.log(`[seed] Stage4 reg_domain 백필 —`, Object.fromEntries(rdDist.map((r) => [r.d, r.n])));
  seedOperational(db);
  const nAtt = (db.prepare("SELECT COUNT(*) n FROM fact_term_attestation").get() as { n: number }).n;
  console.log(`[seed] Stage1 운영행 — 2026 FACULTY cycle + term_window(20252/20261) + 학기확정 데모 ${nAtt}건`);

  // Stage 3 매칭·claim·승격(007) 데모 — seedOperational(frozen attestation) 이후. 2026 표적으로 2025 통계 격리.
  const col = seedCollectionDemo(db, params);
  console.log(
    `[seed] 수집 매칭 — ${col.matchReport.total}행 처리:`, col.matchReport.counts,
    `(θ=${col.matchReport.threshold})`
  );
  console.log(
    `[seed] 수집 승격 데모 — ext_id ${col.extIds}, 데모 ${col.demoInserted}건 · AUTO ${col.promotedAuto} · 사람claim→승격 ${col.promotedClaimed} · frozen차단 ${col.frozenBlocked}`,
    col.demoStatus
  );

  // Stage 4 (A2) 정정요청 데모(3상태) — freeze·reg_domain 백필 이후. APPLIED 는 연구 소급(트리거 통과) 경로를 실제로 태운다.
  const corr = seedCorrectionDemo(db);
  const ev = seedEvidenceMock(db, corr.appliedCorrectionId, corr.appliedActivityId);
  console.log(
    `[seed] Stage4 정정 데모 — FILED #${corr.filed}·REVIEWING #${corr.reviewing}·APPLIED #${corr.appliedCorrectionId}` +
    `(activity#${corr.appliedActivityId ?? "-"}, is_retroactive=${corr.appliedRetro}) · 증빙 MOCK ${ev}건(fact_activity 4 + 정정 1)`
  );

  // Stage 4 (B2) 저널 등급 마스터 배선(D24) — 전 활동 생성(수집·정정 소급 포함) 이후. RNG 미접촉.
  //   R01 실체화 저널로 journal_metric MOCK 적재 → act_paper.jm_id/journal_match 링크(현행 마스터 v1).
  seedJournalMaster(db);
  const jr = normalizeAndLinkPapers(db, 1);
  const nJm = (db.prepare("SELECT COUNT(*) n FROM journal_metric").get() as { n: number }).n;
  console.log(`[seed] Stage4 저널마스터(D24) — journal_metric ${nJm}행 · R01 링크 NORM ${jr.linked}/미매칭 ${jr.unmatched}`);

  // Stage 4 (B2) What-if 시뮬 대체버전(PV=3 DRAFT) — PV=2 불변·미배선(어떤 cycle 도 참조 안 함).
  const sim = seedSimDraftPV(db);
  console.log(`[seed] Stage4 시뮬 대체버전 — PV=3 DRAFT(derived_from=2) · 변경 계수 ${sim.changedKeys}건(paper_band 상향)`);

  // 워크플로 라우팅 확정(A1) — dim_cycle.wf_key 멱등 백필 + layer_mode 쇼케이스(2026은 REG_ONLY 유지).
  db.exec(`
    UPDATE dim_cycle SET wf_key=CASE WHEN target_type='STAFF' THEN 'STAFF_EVAL' ELSE 'FACULTY_EVAL' END, wf_version=1 WHERE wf_key IS NULL;
    UPDATE dim_cycle SET layer_mode='REG_PLUS_GRADE' WHERE cycle_id IN (2021,2022,2023,2024,2025) OR cycle_id>20000;
  `);
  const nWfCycle = (db.prepare("SELECT COUNT(*) n FROM dim_cycle WHERE wf_key IS NOT NULL").get() as { n: number }).n;
  const nLayer = (db.prepare("SELECT COUNT(*) n FROM dim_cycle WHERE layer_mode='REG_PLUS_GRADE'").get() as { n: number }).n;
  console.log(`[seed] 워크플로 라우팅 — wf_key 배정 ${nWfCycle}개 사이클, layer_mode REG_PLUS_GRADE ${nLayer}개(2026 REG_ONLY 유지)`);
  db.exec("COMMIT");

  const nScore = (db.prepare("SELECT COUNT(*) n FROM fact_indicator_score").get() as { n: number }).n;
  const nEval = (db.prepare("SELECT COUNT(*) n FROM fact_evaluation").get() as { n: number }).n;
  db.close();

  console.log(`[seed] 환산점수 ${nScore}건, 평가 ${nEval}건`);
  console.log(`[seed] 2025 종합점수 평균 = ${report.compositeMean} (목표 80~90)`);
  console.log(`[seed] 2025 등급 분포 =`, report.gradeDist);
  console.log(`[seed] Quality Gate(V_2024) 충족 ${report.gatePass}/${report.gateTotal}명, MT 달성률 평균 ${report.mtMean}%`);
  console.log(`[seed] 완료 (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}

main();
