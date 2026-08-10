/**
 * 정합성 검증 (v1.2). 실패 시 exit 1. 리포트 → data/validation-report.txt.
 * (a) 개인합계=학과집계  (b) 등급 상대상한(계열그룹)  (c) 종합평균 80~90
 * (d) field별 논문 분포 sanity + 1인당 SCI급 0.3~0.8  (e) 학과-주제 정합
 * (f) 도메인·버전 라우팅 정합  (g) Quality Gate 분포  (h) Moving Target 달성률 분포
 */
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DEPARTMENTS } from "../src/generator/content/departments";
import { DEPT_TYPES, deptTypeOf } from "../src/generator/staffData";
// (v) 행위검사용: queries 는 next/headers 를 getSession 내부에서만 지연 import 하므로 tsx 에서 직접 import 가능.
import { facultyEval, staffEval, evalById, workflowQueue, staffWorkflowQueue, operationalStatus, gradeDist, canViewStaff, canViewPerson, overviewFaculty, overviewStaff, drilldown, claimInbox, ambiguousQueue } from "../src/lib/queries";
import { Session, MASK_MIN, ROLES, EXPORT_SESSION } from "../src/lib/rbac";
// (y) 왕복검사 오라클: term_id 정본 귀속규칙 단일소스.
import { termIdFromDate } from "../src/lib/term";
// Stage2 신규 검사(ad~an): 워크플로 엔진·배정·RBAC 구동계층 직접 import(행위검사).
//   roles.ts/assignment.ts 가 server-only 마커를 두지 않은 이유와 동일 — tsx 검증러너가 import 체인을 지난다.
import { assertGuardsRegistered, applyTransitionInTx } from "../src/lib/workflow";
import { fileCorrectionInTx, applyCorrectionInTx } from "../src/lib/correction";
import { countUnassigned } from "../src/lib/assignment";
import { loadRoles, can } from "../src/server/auth/roles";
import { ROLE_PERMISSIONS } from "../src/generator/roleModel";
// Stage5 비식별 스냅샷 검사(bj·bl): 잔존 실명 스캔용 인명 풀(정본 = 생성기 lexicon).
import { SURNAMES, GIVEN } from "../src/generator/content/lexicon";
// Stage3 수집(006) 검사(ao~ar): dedup 오라클 단일소스(러너·007·validate 공유).
import { computeDedupKey, STRONG_KINDS } from "../src/core/dedup";
// Stage4 시뮬(B2) 검사(bc~bh): What-if 코어·재환산·저널 영향분석 직접 import(행위검사, readonly 주입).
import { simulate } from "../src/lib/simulation";
import { convertedScoreOf } from "../src/lib/recompute";
import { loadParams } from "../src/core/scoring/params";
import { resolveParamVersion } from "../src/lib/paramVersion";
import { journalImpactReport, resolveJournalMetricAt, currentMasterVersion } from "../src/lib/journal";
import { buildRewardPreview } from "../src/lib/admin/performance";

const DB_PATH = process.env.KMU_DB_PATH || path.join(process.cwd(), "data", "kmu.db");
const REPORT = path.join(process.cwd(), "data", "validation-report.txt");
const EVAL_YEAR = 2025;
const LAMBDA: Record<string, number> = { 인문: 1.0, 사회: 1.4, 경상: 1.6, 체육: 0.8, 예능: 0.8, ENA: 2.8, ENB: 2.3, ENC: 1.8 };

type Check = { name: string; pass: boolean; detail: string };
type Push = (name: string, pass: boolean, detail: string) => void;

// ══════════════════ Stage 5 (A) 비식별 데모 검사 (bi~bl) ══════════════════
// bk 는 양 DB·기본모드 공통(PUBLIC_DEMO 무결성). bi·bj·bl 은 데모 스냅샷(KMU_DB_PATH) 전용.
// 잔존 실명 스캔 정규식: 생성기 인명 풀(SURNAMES×GIVEN). 가명(교원/직원 ####)은 매칭 안 됨.
// 한글 경계 가드((?<![가-힣])…(?![가-힣])): 실명은 항상 JSON 구분자(따옴표·쉼표·공백)로 분리된 독립 토큰이므로 매칭되고,
// 학술 어휘 내부 부분열(예 "베이지안"⊃"이지안", "베이"⊃…)은 앞뒤 한글에 붙어 있어 제외 → 오탐 0.
const RESIDUAL_NAME_RE = new RegExp(`(?<![가-힣])(?:${SURNAMES.join("|")})(?:${GIVEN.join("|")})(?![가-힣])`);

/** (bk) PUBLIC_DEMO 무결성 — 코드 프로파일·can() 격리·DB role 행·캐논 등치(양 DB). loadRoles 로 can() 캐시 warm. */
function checkPublicDemoIntegrity(db: Database.Database, push: Push): void {
  const pub: Session = { role: "PUBLIC_DEMO", viewer: null };
  const seeRawFalse = ROLES.PUBLIC_DEMO?.seeIndividualRaw === false;
  const exportIsPub = EXPORT_SESSION.role === "PUBLIC_DEMO";
  let boot = true, bootErr = "";
  try { loadRoles(db); } catch (e) { boot = false; bootErr = (e as Error).message; }
  const canOrgRead = can(pub, "ORG_ALL_READ") === true;             // 능력형 → true
  const canSeeRaw = can(pub, "SEE_RAW", { subjectPersonId: 1 }) === false; // perm 미보유 → false
  const canEvalStaff = can(pub, "EVAL_STAFF") === false;             // perm 미보유 → false
  const row = db.prepare(`SELECT scope, permissions FROM role WHERE role_code='PUBLIC_DEMO'`).get() as { scope: string; permissions: string } | undefined;
  let dbPerms: string[] = []; try { dbPerms = JSON.parse(row?.permissions || "[]"); } catch { dbPerms = []; }
  const dbScope = row?.scope === "ORG_ALL";
  const dbPermsOk = dbPerms.length === 1 && dbPerms[0] === "ORG_ALL_READ";
  const canonOk = JSON.stringify(ROLE_PERMISSIONS.PUBLIC_DEMO) === JSON.stringify(["ORG_ALL_READ"]);
  const pass = seeRawFalse && exportIsPub && boot && canOrgRead && canSeeRaw && canEvalStaff && !!row && dbScope && dbPermsOk && canonOk;
  push("(bk) PUBLIC_DEMO 무결성(코드·DB·can 격리)", pass,
    pass
      ? `ROLES.seeIndividualRaw=false · EXPORT_SESSION.role=PUBLIC_DEMO · loadRoles 부팅검증 통과 · can(ORG_ALL_READ)=true·can(SEE_RAW)=false·can(EVAL_STAFF)=false · role(scope=ORG_ALL·perms=["ORG_ALL_READ"]) · 캐논 일치`
      : `seeRawFalse=${seeRawFalse}·export=${exportIsPub}·boot=${boot}${bootErr ? "(" + bootErr + ")" : ""}·ORG_ALL_READ=${canOrgRead}·SEE_RAW차단=${canSeeRaw}·EVAL_STAFF차단=${canEvalStaff}·role존재=${!!row}·scope=${dbScope}·perms=${dbPermsOk}·canon=${canonOk}`);
}

/** (bi) 스냅샷 비움 — 민감·수집·감사·세션 테이블 COUNT=0 + build_mode=DEMO_SNAPSHOT(데모 전용). */
function checkSnapshotEmptied(db: Database.Database, push: Push): void {
  const tables = ["staging_activity", "harvest_source", "harvest_job", "harvest_raw", "audit_log", "app_session", "evidence_file", "person_external_id", "match_exclusion"];
  const nonEmpty: string[] = [];
  for (const t of tables) {
    const n = (db.prepare(`SELECT COUNT(*) n FROM ${t}`).get() as { n: number }).n;
    if (n !== 0) nonEmpty.push(`${t}=${n}`);
  }
  const bm = (db.prepare(`SELECT value FROM system_setting WHERE key='build_mode'`).get() as { value: string } | undefined)?.value;
  const bmOk = bm === "DEMO_SNAPSHOT";
  const pass = nonEmpty.length === 0 && bmOk;
  push("(bi) 스냅샷 비움(민감·수집·감사·세션 COUNT=0 + build_mode)", pass,
    pass ? `${tables.length}개 테이블 전부 COUNT=0 · build_mode=DEMO_SNAPSHOT`
         : `비움 위반 [${nonEmpty.join(", ") || "-"}] · build_mode=${bm ?? "미설정"}`);
}

/** (bj) 비식별 완전성 — 이름·코드·로그인 패턴 + 잔존 실명 스캔(attributes·서술컬럼) 0건(데모 전용). */
function checkDeidentification(db: Database.Database, push: Push): void {
  const badName = (db.prepare(`SELECT COUNT(*) n FROM dim_person WHERE name NOT GLOB '교원 [0-9][0-9][0-9][0-9]' AND name NOT GLOB '직원 [0-9][0-9][0-9][0-9]'`).get() as { n: number }).n;
  const badCode = (db.prepare(`SELECT COUNT(*) n FROM dim_person WHERE person_code NOT GLOB 'F[0-9][0-9][0-9][0-9]' AND person_code NOT GLOB 'S[0-9][0-9][0-9][0-9]'`).get() as { n: number }).n;
  const badLogin = (db.prepare(`SELECT COUNT(*) n FROM app_user WHERE login_id NOT GLOB 'user[0-9][0-9][0-9][0-9]'`).get() as { n: number }).n;
  // 잔존 실명 스캔: fact_activity.attributes + 서술컬럼(scrub 대상)에 SURNAMES×GIVEN 매칭 0.
  const scan: [string, string][] = [
    ["fact_activity", "attributes"], ["fact_activity", "reject_comment"], ["fact_activity", "retro_reason"],
    ["fact_evaluation", "self_comment"], ["fact_evaluation", "chair_comment"], ["fact_evaluation", "committee_comment"], ["fact_evaluation", "impact_narrative"],
    ["fact_appeal", "reason"], ["fact_appeal", "resolution"],
    ["fact_feedback", "comment"], ["wf_step_log", "comment"],
    ["fact_correction_request", "proposed_change"], ["fact_correction_request", "resolution_note"],
  ];
  let residual = 0; const ex: string[] = [];
  for (const [tbl, col] of scan) {
    for (const r of db.prepare(`SELECT rowid id, ${col} v FROM ${tbl} WHERE ${col} IS NOT NULL`).all() as { id: number; v: string }[]) {
      const m = r.v && RESIDUAL_NAME_RE.exec(r.v);
      if (m) { residual++; if (ex.length < 4) ex.push(`${tbl}.${col}#${r.id}:${m[0]}`); }
    }
  }
  const pass = badName === 0 && badCode === 0 && badLogin === 0 && residual === 0;
  push("(bj) 비식별 완전성(이름·코드·로그인 패턴 + 잔존 실명 0)", pass,
    pass ? `dim_person.name(^(교원|직원) \\d{4})·person_code(^[FS]\\d{4})·app_user.login_id(^user\\d{4}) 전부 적합 · 잔존 실명 스캔 ${scan.length}컬럼 0건`
         : `name위반 ${badName}·code위반 ${badCode}·login위반 ${badLogin}·잔존실명 ${residual}${ex.length ? " (" + ex.join(" / ") + ")" : ""}`);
}

/** (bl) 소셀·마스킹 게이트 — canViewPerson/canViewStaff(PUBLIC_DEMO)=masked · overview 익명(데모 전용). */
function checkMaskingGate(db: Database.Database, push: Push): void {
  const pub: Session = { role: "PUBLIC_DEMO", viewer: null };
  const facP = db.prepare(`SELECT person_id id FROM dim_person WHERE person_type='FACULTY' ORDER BY person_id LIMIT 1`).get() as { id: number } | undefined;
  const stfP = db.prepare(`SELECT person_id id FROM dim_person WHERE person_type='STAFF' ORDER BY person_id LIMIT 1`).get() as { id: number } | undefined;
  const parts: string[] = []; let pass = true;
  if (facP) { const r = canViewPerson(pub, facP.id); if (!(r.ok && r.masked)) pass = false; parts.push(`canViewPerson#${facP.id} ok=${r.ok}·masked=${r.masked}`); }
  else { pass = false; parts.push("교원 표본없음"); }
  if (stfP) { const r = canViewStaff(pub, stfP.id); if (!(r.ok && r.masked)) pass = false; parts.push(`canViewStaff#${stfP.id} ok=${r.ok}·masked=${r.masked}`); }
  else { pass = false; parts.push("직원 표본없음"); }
  const of = overviewFaculty(pub);
  const os = overviewStaff(pub);
  const facReal = of.people.some((p) => RESIDUAL_NAME_RE.test(p.name));
  const stfReal = os.people.some((p) => RESIDUAL_NAME_RE.test(p.name));
  if (!(of.masked && os.masked)) pass = false;
  if (facReal || stfReal) pass = false;
  parts.push(`overviewFaculty(masked=${of.masked}·n=${of.people.length}·실명=${facReal})`);
  parts.push(`overviewStaff(masked=${os.masked}·n=${os.people.length}·실명=${stfReal})`);
  push("(bl) 소셀·마스킹 게이트(PUBLIC_DEMO 집계 익명)", pass, parts.join(" · "));
}

/** 리포트 작성·저장 후 종료(코드 = 실패 항목 유무). 기본·데모 양 경로 공통. */
function writeReport(checks: Check[]): never {
  const lines: string[] = [];
  lines.push("=".repeat(62));
  lines.push("국민대 성과관리통합시스템 — 데이터 정합성 검증 리포트 (v1.2)");
  lines.push(`생성: ${new Date().toISOString()}`);
  lines.push("=".repeat(62));
  let allPass = true;
  for (const c of checks) {
    if (!c.pass) allPass = false;
    lines.push(`[${c.pass ? "PASS" : "FAIL"}] ${c.name}`);
    if (c.detail) lines.push(`       ${c.detail}`);
  }
  lines.push("-".repeat(62));
  lines.push(allPass ? "결과: 전체 통과 ✅" : "결과: 실패 항목 있음 ❌");
  const out = lines.join("\n");
  fs.writeFileSync(REPORT, out + "\n");
  console.log(out);
  console.log(`\n[validate] 리포트 저장 → ${REPORT}`);
  process.exit(allPass ? 0 : 1);
}

// ── 정적 스캔 유틸 (검사 t·u·w 공통) ──
// 대상 루트: src/lib/**·app/**. validate.ts 자체·scripts/·계산엔진(src/core/scoring)은 스캔 대상이 아니다.
const SRC_ROOTS = ["src/lib", "app"];
function collectSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) walk(fp);
      else if (/\.tsx?$/.test(e.name)) out.push(fp);
    }
  };
  for (const r of SRC_ROOTS) walk(path.join(process.cwd(), r));
  return out;
}
/** 주석 제거(줄 번호 보존): 블록주석→공백치환(줄 수 유지), 라인주석→제거(단 '://' URL은 보호). */
function stripComments(text: string): string {
  const noBlock = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  return noBlock.replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function main() {
  // Stage5: --mode=demo 는 비식별 스냅샷(KMU_DB_PATH=data/kmu-demo.db) 대상 bi~bl 만. 기본은 60종 + bk.
  const DEMO = process.argv.includes("--mode=demo");
  const DB_EFF = process.env.KMU_DB_PATH || DB_PATH;
  const db = new Database(DB_EFF, { readonly: true });
  const checks: Check[] = [];
  const push = (name: string, pass: boolean, detail: string) => checks.push({ name, pass, detail });

  if (DEMO) {
    checkSnapshotEmptied(db, push);       // (bi)
    checkDeidentification(db, push);      // (bj)
    checkPublicDemoIntegrity(db, push);   // (bk) — loadRoles 로 can() 캐시 warm(bl 선행 필요)
    checkMaskingGate(db, push);           // (bl)
    db.close();
    writeReport(checks);
    return;
  }

  // ── (a) 개인 합계 = ORG 집계 ──
  // 교수 지표만: ORG = SUM(PERSON) (직원 부서KPI는 ORG≠합계이므로 제외)
  const mism = db.prepare(
    `SELECT COUNT(*) n FROM (
       SELECT s.indicator_id, s.org_id, s.period_id,
              ABS(SUM(CASE WHEN s.grain='PERSON' THEN s.converted_score ELSE 0 END)
                - MAX(CASE WHEN s.grain='ORG' THEN s.converted_score ELSE 0 END)) diff,
              SUM(CASE WHEN s.grain='ORG' THEN 1 ELSE 0 END) has_org
       FROM fact_indicator_score s JOIN dim_indicator di ON di.indicator_id=s.indicator_id
       WHERE di.target_type='FACULTY'
       GROUP BY s.indicator_id, s.org_id, s.period_id
       HAVING has_org > 0 AND diff > 0.01)`
  ).get() as { n: number };
  push("(a) 개인합계=학과집계(교수)", mism.n === 0, `불일치 그룹 ${mism.n}개`);

  // ── (b) 등급 상대상한 (계열그룹, grade_rel 2025) ──
  const groups = [...new Set(DEPARTMENTS.map((d) => d.group))];
  const relRows: string[] = [];
  let relPass = true;
  for (const g of groups) {
    const r = db.prepare(
      `SELECT e.grade_rel gr, COUNT(*) n FROM fact_evaluation e
       JOIN dim_person p ON p.person_id=e.person_id JOIN dim_org o ON o.org_id=p.org_id
       WHERE e.cycle_id=? AND o.series_group=? GROUP BY e.grade_rel`
    ).all(EVAL_YEAR, g) as { gr: string; n: number }[];
    const cnt: Record<string, number> = { S: 0, A: 0, B: 0, C: 0, D: 0 };
    let tot = 0;
    for (const x of r) { cnt[x.gr] = x.n; tot += x.n; }
    const sR = cnt.S / tot, saR = (cnt.S + cnt.A) / tot, dR = cnt.D / tot;
    const ok = sR <= 0.101 && saR <= 0.351 && dR <= 0.0501;
    if (!ok) relPass = false;
    relRows.push(`  ${g}(n=${tot}): S=${(sR * 100).toFixed(1)}% S+A=${(saR * 100).toFixed(1)}% D=${(dR * 100).toFixed(1)}%`);
  }
  push("(b) 등급 상대상한(S≤10%,S+A≤35%,D≤5%)", relPass, "\n" + relRows.join("\n"));

  // ── (c) 종합평균 80~90 ──
  const avg = (db.prepare(`SELECT AVG(composite_score + bonus_score) m FROM fact_evaluation WHERE cycle_id=?`).get(EVAL_YEAR) as { m: number }).m;
  push("(c) 2025 종합평균 80~90", avg >= 80 && avg <= 90, `평균=${avg.toFixed(2)}`);

  // ── (d) field별 논문 분포 + 1인당 SCI급 ──
  const facByField = db.prepare(
    `SELECT o.series f, COUNT(*) n FROM dim_person p JOIN dim_org o ON o.org_id=p.org_id WHERE p.person_type='FACULTY' GROUP BY o.series`
  ).all() as { f: string; n: number }[];
  const facMap = new Map(facByField.map((x) => [x.f, x.n]));
  const distRows: string[] = [];
  let distPass = true;
  for (const f of Object.keys(LAMBDA)) {
    const papers = (db.prepare(
      `SELECT COUNT(*) n FROM fact_activity fa JOIN dim_person p ON p.person_id=fa.person_id JOIN dim_org o ON o.org_id=p.org_id
       WHERE fa.indicator_id='R01' AND fa.period_id=? AND o.series=?`
    ).get(EVAL_YEAR, f) as { n: number }).n;
    const perFac = papers / (facMap.get(f) ?? 1);
    const ok = perFac >= LAMBDA[f] * 0.4 && perFac <= LAMBDA[f] * 1.9;
    if (!ok) distPass = false;
    distRows.push(`  ${f}: ${perFac.toFixed(2)}편/인 (λ=${LAMBDA[f]})`);
  }
  const sciPerFt = (db.prepare(`SELECT our_value v FROM ext_disclosure WHERE year=? AND metric_code='RES_PAPER_SCI_PER_FT'`).get(EVAL_YEAR) as { v: number }).v;
  const sciOk = sciPerFt >= 0.3 && sciPerFt <= 0.8;
  if (!sciOk) distPass = false;
  distRows.push(`  1인당 SCI급 논문 = ${sciPerFt} (앵커 0.3~0.8)`);
  push("(d) 논문 분포 sanity + SCI 앵커", distPass, "\n" + distRows.join("\n"));

  // ── (e) 학과-주제 정합 ──
  const topicMap = new Map<string, Set<string>>();
  for (const d of DEPARTMENTS) topicMap.set(d.name, new Set([...d.topics, ...d.enTopics]));
  const sample = db.prepare(
    `SELECT o.name dept, fa.attributes attrs FROM fact_activity fa JOIN dim_person p ON p.person_id=fa.person_id JOIN dim_org o ON o.org_id=p.org_id
     WHERE fa.indicator_id='R01' ORDER BY fa.activity_id LIMIT 2000`
  ).all() as { dept: string; attrs: string }[];
  let bad = 0; const badEx: string[] = [];
  for (const row of sample) {
    const topic = JSON.parse(row.attrs).topic as string;
    const pool = topicMap.get(row.dept);
    if (!pool || !pool.has(topic)) { bad++; if (badEx.length < 3) badEx.push(`${row.dept}←"${topic}"`); }
  }
  push("(e) 학과-주제 정합(논문 2000건)", bad === 0, bad === 0 ? "전부 소속 학과 풀에 속함" : `불일치 ${bad}건: ${badEx.join(", ")}`);

  // ── (f) 도메인 + 버전 라우팅 정합 ──
  const career = (db.prepare(`SELECT COUNT(*) n FROM prof_profile pr JOIN dim_person p ON p.person_id=pr.person_id WHERE pr.promoted_year < p.appointed_year OR pr.promoted_year > 2025`).get() as { n: number }).n;
  const chairAdmin = (db.prepare(`SELECT COUNT(*) n FROM prof_profile WHERE rank='조교수' AND is_admin_post=1`).get() as { n: number }).n;
  const vBad = (db.prepare(
    `SELECT COUNT(*) n FROM dim_person WHERE person_type='FACULTY' AND (
       (appointed_version='V_LEGACY' AND appointed_year>2019) OR
       (appointed_version='V_2019' AND (appointed_year<2020 OR appointed_year>2023)) OR
       (appointed_version='V_2024' AND appointed_year<2024))`
  ).get() as { n: number }).n;
  const vDist = db.prepare(`SELECT appointed_version v, COUNT(*) n FROM dim_person WHERE person_type='FACULTY' GROUP BY appointed_version`).all() as { v: string; n: number }[];
  push("(f) 도메인·버전 라우팅 정합", career === 0 && chairAdmin === 0 && vBad === 0,
    `경력위반 ${career}, 조교수보직 ${chairAdmin}, 버전-연도 불일치 ${vBad} | 분포 ${vDist.map((x) => `${x.v}:${x.n}`).join(" ")}`);

  // ── (g) Quality Gate 분포 (V_2024만) ──
  const gate = db.prepare(`SELECT quality_gate_pass pass, COUNT(*) n FROM fact_evaluation WHERE cycle_id=? AND quality_gate_pass IS NOT NULL GROUP BY quality_gate_pass`).all(EVAL_YEAR) as { pass: number; n: number }[];
  const gPass = gate.find((x) => x.pass === 1)?.n ?? 0;
  const gTot = gate.reduce((s, x) => s + x.n, 0);
  const basis = db.prepare(`SELECT quality_gate_basis b, COUNT(*) n FROM fact_evaluation WHERE cycle_id=? AND quality_gate_basis IS NOT NULL GROUP BY quality_gate_basis`).all(EVAL_YEAR) as { b: string; n: number }[];
  const gateLeak = (db.prepare(
    `SELECT COUNT(*) n FROM fact_evaluation e JOIN dim_person p ON p.person_id=e.person_id
     WHERE e.cycle_id=? AND e.quality_gate_pass IS NOT NULL AND p.appointed_version<>'V_2024'`
  ).get(EVAL_YEAR) as { n: number }).n;
  const gateOk = gTot > 0 && gPass > 0 && gPass < gTot && gateLeak === 0;
  push("(g) Quality Gate 분포(V_2024만)", gateOk, `충족 ${gPass}/${gTot} (근거 ${basis.map((x) => `${x.b}:${x.n}`).join(" ")}), 오적용 ${gateLeak}`);

  // ── (h) Moving Target 달성률 분포 ──
  const mt = db.prepare(`SELECT AVG(moving_target_rate) m, MIN(moving_target_rate) lo, MAX(moving_target_rate) hi, SUM(moving_target_rate>=150) pass, COUNT(*) n FROM fact_evaluation WHERE cycle_id=? AND moving_target_rate IS NOT NULL`).get(EVAL_YEAR) as { m: number; lo: number; hi: number; pass: number; n: number };
  const mtOk = mt.n > 0 && mt.m >= 110 && mt.m <= 150 && mt.pass > 0 && mt.pass < mt.n;
  push("(h) Moving Target 달성률 분포", mtOk, `평균 ${mt.m?.toFixed(1)}% (범위 ${mt.lo?.toFixed(0)}~${mt.hi?.toFixed(0)}), ≥150% 통과 ${mt.pass}/${mt.n}`);

  // ══════════════════ 직원(STAFF) 검증 ══════════════════
  const SHALF = 20252;
  // (i) 직원 등급 강제배분 상한 (S≤20%, S+A≤50%, D≤10%)
  const sg = db.prepare(`SELECT grade_rel g, COUNT(*) n FROM fact_evaluation WHERE cycle_id=? GROUP BY grade_rel`).all(SHALF) as any[];
  const sc: Record<string, number> = { S: 0, A: 0, B: 0, C: 0, D: 0 };
  let stot = 0; for (const x of sg) { sc[x.g] = x.n; stot += x.n; }
  const sS = sc.S / stot, sSA = (sc.S + sc.A) / stot, sD = sc.D / stot;
  push("(i) 직원 등급 상한(S≤20%,S+A≤50%,D≤10%)", sS <= 0.201 && sSA <= 0.501 && sD <= 0.101,
    `S=${(sS * 100).toFixed(0)}% S+A=${(sSA * 100).toFixed(0)}% D=${(sD * 100).toFixed(0)}% (n=${stot})`);

  // (j) 부서 KPI–개인 MBO 캐스케이딩 정렬 (MBO cascade_parent ∈ 소속 부서유형 KPI)
  const mboSample = db.prepare(
    `SELECT o.dept_type dt, fa.attributes attrs FROM fact_activity fa JOIN dim_person p ON p.person_id=fa.person_id JOIN dim_org o ON o.org_id=p.org_id
     WHERE fa.activity_type='MBO' ORDER BY fa.activity_id LIMIT 1500`
  ).all() as any[];
  let mboBad = 0;
  for (const r of mboSample) {
    const parent = JSON.parse(r.attrs).cascade_parent as string;
    const kpis = deptTypeOf(r.dt).kpis.map((k) => k.code);
    if (!kpis.includes(parent)) mboBad++;
  }
  push("(j) 부서KPI-개인MBO 캐스케이딩 정렬", mboBad === 0, mboBad === 0 ? `표본 ${mboSample.length}건 전부 소속 부서 KPI로 정렬` : `불일치 ${mboBad}건`);

  // (k) 개인 N21 = 소속 부서 KPI(ORG) 평균 정합 + 부서KPI 완전성
  const kpiOrgN = (db.prepare(`SELECT COUNT(*) n FROM fact_indicator_score WHERE grain='ORG' AND indicator_id LIKE 'K\\_%' ESCAPE '\\'`).get() as any).n;
  const expectKpi = DEPT_TYPES.reduce((s, dt) => s + dt.kpis.length * dt.count, 0) * 10; // ×10 반기
  const mism2 = (db.prepare(
    `SELECT COUNT(*) n FROM (
       SELECT s.person_id, s.period_id, s.raw_value me,
         (SELECT ROUND(AVG(o2.raw_value),1) FROM fact_indicator_score o2 JOIN dim_indicator di ON di.indicator_id=o2.indicator_id
          WHERE o2.grain='ORG' AND o2.org_id=s.org_id AND o2.period_id=s.period_id AND di.area='KPI') deptavg
       FROM fact_indicator_score s WHERE s.indicator_id='N21' AND s.grain='PERSON'
     ) WHERE ABS(me-deptavg)>0.11`
  ).get() as any).n;
  push("(k) 개인 MBO/KPI = 부서 집계 정합", mism2 === 0 && kpiOrgN === expectKpi,
    `N21≠부서평균 ${mism2}건, 부서KPI ORG ${kpiOrgN}/${expectKpi}`);

  // (l) 부서유형-업무 정합 (MBO 목표 ∈ 부서유형 mbo 풀)
  const typeMap = new Map<string, Set<string>>();
  for (const dt of DEPT_TYPES) typeMap.set(dt.code, new Set(dt.mbo));
  let typeBad = 0;
  for (const r of mboSample) {
    const goal = JSON.parse(r.attrs).goal as string;
    if (!typeMap.get(r.dt)?.has(goal)) typeBad++;
  }
  push("(l) 부서유형-업무 정합(MBO 표본)", typeBad === 0, typeBad === 0 ? "전부 소속 부서유형 과제풀에 속함" : `불일치 ${typeBad}건`);

  // ══════════════════ 동료평가 360° 검증 ══════════════════
  // (m) 익명성: rater_hash는 16진수 해시여야 하며 어떤 평가자 person_id와도 매칭되지 않아야 함
  const totalFb = (db.prepare(`SELECT COUNT(*) n FROM fact_feedback`).get() as any).n;
  const hashesOk = (db.prepare(`SELECT COUNT(*) n FROM fact_feedback WHERE rater_hash IS NULL OR rater_hash NOT GLOB '[0-9a-f]*'`).get() as any).n;
  // rater_hash 가 person_id(숫자)로 저장돼 유출되는 일이 없는지 (해시는 순수 16진수·길이 16)
  const leak = (db.prepare(`SELECT COUNT(*) n FROM fact_feedback WHERE rater_hash IN (SELECT CAST(person_id AS TEXT) FROM dim_person) OR LENGTH(rater_hash)<>16`).get() as any).n;
  push("(m) 동료평가 익명성(rater_hash 비식별)", totalFb > 0 && hashesOk === 0 && leak === 0,
    `총 ${totalFb}행, 비16진수 해시 ${hashesOk}건, 식별자 유출 ${leak}건`);

  // (n) 분포·응답률·관계유형 커버리지
  const fbAgg = db.prepare(`SELECT COUNT(DISTINCT subject_id) subj, SUM(responded) resp, COUNT(*) inv, AVG(CASE WHEN responded=1 THEN score_overall END) m, MIN(CASE WHEN responded=1 THEN score_overall END) lo, MAX(CASE WHEN responded=1 THEN score_overall END) hi FROM fact_feedback`).get() as any;
  const relN = (db.prepare(`SELECT COUNT(DISTINCT rel_type) n FROM fact_feedback WHERE responded=1`).get() as any).n;
  const respRate = fbAgg.resp / (fbAgg.inv || 1);
  const n40 = (db.prepare(`SELECT COUNT(*) n, ROUND(AVG(raw_value),2) m FROM fact_indicator_score WHERE indicator_id='N40' AND grain='PERSON'`).get() as any);
  const fbOk = fbAgg.subj >= 90 && respRate >= 0.75 && respRate <= 0.98 && fbAgg.m >= 3.0 && fbAgg.m <= 4.8 && relN === 4 && n40.n >= 90;
  push("(n) 동료평가 분포·응답률·N40 산출", fbOk,
    `대상 ${fbAgg.subj}명, 응답 ${fbAgg.resp}/${fbAgg.inv}(${(respRate * 100).toFixed(0)}%), 평균 ${fbAgg.m?.toFixed(2)}/5(범위 ${fbAgg.lo?.toFixed(1)}~${fbAgg.hi?.toFixed(1)}), 관계유형 ${relN}/4, N40 ${n40.n}명 평균 ${n40.m}`);

  // ══════════════════ 업무실적 캘린더(SELF_REPORT) 검증 ══════════════════
  const staffN = (db.prepare(`SELECT COUNT(*) n FROM dim_person WHERE person_type='STAFF'`).get() as any).n;
  // (o-1) 반기당 인원별 8~18건 (직원 규모 100 반영)
  const wlBounds = (db.prepare(
    `SELECT COUNT(*) bad FROM (
       SELECT person_id, period_id, COUNT(*) c FROM fact_activity WHERE activity_type='SELF_REPORT' GROUP BY person_id, period_id
     ) WHERE c < 8 OR c > 18`
  ).get() as any).bad;
  const wlTot = (db.prepare(`SELECT COUNT(*) n FROM fact_activity WHERE activity_type='SELF_REPORT'`).get() as any).n;
  const wlSubj = (db.prepare(`SELECT COUNT(DISTINCT person_id) n FROM fact_activity WHERE activity_type='SELF_REPORT'`).get() as any).n;
  // (o-2) 부서특화 업무 정합: deptSpecific=1 항목의 category ∈ 소속 부서유형 (mbo∪innov∪edu) 풀
  const dtPool = new Map<string, Set<string>>();
  for (const dt of DEPT_TYPES) dtPool.set(dt.code, new Set([...dt.mbo, ...dt.innov, ...dt.edu]));
  const wlSample = db.prepare(
    `SELECT o.dept_type dt, fa.attributes attrs FROM fact_activity fa JOIN dim_person p ON p.person_id=fa.person_id JOIN dim_org o ON o.org_id=p.org_id
     WHERE fa.activity_type='SELF_REPORT' ORDER BY fa.activity_id LIMIT 3000`
  ).all() as any[];
  let wlBad = 0, wlSpecific = 0;
  for (const r of wlSample) { const a = JSON.parse(r.attrs); if (a.deptSpecific) { wlSpecific++; if (!dtPool.get(r.dt)?.has(a.category)) wlBad++; } }
  const wlOk = staffN === 100 && wlBounds === 0 && wlSubj === staffN && wlBad === 0 && wlTot > 0;
  push("(o) 업무일지 분포·부서유형-업무 정합", wlOk,
    `직원 ${staffN}명, SELF_REPORT ${wlTot}행(대상 ${wlSubj}명), 반기당 8~18 위반 ${wlBounds}건, 부서특화 표본 ${wlSpecific}건 중 불일치 ${wlBad}건`);

  // (p) 업무책임자·수행자-부서 정합: owner·performers 모두 본인과 같은 부서 소속, 본인 포함
  const orgOf = new Map<number, number>();
  for (const r of db.prepare(`SELECT person_id id, org_id org FROM dim_person WHERE person_type='STAFF'`).all() as any[]) orgOf.set(r.id, r.org);
  const wlRows = db.prepare(
    `SELECT fa.person_id pid, p.org_id porg, o.dept_type dt, fa.attributes attrs
     FROM fact_activity fa JOIN dim_person p ON p.person_id=fa.person_id JOIN dim_org o ON o.org_id=p.org_id
     WHERE fa.activity_type='SELF_REPORT'`
  ).all() as any[];
  let ownerBad = 0, perfBad = 0, kpiChecked = 0, kpiBad = 0, kpiLinked = 0, ownerMgr = 0;
  const kpiSet = new Map<string, Set<string>>(), mboSet = new Map<string, Set<string>>();
  for (const dt of DEPT_TYPES) { kpiSet.set(dt.code, new Set(dt.kpis.map((k) => k.code))); mboSet.set(dt.code, new Set(dt.mbo)); }
  for (const r of wlRows) {
    const a = JSON.parse(r.attrs);
    // ④ 업무책임자: 같은 부서 소속
    if (orgOf.get(a.ownerId) !== r.porg) ownerBad++;
    if (a.ownerRole === "DEPT_HEAD" || a.ownerRole === "TEAM_LEAD") ownerMgr++;
    // ⑤ 업무수행자: 본인 포함 + 전원 같은 부서
    const perf: any[] = a.performers ?? [];
    if (!perf.some((x) => x.self && x.id === r.pid) || perf.some((x) => orgOf.get(x.id) !== r.porg)) perfBad++;
    // ⑥ 연결 KPI 정합
    if (a.kpi) {
      kpiLinked++; kpiChecked++;
      if (a.kpi.kind === "KPI") { if (!kpiSet.get(r.dt)?.has(a.kpi.code)) kpiBad++; }
      else if (a.kpi.kind === "MBO") { if (!mboSet.get(r.dt)?.has(a.kpi.mboGoal) || !kpiSet.get(r.dt)?.has(a.kpi.code)) kpiBad++; }
      else kpiBad++;
    }
  }
  push("(p) 업무책임자·수행자 부서 정합", ownerBad === 0 && perfBad === 0,
    `표본 ${wlRows.length}행 · 책임자 타부서 ${ownerBad}건(관리자배정 ${ownerMgr}) · 수행자(본인포함·동부서) 위반 ${perfBad}건`);
  push("(q) 연결 KPI·MBO 정합", kpiBad === 0 && kpiLinked > 0,
    `연결 ${kpiLinked}건(${((kpiLinked / wlTot) * 100).toFixed(0)}%) · 부서유형 풀 불일치 ${kpiBad}건`);

  // ══════════════════ 성과카드 산출근거 정합 (페이지 리뷰 A1·A2) ══════════════════
  // (r) A1: 예체능 R11 드릴다운 인원환산(param art_share)합 = converted_score, G_ART 전수
  const artShareP = new Map<string, number>();
  for (const x of db.prepare(`SELECT coef_key k, coef_value v FROM param_coefficient WHERE coef_group='art_share' AND param_version_id=2`).all() as any[]) artShareP.set(x.k, x.v);
  const r11People = db.prepare(`SELECT DISTINCT person_id id FROM fact_indicator_score WHERE indicator_id='R11' AND period_id=? AND grain='PERSON'`).all(EVAL_YEAR) as any[];
  let r11Bad = 0;
  for (const f of r11People) {
    const conv = (db.prepare(`SELECT converted_score c FROM fact_indicator_score WHERE person_id=? AND period_id=? AND indicator_id='R11' AND grain='PERSON'`).get(f.id, EVAL_YEAR) as any).c;
    let sum = 0;
    for (const x of db.prepare(`SELECT attributes a FROM fact_activity WHERE person_id=? AND period_id=? AND indicator_id='R11'`).all(f.id, EVAL_YEAR) as any[]) {
      const at = JSON.parse(x.a); const share = (artShareP.get(String(Math.min(Math.max(at.participants, 1), 6))) ?? 100) / 100; sum += at.base * share;
    }
    if (Math.abs(sum - conv) > 0.5) r11Bad++;
  }
  push("(r) A1 R11 드릴다운 합=converted_score(예체능 전수)", r11Bad === 0, `대상 ${r11People.length}명, 불일치 ${r11Bad}건`);

  // (s) A2: 가점 5종 세부(FWCI·국제·OA·AI·창업) 합 = bonus_score, 교원 전수
  const bcap: Record<string, number> = {};
  for (const x of db.prepare(`SELECT coef_key k, coef_value v FROM param_coefficient WHERE coef_group='bonus_cap' AND param_version_id=2`).all() as any[]) bcap[x.k] = x.v;
  const clampv = (x: number, hi: number) => Math.max(0, Math.min(hi, x));
  const rawvB = (id: number, ind: string) => (db.prepare(`SELECT raw_value v FROM fact_indicator_score WHERE person_id=? AND period_id=? AND indicator_id=? AND grain='PERSON'`).get(id, EVAL_YEAR, ind) as any)?.v ?? 0;
  const bonusPeople = db.prepare(`SELECT person_id id, bonus_score b FROM fact_evaluation WHERE cycle_id=?`).all(EVAL_YEAR) as any[];
  let bonusBad = 0;
  for (const f of bonusPeople) {
    const fwci = rawvB(f.id, "R05"), intl = rawvB(f.id, "R07"), oa = rawvB(f.id, "R08"), e06 = rawvB(f.id, "E06");
    const i04a = db.prepare(`SELECT attributes a FROM fact_activity WHERE person_id=? AND period_id=? AND indicator_id='I04' LIMIT 1`).get(f.id, EVAL_YEAR) as any;
    const startup = i04a ? (JSON.parse(i04a.a).startup_guide ?? 0) : 0;
    const parts = clampv((fwci - 1) * 1.5, bcap.R05) + clampv(intl * 3, bcap.R07) + clampv(oa * 2, bcap.R08) + clampv(e06 * 0.25, bcap.E06) + clampv(startup * 0.5, bcap.I04);
    const total = Math.min(parts, bcap.total);
    if (Math.abs(total - f.b) > 0.05) bonusBad++;
  }
  push("(s) A2 가점 세부 합=bonus_score(교원 전수)", bonusBad === 0, `대상 ${bonusPeople.length}명, 불일치 ${bonusBad}건`);

  // ══════════════════ Stage 0 배치 A~C 비회귀 검사 (t·u·v·w) ══════════════════
  const SRC = collectSources();

  // ── (t) 단일 쓰기 규율: 임시 트랜잭션 금지 — '.transaction(' 은 src/lib/tx.ts 에만 존재해야 함 ──
  const TX_ALLOW = path.join("src", "lib", "tx.ts");
  const txViol: string[] = [];
  for (const fp of SRC) {
    const rel = path.relative(process.cwd(), fp);
    if (rel === TX_ALLOW) continue; // 유일 허용 위치(withWrite)
    stripComments(fs.readFileSync(fp, "utf8")).split("\n").forEach((ln, i) => {
      if (/\.transaction\s*\(|\bdb\.transaction\b/.test(ln)) txViol.push(`${rel}:${i + 1}`);
    });
  }
  push("(t) 단일 쓰기 규율(임시 트랜잭션 0)", txViol.length === 0,
    txViol.length === 0
      ? `tx.ts 외 '.transaction(' 발생 0 (스캔 ${SRC.length}파일, 주석 제외) · 완화: withWrite 콜백 내 '.run('은 정상 쓰기이므로 '.run'은 미검사(구조상 run 0 불가)`
      : `위반 ${txViol.length}건: ${txViol.join(", ")}`);

  // ── (u) 계산엔진 단일화: 계산계수 인라인 재구현 금지 ──
  // 화이트리스트 = 마커 /* param-display-only */ 가 붙은 표시 전용 라인(자기문서화). 계산엔진(core/scoring)은 스캔 밖.
  // 재구현 신호: (1) param_coefficient/coefMap 을 산술(*,/)로 조합, (2) W0-3이 드릴다운에서 제거한 '.base *' 인라인 점수식.
  const reimpl: string[] = []; const marked: string[] = []; const lookup: string[] = [];
  for (const fp of SRC) {
    const rel = path.relative(process.cwd(), fp);
    const raw = fs.readFileSync(fp, "utf8");
    const mk = new Set<number>();
    raw.split("\n").forEach((ln, i) => { if (ln.includes("param-display-only")) mk.add(i + 1); });
    stripComments(raw).split("\n").forEach((ln, i) => {
      const no = i + 1;
      const coef = /param_coefficient|coefMap\s*\(/.test(ln);
      const baseFormula = /\.base\s*\*/.test(ln);
      if (!coef && !baseFormula) return;
      if (mk.has(no)) { marked.push(`${rel}:${no}`); return; } // 표시 전용(허용)
      const arith = /coef_value\s*[*/]|[*/]\s*coef_value|coefMap\s*\([^)]*\)\s*[*/]/.test(ln);
      if (baseFormula || arith) reimpl.push(`${rel}:${no}`);
      else lookup.push(`${rel}:${no}`); // 산술 없는 계수 조회(엔진/벤치마크 위임) → 허용
    });
  }
  push("(u) 계산엔진 단일화(중복 수식 0)", reimpl.length === 0,
    reimpl.length === 0
      ? `무마커 인라인 계산계수 재구현 0 · 표시전용(마커) ${marked.length}건 · 산술없는 계수조회 ${lookup.length}건 (드릴다운·가점은 core/scoring 엔진 사용)`
      : `재구현 ${reimpl.length}건: ${reimpl.join(", ")}`);

  // ── (v) F4 등급 비공개 비회귀 (행위검사) ──
  // 미공개 상태(status ∉ {NOTIFIED,APPEAL,FINALIZED})인 유등급 평가를 골라, 소유자 SELF 세션으로 쿼리 → 등급 전부 null,
  // HR_TEAM 세션은 같은 건에서 등급 non-null(작업값 열람) 임을 단언.
  const findUnd = (ptype: string) => db.prepare(
    `SELECT e.person_id pid, e.eval_id eid, e.cycle_id yr, e.status st
     FROM fact_evaluation e JOIN dim_person p ON p.person_id=e.person_id
     WHERE p.person_type=? AND e.status NOT IN ('NOTIFIED','APPEAL','FINALIZED') AND e.grade_rel IS NOT NULL
     ORDER BY e.eval_id LIMIT 1`).get(ptype) as any;
  const undF = findUnd("FACULTY"); const undS = findUnd("STAFF");
  const hrS: Session = { role: "HR_TEAM", viewer: null };
  const nul = (v: any) => v === null || v === undefined;
  const leaks: string[] = []; let vChecked = 0;
  if (undF) {
    const self: Session = { role: "FACULTY", viewer: undF.pid };
    const fe = facultyEval(undF.pid, undF.yr, self);
    if (!(nul(fe?.abs) && nul(fe?.rel) && nul(fe?.final))) leaks.push("facultyEval(SELF)");
    const eb = evalById(undF.eid, self);
    if (!(nul(eb?.grade) && nul(eb?.final))) leaks.push("evalById(SELF)");
    const wq = workflowQueue(self, undF.yr).find((r: any) => r.id === undF.eid);
    if (wq && !nul(wq.grade)) leaks.push("workflowQueue(SELF)");
    if (nul(facultyEval(undF.pid, undF.yr, hrS)?.rel)) leaks.push("facultyEval(HR)대조");
    if (nul(evalById(undF.eid, hrS)?.grade)) leaks.push("evalById(HR)대조");
    vChecked++;
  }
  if (undS) {
    const self: Session = { role: "STAFF", viewer: undS.pid };
    const se = staffEval(undS.pid, undS.yr, self);
    if (!(nul(se?.abs) && nul(se?.rel) && nul(se?.final))) leaks.push("staffEval(SELF)");
    const wq = staffWorkflowQueue(self, undS.yr).find((r: any) => r.id === undS.eid);
    if (wq && !nul(wq.grade)) leaks.push("staffWorkflowQueue(SELF)");
    if (nul(staffEval(undS.pid, undS.yr, hrS)?.rel)) leaks.push("staffEval(HR)대조");
    vChecked++;
  }
  const vPass = leaks.length === 0 && vChecked === 2;
  push("(v) F4 등급 비공개 비회귀(행위검사)", vPass,
    vPass
      ? `행위검사(직접 import) 통과 — 교원 eval#${undF.eid}(${undF.st})·직원 eval#${undS.eid}(${undS.st}): SELF 세션 등급 전부 null, HR 세션 non-null 대조 OK (facultyEval·staffEval·evalById·workflowQueue·staffWorkflowQueue)`
      : (vChecked < 2 ? `행위검사 표본 부족(교원 ${undF ? "O" : "X"}/직원 ${undS ? "O" : "X"})` : `등급 누출/대조실패 ${leaks.length}건: ${leaks.join(", ")}`));

  // ── (w) HAVING 최소인원 정합: queries.ts 의 인원 COUNT/n HAVING 이 전부 >= MASK_MIN(=5) ──
  const wViol: string[] = []; const wOk: string[] = [];
  stripComments(fs.readFileSync(path.join(process.cwd(), "src/lib/queries.ts"), "utf8")).split("\n").forEach((ln, i) => {
    const mm = ln.match(/HAVING\s+(.+)$/i);
    if (!mm) return;
    const cmp = mm[1].match(/\b(n|COUNT\(\*\))\s*(>=|>)\s*(\$\{?MASK_MIN\}?|\d+)/i);
    if (!cmp) return; // 인원 임계가 아닌 HAVING (대상 아님)
    const thr = cmp[3];
    const okThr = /MASK_MIN/.test(thr) || (cmp[2] === ">=" && thr === String(MASK_MIN));
    (okThr ? wOk : wViol).push(`L${i + 1}: ${cmp[1]}${cmp[2]}${thr}`);
  });
  push("(w) HAVING 최소인원 정합(>= MASK_MIN=5)", wViol.length === 0 && MASK_MIN === 5,
    wViol.length === 0
      ? `queries.ts 인원 HAVING 전부 >= MASK_MIN(=${MASK_MIN}) · 검출 ${wOk.length}건 [${wOk.join(" / ") || "-"}]`
      : `위반 ${wViol.length}건(5/MASK_MIN 아님): ${wViol.join(" / ")}`);

  // ══════════════════ Stage 1 시간축 비회귀 검사 (x·y·z) ══════════════════

  // ── (x) as-of 규율: new Date( 는 src/lib/asof.ts(마커 /* asof-exempt */) 외 0건 ──
  const AS_ROOTS = ["src/lib", "app", "src/components"];
  const ASOF_REL = path.join("src", "lib", "asof.ts");
  const ndViol: string[] = [];
  let asofMarker = false;
  const walkX = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) { walkX(fp); continue; }
      if (!/\.tsx?$/.test(e.name)) continue;
      const rel = path.relative(process.cwd(), fp);
      const raw = fs.readFileSync(fp, "utf8");
      // 주석 제거 후 실사용 new Date( 만 카운트(주석 처리된 예시는 제외).
      stripComments(raw).split("\n").forEach((ln, i) => {
        if (!/new Date\s*\(/.test(ln)) return;
        if (rel === ASOF_REL) return; // 유일 허용 파일
        ndViol.push(`${rel}:${i + 1}`);
      });
      if (rel === ASOF_REL && /\/\*\s*asof-exempt\s*\*\//.test(raw)) asofMarker = true;
    }
  };
  for (const r of AS_ROOTS) walkX(path.join(process.cwd(), r));
  push("(x) as-of 규율(new Date는 asof.ts 단일지점)", ndViol.length === 0 && asofMarker,
    ndViol.length === 0 && asofMarker
      ? `new Date( 사용 asof.ts(마커 /* asof-exempt */) 외 0건 (스캔 ${AS_ROOTS.join("·")})`
      : (!asofMarker ? "asof.ts asof-exempt 마커 부재" : `위반 ${ndViol.length}건: ${ndViol.join(", ")}`));

  // ── (y) term_id 정합 왕복검사: stored === termIdFromDate(occurred_on, period_id), 전행 ──
  const actRows = db.prepare(`SELECT activity_id aid, occurred_on oc, period_id pid, term_id tid FROM fact_activity`).all() as { aid: number; oc: string | null; pid: number; tid: number | null }[];
  let yMismatch = 0, ySpill = 0; const yEx: string[] = [];
  for (const r of actRows) {
    const expect = termIdFromDate(r.oc, r.pid);
    if (r.tid !== expect) { yMismatch++; if (yEx.length < 3) yEx.push(`#${r.aid}: stored=${r.tid} expect=${expect}`); }
    // 교원 스필오버(정보성): term 연도 = period 연도 - 1 (period<10000, 1·2월 게재분).
    if (r.pid < 10000 && r.tid != null && Math.floor(r.tid / 10) === r.pid - 1) ySpill++;
  }
  const yFk = (db.prepare(`SELECT COUNT(*) n FROM fact_activity fa WHERE fa.term_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dim_period p WHERE p.period_id=fa.term_id)`).get() as { n: number }).n;
  const yGrain = (db.prepare(`SELECT COUNT(*) n FROM fact_activity fa JOIN dim_period p ON p.period_id=fa.term_id WHERE p.half IS NULL`).get() as { n: number }).n;
  push("(y) term_id 왕복검사(정본규칙·FK·그레인)", yMismatch === 0 && yFk === 0 && yGrain === 0,
    `전행 ${actRows.length} · 왕복 불일치 ${yMismatch}건${yEx.length ? " (" + yEx.join(" / ") + ")" : ""}, FK부재 ${yFk}, 그레인위반(연도행 참조) ${yGrain} · [정보] 교원 스필오버 ${ySpill}건`);

  // ── (z) 운영 시간축: as-of OPEN 사이클 ≥1 · param_version 유효 · 2026 운영행 존재 ──
  const ops = operationalStatus();
  const openCycles = ops.filter((o) => o.kind === "CYCLE" && o.status === "OPEN");
  const pvBad = (db.prepare(`SELECT COUNT(*) n FROM dim_cycle c WHERE NOT EXISTS (SELECT 1 FROM param_version pv WHERE pv.param_version_id=c.param_version_id)`).get() as { n: number }).n;
  const cyc2026 = (db.prepare(`SELECT COUNT(*) n FROM dim_cycle WHERE cycle_id=2026 AND target_type='FACULTY'`).get() as { n: number }).n;
  const twN = (db.prepare(`SELECT COUNT(*) n FROM term_window WHERE term_id IN (20252,20261) AND target_type='FACULTY'`).get() as { n: number }).n;
  const zOk = openCycles.length >= 1 && pvBad === 0 && cyc2026 === 1 && twN === 2;
  push("(z) 운영 시간축(as-of OPEN·param_version·2026운영행)", zOk,
    `OPEN 사이클 ${openCycles.length}건${openCycles.length ? " (예: " + openCycles.slice(0, 2).map((o) => o.label).join(", ") + ")" : ""}, param_version 부재참조 ${pvBad}, 2026 FACULTY cycle ${cyc2026}/1, term_window(20252/20261) ${twN}/2`);

  // ══════════════════ Stage 1 인증 비회귀 검사 (aa·ab·ac) ══════════════════

  // ── (aa) 감사 user_id 배선(정적): tx.ts insertAudit 의 audit_log INSERT user_id 바인딩이 ──
  //        actor.userId/resolveActorUserId 유래여야 함(리터럴 null 직접 바인딩 금지). (t)(u)(x) 정적스캔 방식 재사용.
  const txSrc = stripComments(fs.readFileSync(path.join(process.cwd(), "src/lib/tx.ts"), "utf8"));
  const aaHasInsert = /INSERT\s+INTO\s+audit_log\s*\(\s*user_id\b/i.test(txSrc); // user_id 가 첫 컬럼
  const aaUidDerive = /\buid\s*=\s*actor\.userId\s*\?\?\s*resolveActorUserId\s*\(/.test(txSrc); // uid 유도식
  const aaRunMatch = txSrc.match(/\)\s*\.run\s*\(\s*([A-Za-z_$][\w$]*|null)\b/); // .run 첫 인자
  const aaFirstBind = aaRunMatch ? aaRunMatch[1] : null;
  const aaBindOk = aaFirstBind === "uid"; // 유도변수 바인딩(리터럴 null 아님)
  const aaPass = aaHasInsert && aaUidDerive && aaBindOk;
  push("(aa) 감사 user_id 배선(actor.userId/resolveActorUserId)", aaPass,
    aaPass
      ? `tx.ts insertAudit: audit_log INSERT user_id 첫 컬럼·첫 바인딩='${aaFirstBind}'(=actor.userId ?? resolveActorUserId), 리터럴 null 직접바인딩 없음`
      : `배선 위반: audit_log INSERT(user_id 선두) ${aaHasInsert ? "O" : "X"}, uid 유도식 ${aaUidDerive ? "O" : "X"}, .run 첫 바인딩='${aaFirstBind ?? "미검출"}'(기대 'uid')`);

  // ── (ab) 시스템계정 존재(DB): app_user login_id IN ('hr_team','president') 2행 + 각 user_role 보유 ──
  const sysAcct = db.prepare(
    `SELECT login_id, user_id FROM app_user WHERE login_id IN ('hr_team','president')`
  ).all() as { login_id: string; user_id: number }[];
  const sysLogins = new Set(sysAcct.map((x) => x.login_id));
  const abBoth = sysLogins.has("hr_team") && sysLogins.has("president");
  const abRoleMissing: string[] = [];
  for (const a of sysAcct) {
    const rc = (db.prepare(`SELECT COUNT(*) n FROM user_role WHERE user_id=?`).get(a.user_id) as { n: number }).n;
    if (rc < 1) abRoleMissing.push(a.login_id);
  }
  const abPass = abBoth && abRoleMissing.length === 0;
  push("(ab) 시스템계정 존재(hr_team·president + user_role)", abPass,
    `계정 [${[...sysLogins].join(",") || "-"}]${sysAcct.map((a) => ` ${a.login_id}=uid${a.user_id}`).join("")}` +
    `${abRoleMissing.length ? ` · user_role 미보유: ${abRoleMissing.join(",")}` : " · 각 user_role 보유"}`);

  // ── (ac) 세션 스키마·무결성(DB): app_session 존재(003 적용) + 고아 0 + 만료/폐기 형식. 빈 테이블 PASS. ──
  const acHasTbl = (db.prepare(
    `SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='app_session'`
  ).get() as { n: number }).n === 1;
  let acPass = acHasTbl;
  let acDetail: string;
  if (!acHasTbl) {
    acDetail = "app_session 테이블 부재 — 003 미적용";
  } else {
    const sessN = (db.prepare(`SELECT COUNT(*) n FROM app_session`).get() as { n: number }).n;
    // 고아: user_id→app_user, impersonated_person_id→dim_person, active_role→role.role_code
    const orphanUser = (db.prepare(
      `SELECT COUNT(*) n FROM app_session s WHERE NOT EXISTS (SELECT 1 FROM app_user u WHERE u.user_id=s.user_id)`
    ).get() as { n: number }).n;
    const orphanPerson = (db.prepare(
      `SELECT COUNT(*) n FROM app_session s WHERE s.impersonated_person_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM dim_person p WHERE p.person_id=s.impersonated_person_id)`
    ).get() as { n: number }).n;
    const orphanRole = (db.prepare(
      `SELECT COUNT(*) n FROM app_session s WHERE s.active_role IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM role r WHERE r.role_code=s.active_role)`
    ).get() as { n: number }).n;
    // 만료/폐기 형식: expires_at NOT NULL·파싱가능, revoked_at 은 NULL 또는 파싱가능(SQLite datetime 형식)
    const badExpires = (db.prepare(
      `SELECT COUNT(*) n FROM app_session WHERE expires_at IS NULL OR datetime(expires_at) IS NULL`
    ).get() as { n: number }).n;
    const badRevoked = (db.prepare(
      `SELECT COUNT(*) n FROM app_session WHERE revoked_at IS NOT NULL AND datetime(revoked_at) IS NULL`
    ).get() as { n: number }).n;
    acPass = orphanUser === 0 && orphanPerson === 0 && orphanRole === 0 && badExpires === 0 && badRevoked === 0;
    acDetail = `app_session 존재 · 행 ${sessN}${sessN === 0 ? "(빈 테이블=런타임 생성, PASS)" : ""} · ` +
      `고아(user ${orphanUser}/person ${orphanPerson}/role ${orphanRole}) · 형식위반(expires ${badExpires}/revoked ${badRevoked})`;
  }
  push("(ac) 세션 스키마·무결성(app_session·고아0·형식)", acPass, acDetail);

  // ══════════════════ Stage 2 워크플로(A) 비회귀 검사 (ad·ae·af·ag) ══════════════════
  const wfKeys = (db.prepare(`SELECT DISTINCT wf_key FROM wf_transition`).all() as { wf_key: string }[]).map((r) => r.wf_key);

  // ── (ad) guard 레지스트리·actor·도달성 ──
  //   (1) 모든 wf_transition.guard_key(콤마결합 split) ∈ workflow.GUARDS 키 — assertGuardsRegistered(미등록 시 throw).
  //   (2) 모든 actor_role_code ∈ role.  (3) wf_key당 시작상태(입력엣지 0)에서 도달불능 상태 0.
  let adGuardReg = true; let adGuardErr = "";
  try { assertGuardsRegistered(db); } catch (e) { adGuardReg = false; adGuardErr = (e as Error).message; }
  const adGuardKeys = new Set<string>();
  for (const r of db.prepare(`SELECT DISTINCT guard_key FROM wf_transition WHERE guard_key IS NOT NULL AND guard_key<>''`).all() as { guard_key: string }[])
    for (const k of r.guard_key.split(",").map((s) => s.trim()).filter(Boolean)) adGuardKeys.add(k);
  const adBadActor = (db.prepare(`SELECT COUNT(*) n FROM wf_transition WHERE actor_role_code NOT IN (SELECT role_code FROM role)`).get() as { n: number }).n;
  const adUnreach: string[] = [];
  for (const wk of wfKeys) {
    const edges = db.prepare(`SELECT from_status f, to_status t FROM wf_transition WHERE wf_key=?`).all(wk) as { f: string; t: string }[];
    const nodes = new Set<string>(); const targets = new Set<string>(); const adj = new Map<string, string[]>();
    for (const e of edges) { nodes.add(e.f); nodes.add(e.t); targets.add(e.t); (adj.get(e.f) ?? adj.set(e.f, []).get(e.f)!).push(e.t); }
    const starts = [...nodes].filter((n) => !targets.has(n));
    if (starts.length !== 1) { adUnreach.push(`${wk}:시작상태 ${starts.length}개`); continue; }
    const seen = new Set<string>(); const stack = [starts[0]];
    while (stack.length) { const c = stack.pop()!; if (seen.has(c)) continue; seen.add(c); for (const nx of adj.get(c) ?? []) stack.push(nx); }
    for (const n of nodes) if (!seen.has(n)) adUnreach.push(`${wk}:${n} 도달불능`);
  }
  const adPass = adGuardReg && adBadActor === 0 && adUnreach.length === 0;
  push("(ad) guard 레지스트리·actor·도달성", adPass,
    adPass
      ? `guard_key ${adGuardKeys.size}종 전부 GUARDS 등록 [${[...adGuardKeys].join(", ")}] · actor_role_code 전부 role 소속 · ${wfKeys.length}개 wf_key 시작상태서 도달불능 0`
      : `guard 미등록 ${adGuardReg ? "0" : "有("+adGuardErr+")"}, actor 미소속 ${adBadActor}, 도달성 위반 ${adUnreach.length}${adUnreach.length ? " ["+adUnreach.join(", ")+"]" : ""}`);

  // ── (ae) 전이로그 코드화: wf_step_log.actor_role_code(NULL 제외)·VIEW eval_step_log.actor_role 전부 role 코드(한글 0) ──
  const aeBadLog = (db.prepare(`SELECT COUNT(*) n FROM wf_step_log WHERE actor_role_code IS NOT NULL AND actor_role_code NOT IN (SELECT role_code FROM role)`).get() as { n: number }).n;
  const aeBadView = (db.prepare(`SELECT COUNT(*) n FROM eval_step_log WHERE actor_role IS NOT NULL AND actor_role NOT IN (SELECT role_code FROM role)`).get() as { n: number }).n;
  const aeLogN = (db.prepare(`SELECT COUNT(*) n FROM wf_step_log`).get() as { n: number }).n;
  push("(ae) 전이로그 코드화(actor 한글 0)", aeBadLog === 0 && aeBadView === 0,
    `wf_step_log ${aeLogN}행 · 비코드 actor ${aeBadLog}건 · VIEW eval_step_log.actor_role 비코드 ${aeBadView}건`);

  // ── (af) 전이 무결성: wf_step_log 상태공간 정합 + 반려근거 ──
  //   ⚠︎ seed 의 wf_step_log 는 축약 milestone 로더(evaluation.ts/staff.ts, applyTransition 우회)라
  //     엄격 per-edge(from,to,action) 부합은 설계상 비대상(정보성으로만 계측). 실효 불변식 = 로그가
  //     참조하는 from/to 상태가 전부 해당 wf_key 의 wf_transition 상태공간에 속함(정의밖 상태 0).
  const afBadStatus: string[] = [];
  for (const wk of wfKeys) {
    const valid = new Set<string>();
    for (const e of db.prepare(`SELECT from_status f, to_status t FROM wf_transition WHERE wf_key=?`).all(wk) as { f: string; t: string }[]) { valid.add(e.f); valid.add(e.t); }
    for (const r of db.prepare(`SELECT DISTINCT from_status f, to_status t FROM wf_step_log WHERE wf_key=?`).all(wk) as { f: string | null; t: string | null }[]) {
      if (r.f != null && !valid.has(r.f)) afBadStatus.push(`${wk}:from=${r.f}`);
      if (r.t != null && !valid.has(r.t)) afBadStatus.push(`${wk}:to=${r.t}`);
    }
  }
  const afRejectTotal = (db.prepare(`SELECT COUNT(*) n FROM fact_activity WHERE claim_status='REJECTED'`).get() as { n: number }).n;
  const afRejectMissing = (db.prepare(`SELECT COUNT(*) n FROM fact_activity WHERE claim_status='REJECTED' AND reject_reason_code IS NULL`).get() as { n: number }).n;
  const afEdgeMismatch = (db.prepare(
    `SELECT COUNT(*) n FROM wf_step_log l WHERE l.from_status IS NOT NULL AND NOT EXISTS
       (SELECT 1 FROM wf_transition t WHERE t.wf_key=l.wf_key AND t.from_status=l.from_status AND t.to_status=l.to_status AND t.action=l.action)`
  ).get() as { n: number }).n;
  const afPass = afBadStatus.length === 0 && afRejectMissing === 0;
  push("(af) 전이 무결성(로그 상태공간·반려근거)", afPass,
    afPass
      ? `wf_step_log 상태 전부 wf_transition 상태공간 내(정의밖 상태 0) · REJECTED 활동 ${afRejectTotal}건 중 근거누락 ${afRejectMissing}` +
        ` · [완화·정보] seed=축약 milestone 로더(엔진우회)로 엄격 per-edge 부합은 비대상: 정의밖 edge ${afEdgeMismatch}건(축약전이)`
      : `상태공간 위반 ${afBadStatus.length}${afBadStatus.length ? " ["+afBadStatus.join(", ")+"]" : ""} · REJECTED 근거누락 ${afRejectMissing}`);

  // ── (ag) 확정전 집계(행위검사, gradeDist import): gradeDist(2025) 합 == 공개상태(NOTIFIED/APPEAL/FINALIZED) 평가수 ──
  const agGd = gradeDist(2025);
  const agSum = Object.values(agGd).reduce((a, b) => a + b, 0);
  const agCount = (db.prepare(`SELECT COUNT(*) n FROM fact_evaluation WHERE cycle_id=2025 AND status IN ('NOTIFIED','APPEAL','FINALIZED')`).get() as { n: number }).n;
  push("(ag) 확정전 집계(gradeDist=공개상태 평가수)", agSum === agCount,
    `gradeDist(2025) 합 ${agSum} (S${agGd.S}/A${agGd.A}/B${agGd.B}/C${agGd.C}/D${agGd.D}) == 공개상태 평가수 ${agCount}`);

  // ══════════════════ Stage 2 조직/RBAC/배정(B) 비회귀 검사 (ah~am) ══════════════════
  // ── (ah) 평가자 미배정 0 (assignment import) ★게이트 ──
  const ahUnassigned = countUnassigned(db, 20252);
  push("(ah) 평가자 미배정 0(countUnassigned=0)★게이트", ahUnassigned === 0, `countUnassigned(20252)=${ahUnassigned}`);

  // ── (ai) 배정 무결성 ──
  const aiTot = (db.prepare(`SELECT COUNT(*) n FROM eval_assignment`).get() as { n: number }).n;
  const aiInactive = (db.prepare(`SELECT COUNT(*) n FROM eval_assignment ea WHERE ea.assignee_user_id NOT IN (SELECT user_id FROM app_user WHERE is_active=1)`).get() as { n: number }).n;
  const aiSelf = (db.prepare(`SELECT COUNT(*) n FROM eval_assignment ea WHERE ea.assignee_user_id IN (SELECT user_id FROM app_user WHERE person_id=ea.subject_person_id)`).get() as { n: number }).n;
  const aiRole = (db.prepare(`SELECT COUNT(*) n FROM eval_assignment WHERE assignee_role_code NOT IN (SELECT role_code FROM role)`).get() as { n: number }).n;
  const aiFlow = (db.prepare(`SELECT COUNT(*) n FROM eval_assignment WHERE role_in_flow NOT IN ('FIRST_EVALUATOR','SECOND_EVALUATOR','COMMITTEE')`).get() as { n: number }).n;
  const aiBasis = (db.prepare(`SELECT COUNT(*) n FROM eval_assignment WHERE assign_basis NOT IN ('TEAM_LEAD','DEPT_HEAD','DEPT_TYPE_FALLBACK','ESCALATED','MANUAL')`).get() as { n: number }).n;
  const aiDup = (db.prepare(`SELECT COUNT(*) n FROM (SELECT subject_person_id, role_in_flow, cycle_id FROM eval_assignment WHERE valid_to IS NULL AND cycle_id IS NOT NULL GROUP BY subject_person_id, role_in_flow, cycle_id HAVING COUNT(*)>1)`).get() as { n: number }).n;
  const aiPass = aiInactive === 0 && aiSelf === 0 && aiRole === 0 && aiFlow === 0 && aiBasis === 0 && aiDup === 0;
  push("(ai) 배정 무결성", aiPass,
    `배정 ${aiTot}건 · 비활성assignee ${aiInactive} · 자기배정 ${aiSelf} · role_code밖 ${aiRole} · role_in_flow밖 ${aiFlow} · basis밖 ${aiBasis} · 활성중복 ${aiDup}`);

  // ── (aj) 조직위계 정합 ──
  const ajTeamBad = (db.prepare(`SELECT COUNT(*) n FROM dim_org t WHERE t.org_class='TEAM' AND (t.parent_id IS NULL OR t.parent_id NOT IN (SELECT org_id FROM dim_org WHERE org_class='OFFICE'))`).get() as { n: number }).n;
  const ajOfficeBad = (db.prepare(`SELECT COUNT(*) n FROM dim_org o WHERE o.org_class='OFFICE' AND o.parent_id<>66`).get() as { n: number }).n;
  const ajOrphanAdmin = (db.prepare(`SELECT COUNT(*) n FROM dim_org o WHERE o.org_kind='ADMIN' AND o.parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dim_org p WHERE p.org_id=o.parent_id)`).get() as { n: number }).n;
  const ajOffices = (db.prepare(`SELECT COUNT(*) n FROM dim_org WHERE org_class='OFFICE'`).get() as { n: number }).n;
  const ajOfficeNoHead = (db.prepare(`SELECT COUNT(*) n FROM dim_org o WHERE o.org_class='OFFICE' AND NOT EXISTS (SELECT 1 FROM user_role ur JOIN role r ON r.role_id=ur.role_id WHERE r.role_code='OFFICE_HEAD' AND ur.scope_org_id=o.org_id)`).get() as { n: number }).n;
  const ajHqHead = (db.prepare(`SELECT COUNT(*) n FROM user_role ur JOIN role r ON r.role_id=ur.role_id WHERE r.role_code='HQ_HEAD'`).get() as { n: number }).n;
  const ajPass = ajTeamBad === 0 && ajOfficeBad === 0 && ajOrphanAdmin === 0 && ajOfficeNoHead === 0 && ajHqHead === 1;
  push("(aj) 조직위계 정합(TEAM→OFFICE→HQ66·OFFICE_HEAD·HQ_HEAD)", ajPass,
    `TEAM 부모≠OFFICE ${ajTeamBad} · OFFICE 부모≠66 ${ajOfficeBad} · 고아ADMIN ${ajOrphanAdmin} · OFFICE ${ajOffices}개 中 OFFICE_HEAD 미보유 ${ajOfficeNoHead} · HQ_HEAD ${ajHqHead}/1`);

  // ── (ak) 직위 정합 ──
  //   (1) GENERAL staff position_code == dim_staff_grade 매핑.
  //   (2) is_team_lead ⊆ 리더십근거: is_lead_position 직급 OR mgr_role(DEPT_HEAD/TEAM_LEAD) OR head역할(OFFICE_HEAD/HQ_HEAD).
  //   ※ 완화 사유: is_team_lead(보임)와 is_lead_position(직급 자체의 선임성)은 직교 — 과장(6급)·대리(7급)이
  //     부서장/처장으로 보임되는 현실 모델을 반영(scripts/seed.ts:83·assignment.ts 승격). 엄격 grade-subset 은
  //     의도된 데이터에서 오탐이므로 '근거 없는 team_lead 0' 로 조작화.
  const akMapBad = (db.prepare(`SELECT COUNT(*) n FROM staff_profile sp JOIN dim_staff_grade g ON g.job_grade=sp.job_grade WHERE sp.job_family_top='GENERAL' AND (sp.position_code IS NULL OR sp.position_code<>g.position_code)`).get() as { n: number }).n;
  const akStrict = (db.prepare(`SELECT COUNT(*) n FROM staff_profile sp JOIN dim_staff_grade g ON g.job_grade=sp.job_grade WHERE sp.is_team_lead=1 AND g.is_lead_position=0`).get() as { n: number }).n;
  const akUnjustified = (db.prepare(
    `SELECT COUNT(*) n FROM staff_profile sp JOIN dim_staff_grade g ON g.job_grade=sp.job_grade
      WHERE sp.is_team_lead=1 AND g.is_lead_position=0
        AND COALESCE(sp.mgr_role,'') NOT IN ('DEPT_HEAD','TEAM_LEAD')
        AND NOT EXISTS (SELECT 1 FROM user_role ur JOIN role r ON r.role_id=ur.role_id JOIN app_user u ON u.user_id=ur.user_id
                          WHERE u.person_id=sp.person_id AND r.role_code IN ('OFFICE_HEAD','HQ_HEAD'))`
  ).get() as { n: number }).n;
  const akPass = akMapBad === 0 && akUnjustified === 0;
  push("(ak) 직위 정합(GENERAL 매핑·team_lead 근거)", akPass,
    `GENERAL position_code 불일치 ${akMapBad} · 근거없는 is_team_lead ${akUnjustified}` +
    ` · [완화] is_lead_position=0 인 team_lead ${akStrict}건은 전원 mgr_role/head역할로 정당화(과장·대리급 보임)`);

  // ── (al) 권한 DB=코드: loadRoles(db) 부팅검증(드리프트/누락 시 throw) + 캐논 대조 + role≥10 ──
  let alBoot = true; let alErr = "";
  try { loadRoles(db); } catch (e) { alBoot = false; alErr = (e as Error).message; }
  let alDrift = 0;
  for (const r of db.prepare(`SELECT role_code, permissions FROM role`).all() as { role_code: string; permissions: string | null }[]) {
    const canon = ROLE_PERMISSIONS[r.role_code]; if (!canon) continue;
    let arr: string[] = []; try { arr = JSON.parse(r.permissions || "[]"); } catch { arr = []; }
    const a = new Set(arr);
    if (a.size !== canon.length || canon.some((p) => !a.has(p))) alDrift++;
  }
  const alRoleN = (db.prepare(`SELECT COUNT(*) n FROM role`).get() as { n: number }).n;
  const alHasNew = (db.prepare(`SELECT COUNT(*) n FROM role WHERE role_code IN ('OFFICE_HEAD','HQ_HEAD')`).get() as { n: number }).n === 2;
  const alPass = alBoot && alDrift === 0 && alRoleN >= 10 && alHasNew;
  push("(al) 권한 DB=코드(loadRoles 드리프트 0)", alPass,
    alPass
      ? `loadRoles 부팅검증 통과(scope·perms 캐논 등치) · 드리프트 0 · role ${alRoleN}행(OFFICE_HEAD·HQ_HEAD 포함)`
      : `부팅검증 ${alBoot ? "OK" : "실패("+alErr+")"} · 드리프트 ${alDrift} · role ${alRoleN}행 · 신규역할 ${alHasNew ? "有" : "無"}`);

  // ── (am) 스코프 골든(canViewStaff 행위검사): 처장→소속 처 팀원 true · 팀장→타 처 false · 총장 masked ──
  const amOffHead = db.prepare(
    `SELECT ur.user_id uid, u.person_id pid, ur.scope_org_id office FROM user_role ur JOIN role r ON r.role_id=ur.role_id
       JOIN app_user u ON u.user_id=ur.user_id WHERE r.role_code='OFFICE_HEAD' AND ur.scope_org_id IS NOT NULL ORDER BY ur.user_id LIMIT 1`
  ).get() as { uid: number; pid: number; office: number } | undefined;
  const amInStaff = amOffHead ? db.prepare(
    `SELECT p.person_id pid FROM dim_person p JOIN dim_org o ON o.org_id=p.org_id WHERE p.person_type='STAFF' AND o.parent_id=? ORDER BY p.person_id LIMIT 1`
  ).get(amOffHead.office) as { pid: number } | undefined : undefined;
  const amTeamLead = db.prepare(
    `SELECT ur.user_id uid, u.person_id pid, ur.scope_org_id team, o.parent_id office FROM user_role ur JOIN role r ON r.role_id=ur.role_id
       JOIN app_user u ON u.user_id=ur.user_id JOIN dim_org o ON o.org_id=ur.scope_org_id
      WHERE r.role_code='TEAM_LEAD' AND ur.scope_org_id IS NOT NULL ORDER BY ur.user_id LIMIT 1`
  ).get() as { uid: number; pid: number; team: number; office: number } | undefined;
  const amOutStaff = amTeamLead ? db.prepare(
    `SELECT p.person_id pid FROM dim_person p JOIN dim_org o ON o.org_id=p.org_id
      WHERE p.person_type='STAFF' AND o.parent_id IN (SELECT org_id FROM dim_org WHERE org_class='OFFICE') AND o.parent_id<>? ORDER BY p.person_id LIMIT 1`
  ).get(amTeamLead.office) as { pid: number } | undefined : undefined;
  const amAnyStaff = db.prepare(`SELECT person_id pid FROM dim_person WHERE person_type='STAFF' ORDER BY person_id LIMIT 1`).get() as { pid: number } | undefined;
  const amParts: string[] = []; let amPass = true;
  if (amOffHead && amInStaff) {
    const r = canViewStaff({ role: "OFFICE_HEAD", viewer: amOffHead.pid, userId: amOffHead.uid }, amInStaff.pid);
    if (!r.ok) amPass = false;
    amParts.push(`처장(uid${amOffHead.uid}@처${amOffHead.office})→소속팀원#${amInStaff.pid} ok=${r.ok}(기대 true)`);
  } else { amPass = false; amParts.push("처장/소속팀원 표본부족"); }
  if (amTeamLead && amOutStaff) {
    const r = canViewStaff({ role: "TEAM_LEAD", viewer: amTeamLead.pid, userId: amTeamLead.uid }, amOutStaff.pid);
    if (r.ok) amPass = false;
    amParts.push(`팀장(uid${amTeamLead.uid}@팀${amTeamLead.team})→타처직원#${amOutStaff.pid} ok=${r.ok}(기대 false)`);
  } else { amPass = false; amParts.push("팀장/타처직원 표본부족"); }
  if (amAnyStaff) {
    const r = canViewStaff({ role: "PRESIDENT", viewer: null }, amAnyStaff.pid);
    if (!(r.ok && r.masked)) amPass = false;
    amParts.push(`총장→직원#${amAnyStaff.pid} ok=${r.ok}·masked=${r.masked}(기대 masked)`);
  } else { amPass = false; amParts.push("직원 표본부족"); }
  push("(am) 스코프 골든(canViewStaff 행위검사)", amPass, amParts.join(" · "));

  // ══════════════════ Stage 2 공유 정적검사 (an) ══════════════════
  // ── (an) app/** 역할하드코딩 분기: 주석제거 후 (session|s).role=== 직접분기가 화이트리스트(표시전용 셸) 밖 0 ──
  //   ※ RBAC 접근판정은 can()/canViewStaff() 경유. app/ 의 role=== 는 전부 표시전용(내비/라벨/뷰모드/본인식별·
  //     리뷰어 UI 노출)로, 서버 쓰기(actions.ts)는 canViewStaff/can 로 재검증. 표시전용 셸만 화이트리스트.
  const AN_ALLOW = new Set([
    "app/layout.tsx", "app/departments/page.tsx", "app/units/page.tsx",
    "app/dashboard/page.tsx", "app/workflow/page.tsx", "app/staff/[id]/page.tsx",
  ].map((p) => p.split("/").join(path.sep)));
  const anHits: string[] = []; const anViol: string[] = [];
  const walkAn = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const fp = path.join(dir, e.name);
      if (e.isDirectory()) { walkAn(fp); continue; }
      if (!/\.tsx?$/.test(e.name)) continue;
      const rel = path.relative(process.cwd(), fp);
      stripComments(fs.readFileSync(fp, "utf8")).split("\n").forEach((ln, i) => {
        if (/\b(?:session|s)\.role\s*===/.test(ln)) { anHits.push(`${rel}:${i + 1}`); if (!AN_ALLOW.has(rel)) anViol.push(`${rel}:${i + 1}`); }
      });
    }
  };
  walkAn(path.join(process.cwd(), "app"));
  const anPass = anViol.length === 0;
  push("(an) app/** 역할하드코딩 분기(화이트리스트)", anPass,
    anPass
      ? `app/ 의 (session|s).role=== ${anHits.length}건 전부 표시전용 셸(화이트리스트 ${AN_ALLOW.size}파일) — RBAC 접근판정은 can()/canViewStaff() 경유`
      : `화이트리스트 밖 role=== 직접분기 ${anViol.length}건: ${anViol.join(", ")}`);

  // ══════════════════ Stage 3 수집 MOCK — 하베스트·스테이징(006) 비회귀 검사 (ao~ar) ══════════════════
  const cnt = (sql: string, ...p: any[]) => (db.prepare(sql).get(...p) as { n: number }).n;

  // ── (ao) 원문↔스테이징 무결성·멱등 ──
  //   staging.raw_id ⊆ harvest_raw · COUNT(harvest_raw) ≥ COUNT(staging) · MOCK_KCI 재실행 job(new_n=0, dup_n=fetched_n).
  const aoOrphan = cnt(`SELECT COUNT(*) n FROM staging_activity s WHERE NOT EXISTS (SELECT 1 FROM harvest_raw r WHERE r.raw_id=s.raw_id)`);
  const aoRawN = cnt(`SELECT COUNT(*) n FROM harvest_raw`);
  const aoStgN = cnt(`SELECT COUNT(*) n FROM staging_activity`);
  const aoKci = db.prepare(`SELECT fetched_n, new_n, dup_n FROM harvest_job WHERE source_key='MOCK_KCI' ORDER BY job_id DESC LIMIT 1`).get() as { fetched_n: number; new_n: number; dup_n: number } | undefined;
  const aoIdem = !!aoKci && aoKci.new_n === 0 && aoKci.dup_n === aoKci.fetched_n && aoKci.fetched_n > 0;
  const aoPass = aoOrphan === 0 && aoRawN >= aoStgN && aoIdem;
  push("(ao) 원문↔스테이징 무결성·멱등(MOCK_KCI 재실행 new_n=0)", aoPass,
    `고아 raw_id ${aoOrphan} · harvest_raw ${aoRawN} ≥ staging ${aoStgN} · MOCK_KCI 재실행 job(fetched ${aoKci?.fetched_n ?? "-"}/new ${aoKci?.new_n ?? "-"}/dup ${aoKci?.dup_n ?? "-"}) 멱등 ${aoIdem ? "O" : "X"}`);

  // ── (ap) dedup 오라클: computeDedupKey 전행 재계산 == 저장값 · cluster_id==MIN(staging_id) over same dedup_key · 강키 클러스터 size≥2 ──
  const apRows = db.prepare(`SELECT staging_id sid, dedup_key dk, dedup_key_kind dkk, cluster_id cl, proposed_attributes pa FROM staging_activity`).all() as { sid: number; dk: string | null; dkk: string | null; cl: number | null; pa: string | null }[];
  const apClusterMin = new Map<string, number>();
  for (const r of apRows) if (r.dk != null) { const m = apClusterMin.get(r.dk); if (m == null || r.sid < m) apClusterMin.set(r.dk, r.sid); }
  let apKeyBad = 0, apClBad = 0; const apEx: string[] = [];
  for (const r of apRows) {
    let attrs: any = {}; try { attrs = JSON.parse(r.pa || "{}"); } catch { attrs = {}; }
    const got = computeDedupKey(attrs);
    const gotKey = got?.key ?? null, gotKind = got?.kind ?? null;
    if (gotKey !== r.dk || gotKind !== r.dkk) { apKeyBad++; if (apEx.length < 3) apEx.push(`#${r.sid} 저장=${r.dk}/${r.dkk} 재계산=${gotKey}/${gotKind}`); }
    const expCl = r.dk != null ? apClusterMin.get(r.dk)! : r.sid;
    if (r.cl !== expCl) apClBad++;
  }
  const apStrong = cnt(`SELECT COUNT(*) n FROM (SELECT dedup_key FROM staging_activity WHERE dedup_key_kind IN (${STRONG_KINDS.map(() => "?").join(",")}) GROUP BY dedup_key HAVING COUNT(*)>=2)`, ...STRONG_KINDS);
  const apPass = apRows.length > 0 && apKeyBad === 0 && apClBad === 0 && apStrong >= 1;
  push("(ap) dedup 오라클(재계산=저장·cluster=MIN·강키 클러스터 size≥2)", apPass,
    `전행 ${apRows.length} · 키/종류 불일치 ${apKeyBad}${apEx.length ? " (" + apEx.join(" / ") + ")" : ""} · cluster_id 불일치 ${apClBad} · 강키(size≥2) 클러스터 ${apStrong}개`);

  // ── (aq) 승격 무결성·라우팅: (promoted_activity_id IS NULL)==(match_status<>'PROMOTED') · indicator_id∈dim_indicator · source_key∈harvest_source ──
  const aqPromo = cnt(`SELECT COUNT(*) n FROM staging_activity WHERE (promoted_activity_id IS NULL) <> (match_status<>'PROMOTED')`);
  const aqIndBad = cnt(`SELECT COUNT(*) n FROM staging_activity s WHERE s.indicator_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM dim_indicator di WHERE di.indicator_id=s.indicator_id)`);
  const aqSrcBad = cnt(`SELECT COUNT(*) n FROM staging_activity s WHERE NOT EXISTS (SELECT 1 FROM harvest_source h WHERE h.source_key=s.source_key)`);
  const aqPass = aqPromo === 0 && aqIndBad === 0 && aqSrcBad === 0;
  push("(aq) 승격 무결성·라우팅(promoted↔PROMOTED·indicator·source FK)", aqPass,
    `promoted/상태 불일치 ${aqPromo} · indicator FK위반 ${aqIndBad} · source FK위반 ${aqSrcBad}`);

  // ── (ar) 커버리지·쿼터: enabled MOCK≥1 · 각 소스 staging≥1 · resume_cursor NOT NULL PARTIAL job 존재 · (indicator,source)∈indicator_source_map ──
  const arEnabled = cnt(`SELECT COUNT(*) n FROM harvest_source WHERE is_enabled=1 AND kind='MOCK'`);
  const arSrcMissing = cnt(`SELECT COUNT(*) n FROM harvest_source h WHERE NOT EXISTS (SELECT 1 FROM staging_activity s WHERE s.source_key=h.source_key)`);
  const arPartial = cnt(`SELECT COUNT(*) n FROM harvest_job WHERE status='PARTIAL' AND resume_cursor IS NOT NULL`);
  const arRouteBad = cnt(`SELECT COUNT(*) n FROM (SELECT DISTINCT indicator_id, source_key FROM staging_activity WHERE indicator_id IS NOT NULL) sa WHERE NOT EXISTS (SELECT 1 FROM indicator_source_map m WHERE m.indicator_id=sa.indicator_id AND m.source_key=sa.source_key)`);
  const arPass = arEnabled >= 1 && arSrcMissing === 0 && arPartial >= 1 && arRouteBad === 0;
  push("(ar) 커버리지·쿼터(enabled·소스별 staging·PARTIAL 재개·라우팅)", arPass,
    `enabled MOCK ${arEnabled} · staging 없는 소스 ${arSrcMissing} · resume_cursor PARTIAL job ${arPartial} · 맵밖 (indicator,source) ${arRouteBad}`);

  // ══════════════════ Stage 3 수집 승격(007) 검사 (as~aw) ══════════════════
  // ── (as) 승격 링크 무결성: PROMOTED↔promoted_activity_id · fact_activity.staging_id 역링크 1:1 · claim_status∈{AUTO,CLAIMED,EDITED} ──
  const asNullLink = cnt(`SELECT COUNT(*) n FROM staging_activity WHERE match_status='PROMOTED' AND promoted_activity_id IS NULL`);
  const asBackBad = cnt(`SELECT COUNT(*) n FROM staging_activity s WHERE s.match_status='PROMOTED' AND NOT EXISTS (SELECT 1 FROM fact_activity fa WHERE fa.activity_id=s.promoted_activity_id AND fa.staging_id=s.staging_id)`);
  const asClaimBad = cnt(`SELECT COUNT(*) n FROM fact_activity WHERE staging_id IS NOT NULL AND claim_status NOT IN ('AUTO','CLAIMED','EDITED')`);
  const asDupStaging = cnt(`SELECT COUNT(*) n FROM (SELECT staging_id FROM fact_activity WHERE staging_id IS NOT NULL GROUP BY staging_id HAVING COUNT(*)>1)`);
  const asDupPromoted = cnt(`SELECT COUNT(*) n FROM (SELECT promoted_activity_id FROM staging_activity WHERE promoted_activity_id IS NOT NULL GROUP BY promoted_activity_id HAVING COUNT(*)>1)`);
  const asPromN = cnt(`SELECT COUNT(*) n FROM staging_activity WHERE match_status='PROMOTED'`);
  const asPass = asNullLink === 0 && asBackBad === 0 && asClaimBad === 0 && asDupStaging === 0 && asDupPromoted === 0;
  push("(as) 승격 링크 무결성(PROMOTED↔activity 1:1·claim_status)", asPass,
    `PROMOTED ${asPromN} · 링크NULL ${asNullLink} · 역링크불일치 ${asBackBad} · claim_status위반 ${asClaimBad} · staging_id중복 ${asDupStaging} · activity중복 ${asDupPromoted}`);

  // ── (at) phantom credit 0: 비-PROMOTED staging 은 promoted_activity_id NULL · fact_activity.staging_id 가 가리키는 staging 은 전부 PROMOTED ──
  const atNonPromo = cnt(`SELECT COUNT(*) n FROM staging_activity WHERE match_status<>'PROMOTED' AND promoted_activity_id IS NOT NULL`);
  const atOrphan = cnt(`SELECT COUNT(*) n FROM fact_activity fa WHERE fa.staging_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM staging_activity s WHERE s.staging_id=fa.staging_id AND s.match_status='PROMOTED')`);
  const atPass = atNonPromo === 0 && atOrphan === 0;
  push("(at) phantom credit 0(비PROMOTED 링크·역참조 정합)", atPass,
    `비PROMOTED 승격링크 ${atNonPromo} · staging_id 역참조 비PROMOTED ${atOrphan}`);

  // ── (au) 승격 환산 정합(R6·행위검사): 승격이 만든 (person,indicator,period)마다 converted_score == drilldown.total(=Σ*Explained) ±0.5 ──
  const promoGroups = db.prepare(`SELECT DISTINCT person_id pid, indicator_id ind, period_id pd FROM fact_activity WHERE staging_id IS NOT NULL`).all() as { pid: number; ind: string; pd: number }[];
  let auBad = 0; const auEx: string[] = [];
  for (const g of promoGroups) {
    const scoreRow = db.prepare(`SELECT converted_score c FROM fact_indicator_score WHERE person_id=? AND indicator_id=? AND period_id=? AND grain='PERSON'`).get(g.pid, g.ind, g.pd) as { c: number } | undefined;
    const conv = scoreRow?.c ?? null;
    const dd = drilldown(g.pid, g.ind, g.pd).total;
    if (conv == null || Math.abs(conv - dd) > 0.5) { auBad++; if (auEx.length < 3) auEx.push(`p${g.pid}/${g.ind}/${g.pd}: score=${conv} dd=${dd}`); }
  }
  const auPass = promoGroups.length > 0 && auBad === 0;
  push("(au) 승격 환산 정합(converted==drilldown, R6 재집계)", auPass,
    `승격 그룹 ${promoGroups.length}개 · 불일치 ${auBad}${auEx.length ? " (" + auEx.join(" / ") + ")" : ""}`);

  // ── (av) 중복승격 0: (person_id,dedup_key) 유니크 · cluster 당 distinct promoted_activity_id ≤1 ──
  const avDup = cnt(`SELECT COUNT(*) n FROM (SELECT person_id, dedup_key FROM fact_activity WHERE dedup_key IS NOT NULL GROUP BY person_id, dedup_key HAVING COUNT(*)>1)`);
  const avCluster = cnt(`SELECT COUNT(*) n FROM (SELECT cluster_id FROM staging_activity WHERE match_status='PROMOTED' AND cluster_id IS NOT NULL GROUP BY cluster_id HAVING COUNT(DISTINCT promoted_activity_id)>1)`);
  const avPass = avDup === 0 && avCluster === 0;
  push("(av) 중복승격 0(person×dedup_key 유니크·cluster당 ≤1)", avPass,
    `(person,dedup_key) 중복 ${avDup} · cluster당 승격 activity>1 ${avCluster}`);

  // ── (aw) 매칭 프라이버시(행위검사): AMBIGUOUS 는 그 이름 실제 person 의 SELF claimInbox 에 미노출 · HR ambiguousQueue 엔 노출 ──
  const amb = db.prepare(`SELECT staging_id sid, candidate_name nm FROM staging_activity WHERE match_status='AMBIGUOUS' AND candidate_name IS NOT NULL ORDER BY staging_id LIMIT 1`).get() as { sid: number; nm: string } | undefined;
  let awPass = false, awDetail = "AMBIGUOUS 표본 없음(매칭 데모 확인 필요)";
  if (amb) {
    const person = db.prepare(`SELECT person_id pid, person_type pt FROM dim_person WHERE name=? ORDER BY person_id LIMIT 1`).get(amb.nm) as { pid: number; pt: string } | undefined;
    const queue = ambiguousQueue({ role: "HR_TEAM", viewer: null });
    const inQueue = queue.some((r) => r.stagingId === amb.sid);
    let notInInbox = true;
    if (person) {
      const selfS: Session = { role: person.pt === "FACULTY" ? "FACULTY" : "STAFF", viewer: person.pid };
      notInInbox = !claimInbox(selfS, person.pid).some((r) => r.stagingId === amb.sid);
    }
    awPass = inQueue && notInInbox;
    awDetail = `AMBIGUOUS #${amb.sid}(${amb.nm}) — 개인 claimInbox 미노출 ${notInInbox ? "O" : "X"} · HR ambiguousQueue 노출 ${inQueue ? "O" : "X"}`;
  }
  push("(aw) 매칭 프라이버시(AMBIGUOUS 인박스 미노출·HR 큐 노출)", awPass, awDetail);

  // ══════════════════ Stage 4 거버넌스·소급·증빙·감사·정정 검사 (ax~bb) ══════════════════
  //   ax/ay 는 readonly 정합. az/ba/bb 는 별도 writable 커넥션(new Database(DB_PATH))에서 BEGIN…ROLLBACK
  //   프로브로 트리거·엔진을 실제 구동한 뒤 무변경으로 되돌린다(메인 readonly 커넥션과 격리).

  // ── (ax) reg_domain 정합: area↔부문 매핑·치역·연구 오분류. NULL(미분류)은 정보(U2 잠정). ──
  const axRBad = cnt(`SELECT COUNT(*) n FROM dim_indicator WHERE area='R' AND (reg_domain IS NULL OR reg_domain<>'RESEARCH')`);
  const axEBad = cnt(`SELECT COUNT(*) n FROM dim_indicator WHERE area='E' AND (reg_domain IS NULL OR reg_domain<>'EDUCATION')`);
  const axSBad = cnt(`SELECT COUNT(*) n FROM dim_indicator WHERE area='S' AND (reg_domain IS NULL OR reg_domain<>'SERVICE')`);
  const axI0Bad = cnt(`SELECT COUNT(*) n FROM dim_indicator WHERE indicator_id IN ('I01','I02') AND (reg_domain IS NULL OR reg_domain<>'RESEARCH')`);
  const axDomainBad = cnt(`SELECT COUNT(*) n FROM dim_indicator WHERE reg_domain IS NOT NULL AND reg_domain NOT IN ('RESEARCH','EDUCATION','SERVICE')`);
  const axMisclass = cnt(`SELECT COUNT(*) n FROM dim_indicator WHERE (area='R' OR indicator_id IN ('I01','I02')) AND reg_domain IN ('EDUCATION','SERVICE')`);
  const axNull = cnt(`SELECT COUNT(*) n FROM dim_indicator WHERE reg_domain IS NULL`);
  const axDist = db.prepare(`SELECT COALESCE(reg_domain,'(NULL)') d, COUNT(*) n FROM dim_indicator GROUP BY reg_domain ORDER BY reg_domain`).all() as { d: string; n: number }[];
  const axProv = db.prepare(`SELECT value, is_unresolved FROM system_setting WHERE key='reg_domain_mapping_status'`).get() as { value: string; is_unresolved: number } | undefined;
  const axPass = axRBad === 0 && axEBad === 0 && axSBad === 0 && axI0Bad === 0 && axDomainBad === 0 && axMisclass === 0;
  push("(ax) reg_domain 정합(area↔부문·연구 오분류 0)", axPass,
    `분포 ${axDist.map((r) => `${r.d}:${r.n}`).join(" ")} · R↛RESEARCH ${axRBad}·E↛EDUCATION ${axEBad}·S↛SERVICE ${axSBad}·I01/I02↛RESEARCH ${axI0Bad}·치역이탈 ${axDomainBad}·연구 오분류(EDU/SVC) ${axMisclass}` +
    ` · [정보] NULL(미분류) ${axNull}건 = U2 잠정(reg_domain_mapping_status=${axProv?.value ?? "?"}·is_unresolved=${axProv?.is_unresolved ?? "?"})`);

  // ── (ay) 증빙 무결성: UNIQUE(sha256,table,id)·target_table 유효·고아링크 0·retention≥upload. 실파일 부재는 정보(MOCK). ──
  const ayN = cnt(`SELECT COUNT(*) n FROM evidence_file`);
  const ayDup = cnt(`SELECT COUNT(*) n FROM (SELECT sha256,target_table,target_id FROM evidence_file GROUP BY sha256,target_table,target_id HAVING COUNT(*)>1)`);
  const ayBadTable = cnt(`SELECT COUNT(*) n FROM evidence_file WHERE target_table NOT IN ('fact_activity','fact_term_attestation','fact_correction_request','fact_appeal')`);
  const evTargets: Record<string, string> = { fact_activity: "activity_id", fact_correction_request: "correction_id", fact_term_attestation: "attest_id", fact_appeal: "appeal_id" };
  let ayOrphan = 0;
  for (const [t, pk] of Object.entries(evTargets)) {
    if (cnt(`SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name=?`, t) !== 1) continue; // 대상 테이블 미존재 스킵
    ayOrphan += cnt(`SELECT COUNT(*) n FROM evidence_file e WHERE e.target_table=? AND NOT EXISTS (SELECT 1 FROM ${t} x WHERE x.${pk}=e.target_id)`, t);
  }
  const ayRetBad = cnt(`SELECT COUNT(*) n FROM evidence_file WHERE retention_until IS NOT NULL AND retention_until < uploaded_at`);
  const ayScan = db.prepare(`SELECT scan_status s, COUNT(*) n FROM evidence_file GROUP BY scan_status ORDER BY scan_status`).all() as { s: string; n: number }[];
  const ayPass = ayN > 0 && ayDup === 0 && ayBadTable === 0 && ayOrphan === 0 && ayRetBad === 0;
  push("(ay) 증빙 무결성(UNIQUE·target·고아0·보존기한)", ayPass,
    `evidence ${ayN}행 · (sha256,table,id) 중복 ${ayDup} · target_table 이탈 ${ayBadTable} · 고아링크 ${ayOrphan} · retention<upload ${ayRetBad}` +
    ` · [정보·MOCK] scan_status ${ayScan.map((r) => `${r.s}:${r.n}`).join(" ") || "-"}(실파일 부재)`);

  // ── (az) 감사 불변: 트리거 4개 존재 + writable 프로브(audit_log·wf_step_log UPDATE/DELETE ABORT). ──
  const azTrig = cnt(`SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND name IN ('trg_audit_no_update','trg_audit_no_delete','trg_wfsteplog_no_update','trg_wfsteplog_no_delete')`);
  const azR = { auditUpd: false, auditDel: false, wfUpd: false, wfDel: false };
  {
    const w = new Database(DB_PATH);
    w.pragma("foreign_keys = ON"); w.pragma("busy_timeout = 5000");
    try {
      w.exec("BEGIN");
      // INSERT 는 append-only 로 허용 → 프로브 행 생성 후 그 행에 UPDATE/DELETE 시도(전부 ABORT 기대).
      const aId = w.prepare(`INSERT INTO audit_log (action) VALUES ('PROBE_IMMUTABLE')`).run().lastInsertRowid;
      const lId = w.prepare(`INSERT INTO wf_step_log (entity_kind,entity_id,wf_key,step_no,to_status,action) VALUES ('EVALUATION',0,'PROBE',0,'PROBE','PROBE')`).run().lastInsertRowid;
      try { w.prepare(`UPDATE audit_log SET action='x' WHERE audit_id=?`).run(aId); } catch { azR.auditUpd = true; }
      try { w.prepare(`DELETE FROM audit_log WHERE audit_id=?`).run(aId); } catch { azR.auditDel = true; }
      try { w.prepare(`UPDATE wf_step_log SET comment='x' WHERE log_id=?`).run(lId); } catch { azR.wfUpd = true; }
      try { w.prepare(`DELETE FROM wf_step_log WHERE log_id=?`).run(lId); } catch { azR.wfDel = true; }
    } finally { try { w.exec("ROLLBACK"); } catch { /* noop */ } w.close(); }
  }
  const azPass = azTrig === 4 && azR.auditUpd && azR.auditDel && azR.wfUpd && azR.wfDel;
  push("(az) 감사 불변(트리거 4개 + writable UPDATE/DELETE ABORT)", azPass,
    `트리거 ${azTrig}/4 · 프로브(BEGIN…ROLLBACK): audit UPDATE차단 ${azR.auditUpd ? "O" : "X"}·DELETE차단 ${azR.auditDel ? "O" : "X"} · wf_step_log UPDATE차단 ${azR.wfUpd ? "O" : "X"}·DELETE차단 ${azR.wfDel ? "O" : "X"}`);

  // ── (ba) 소급 freeze 행위검사: writable 프로브 — frozen 교육차단·연구소급통과·비frozen통과. ──
  const baFrozen = db.prepare(`SELECT person_id FROM fact_term_attestation WHERE term_id=20252 AND frozen_at IS NOT NULL ORDER BY person_id LIMIT 1`).get() as { person_id: number } | undefined;
  const baNonFrozen = db.prepare(`SELECT person_id FROM dim_person WHERE person_type='FACULTY' AND person_id NOT IN (SELECT person_id FROM fact_term_attestation WHERE term_id=20252 AND frozen_at IS NOT NULL) ORDER BY person_id LIMIT 1`).get() as { person_id: number } | undefined;
  const baR = { eduBlocked: false, resPassed: false, nonFrozenPassed: false };
  let baErr = "";
  if (baFrozen && baNonFrozen) {
    const w = new Database(DB_PATH);
    w.pragma("foreign_keys = ON"); w.pragma("busy_timeout = 5000");
    const insAct = w.prepare(`INSERT INTO fact_activity (activity_id,person_id,indicator_id,period_id,activity_type,term_id,is_retroactive) VALUES (?,?,?,?, 'PROBE', ?, ?)`);
    try {
      w.exec("BEGIN");
      try { insAct.run(90000001, baFrozen.person_id, "E01", 2025, 20252, 0); } catch { baR.eduBlocked = true; }           // frozen+EDUCATION+ret0 → ABORT
      try { insAct.run(90000002, baFrozen.person_id, "R01", 2025, 20252, 1); baR.resPassed = true; } catch (e) { baErr = String((e as Error).message); } // frozen+RESEARCH+ret1 → 통과
      try { insAct.run(90000003, baNonFrozen.person_id, "E01", 2025, 20252, 0); baR.nonFrozenPassed = true; } catch (e) { baErr = baErr || String((e as Error).message); } // 비frozen → 통과
    } finally { try { w.exec("ROLLBACK"); } catch { /* noop */ } w.close(); }
  }
  const baPass = !!baFrozen && !!baNonFrozen && baR.eduBlocked && baR.resPassed && baR.nonFrozenPassed;
  push("(ba) 소급 freeze 행위검사(frozen 교육차단·연구소급통과·비frozen통과)", baPass,
    !baFrozen || !baNonFrozen ? `표본부족(frozen ${baFrozen ? "O" : "X"}/비frozen ${baNonFrozen ? "O" : "X"})`
      : `frozen#${baFrozen.person_id}: E01(ret0) ABORT ${baR.eduBlocked ? "O" : "X"}·R01(ret1) 통과 ${baR.resPassed ? "O" : "X"} / 비frozen#${baNonFrozen.person_id}: E01(ret0) 통과 ${baR.nonFrozenPassed ? "O" : "X"}${baErr ? ` · err=${baErr}` : ""}`);

  // ── (bb) 정정 라운드트립: 정적 CORRECTION_FLOW 그래프 완결 + writable 프로브 소급 적용(is_retroactive=1) 후 ROLLBACK. ──
  const cfEdges = db.prepare(`SELECT from_status f, to_status t FROM wf_transition WHERE wf_key='CORRECTION_FLOW'`).all() as { f: string; t: string }[];
  const cfNodes = new Set<string>(), cfTargets = new Set<string>(), cfAdj = new Map<string, string[]>();
  for (const e of cfEdges) { cfNodes.add(e.f); cfNodes.add(e.t); cfTargets.add(e.t); (cfAdj.get(e.f) ?? cfAdj.set(e.f, []).get(e.f)!).push(e.t); }
  const cfStarts = [...cfNodes].filter((n) => !cfTargets.has(n));
  const cfSeen = new Set<string>(); const cfStack = [...cfStarts];
  while (cfStack.length) { const c = cfStack.pop()!; if (cfSeen.has(c)) continue; cfSeen.add(c); for (const nx of cfAdj.get(c) ?? []) cfStack.push(nx); }
  const cfUnreach = [...cfNodes].filter((n) => !cfSeen.has(n));
  const cfRoleBad = cnt(`SELECT COUNT(*) n FROM wf_transition WHERE wf_key='CORRECTION_FLOW' AND actor_role_code NOT IN (SELECT role_code FROM role)`);
  const cfStatic = cfEdges.length > 0 && cfStarts.length === 1 && cfStarts[0] === "FILED" && cfSeen.has("APPLIED") && cfSeen.has("REJECTED") && cfUnreach.length === 0 && cfRoleBad === 0;

  let bbBehav = false, bbDetail = "";
  const bbFrozen = db.prepare(`SELECT person_id FROM fact_term_attestation WHERE term_id=20252 AND frozen_at IS NOT NULL ORDER BY person_id LIMIT 1`).get() as { person_id: number } | undefined;
  if (bbFrozen) {
    const w = new Database(DB_PATH);
    w.pragma("foreign_keys = ON"); w.pragma("busy_timeout = 5000");
    const hr: Session = { role: "HR_TEAM", viewer: null };
    try {
      w.exec("BEGIN");
      const f = fileCorrectionInTx(w, hr, {
        subjectPersonId: bbFrozen.person_id, termId: 20252, requestKind: "ADD", indicatorId: "R01", reasonCode: "OTHER",
        proposedChange: { indicatorId: "R01", periodId: 2026, occurredOn: "2026-02-05", title: "(검사) 소급 라운드트립",
          attributes: { grade: "SCI", if_band: "SCIE_GEN", author_role: "FIRST", author_n: 1, author_k: 1, topic: "(검사)" } },
      });
      applyTransitionInTx(w, hr, { entityKind: "CORRECTION", entityId: f.correctionId, action: "REVIEW" });
      applyTransitionInTx(w, hr, { entityKind: "CORRECTION", entityId: f.correctionId, action: "ACCEPT", comment: "검사 승인" });
      const ap = applyCorrectionInTx(w, hr, f.correctionId);
      const st = (w.prepare(`SELECT status FROM fact_correction_request WHERE correction_id=?`).get(f.correctionId) as { status: string }).status;
      const retro = ap.appliedActivityId != null ? ((w.prepare(`SELECT is_retroactive r FROM fact_activity WHERE activity_id=?`).get(ap.appliedActivityId) as { r: number }).r) : 0;
      bbBehav = st === "APPLIED" && retro === 1 && ap.appliedActivityId != null;
      bbDetail = `correction#${f.correctionId} status=${st} · activity#${ap.appliedActivityId ?? "-"} is_retroactive=${retro}`;
    } catch (e) { bbDetail = `프로브 예외: ${String((e as Error).message)}`; }
    finally { try { w.exec("ROLLBACK"); } catch { /* noop */ } w.close(); }
  } else bbDetail = "frozen 표본 없음";
  const bbPass = cfStatic && bbBehav;
  push("(bb) 정정 라운드트립(그래프 완결 + 소급 적용 행위)", bbPass,
    `정적: 시작 ${cfStarts.join("|") || "-"}·APPLIED도달 ${cfSeen.has("APPLIED") ? "O" : "X"}·REJECTED도달 ${cfSeen.has("REJECTED") ? "O" : "X"}·도달불능 ${cfUnreach.length}·role이탈 ${cfRoleBad} | 행위: ${bbDetail}`);

  // ══════════════════ Stage 4 What-if 시뮬·저널·거버넌스 검사 (bc~bh) ══════════════════
  //   메인 db 는 readonly — simulate 는 이 커넥션 주입으로 물리적 미영속. bh 는 별도 writable 프로브(임시 PV clone→ROLLBACK).
  const SIM_YEAR = 2025;
  const basePV = resolveParamVersion(db, SIM_YEAR); // = ACTIVE(PV=2)

  // ── (bc) area raw 항등식 + 재환산 등가 ──
  //   E01 은 영속 converted 가 1자리 반올림(activity.ts)이라 E영역 합에 ≤0.05 오차 → 구조적 불일치 감지용 TOL=0.1.
  const bcTol = 0.1;
  const bcSumMap = new Map<string, number>();
  for (const r of db.prepare(
    `SELECT s.person_id pid, di.area area, SUM(s.converted_score) sc
       FROM fact_indicator_score s JOIN dim_indicator di ON di.indicator_id=s.indicator_id
      WHERE s.period_id=? AND s.grain='PERSON' AND di.target_type='FACULTY' AND di.reflect_stage='SCORE'
      GROUP BY s.person_id, di.area`
  ).all(SIM_YEAR) as { pid: number; area: string; sc: number }[]) bcSumMap.set(`${r.pid}|${r.area}`, r.sc);
  const bcAreaRows = db.prepare(
    `SELECT e.person_id pid, a.area area, a.raw_score raw
       FROM fact_evaluation_area a JOIN fact_evaluation e ON e.eval_id=a.eval_id
       JOIN dim_person p ON p.person_id=e.person_id
      WHERE e.cycle_id=? AND p.person_type='FACULTY'`
  ).all(SIM_YEAR) as { pid: number; area: string; raw: number }[];
  let bcBad = 0; const bcEx: string[] = [];
  for (const r of bcAreaRows) {
    const sum = bcSumMap.get(`${r.pid}|${r.area}`) ?? 0;
    if (Math.abs(r.raw - sum) > bcTol) { bcBad++; if (bcEx.length < 3) bcEx.push(`p${r.pid}/${r.area}: raw=${r.raw} Σconv=${sum.toFixed(2)}`); }
  }
  const bcParams = loadParams(db, basePV);
  let bcReconvN = 0, bcReconvBad = 0; const bcReconvEx: string[] = [];
  for (const ind of ["R01", "R04", "I01", "I02", "R02"]) {
    for (const s of db.prepare(
      `SELECT person_id pid, converted_score conv FROM fact_indicator_score
        WHERE indicator_id=? AND period_id=? AND grain='PERSON' AND converted_score>0 ORDER BY person_id LIMIT 8`
    ).all(ind, SIM_YEAR) as { pid: number; conv: number }[]) {
      bcReconvN++;
      const rc = convertedScoreOf(db, s.pid, ind, SIM_YEAR, bcParams);
      if (!rc.exact || Math.abs(rc.conv - s.conv) > 0.5) { bcReconvBad++; if (bcReconvEx.length < 3) bcReconvEx.push(`${ind}/p${s.pid}: reconv=${rc.conv.toFixed(2)} 영속=${s.conv}`); }
    }
  }
  push("(bc) area raw 항등식·재환산 등가", bcBad === 0 && bcReconvBad === 0 && bcReconvN > 0,
    `area 항등식(±${bcTol}) 불일치 ${bcBad}/${bcAreaRows.length}${bcEx.length ? " (" + bcEx.join(" / ") + ")" : ""} · convertedScoreOf(basePV)==영속 표본 ${bcReconvN}건 中 불일치 ${bcReconvBad}${bcReconvEx.length ? " (" + bcReconvEx.join(" / ") + ")" : ""}`);

  // ── (bd) 시뮬 무쓰기: 왕복 후 스냅샷 불변 + simulation.ts 정적스캔(쓰기토큰 0) ──
  const bdTables = ["fact_evaluation", "fact_evaluation_area", "fact_indicator_score", "fact_activity", "act_paper", "param_coefficient", "param_version", "param_benchmark", "journal_metric"];
  const bdSnap = () => bdTables.map((t) => `${t}:${cnt(`SELECT COUNT(*) n FROM ${t}`)}:${(db.prepare(`SELECT COALESCE(MAX(rowid),0) m FROM ${t}`).get() as { m: number }).m}`).join("|");
  const bdBefore = bdSnap();
  const bdSim = simulate(db, { simPV: 3, cohort: { kind: "GROUP", groups: ["G_HSSP"] } });
  const bdAfter = bdSnap();
  const bdNoWrite = bdBefore === bdAfter;
  const bdSrc = stripComments(fs.readFileSync(path.join(process.cwd(), "src/lib/simulation.ts"), "utf8"));
  const bdViol: string[] = [];
  bdSrc.split("\n").forEach((ln, i) => { if (/INSERT|UPDATE|DELETE|\.run\(|withWrite/.test(ln)) bdViol.push(`L${i + 1}`); });
  push("(bd) 시뮬 무쓰기(스냅샷 불변 + 정적 쓰기토큰 0)", bdNoWrite && bdViol.length === 0,
    `왕복(simPV=3, G_HSSP ${bdSim.perPerson.length}명) 후 ${bdTables.length}개 테이블 COUNT/MAX(rowid) 불변 ${bdNoWrite ? "O" : "X"} · simulation.ts 쓰기토큰(주석제외) ${bdViol.length}건${bdViol.length ? " [" + bdViol.join(",") + "]" : ""}`);

  // ── (be) 시뮬 base 재현: simulate(simPV=basePV, FROZEN) == 영속 평가 ──
  const beRes = simulate(db, { simPV: basePV, cohort: { kind: "GROUP", groups: ["G_HSSP"] } });
  let beCompBad = 0, beGradeBad = 0, beGateBad = 0; const beEx: string[] = [];
  for (const p of beRes.perPerson) {
    if (Math.abs(p.compositeSim - p.compositeBase) > 0.5) { beCompBad++; if (beEx.length < 3) beEx.push(`p${p.personId}: comp sim=${p.compositeSim} 영속=${p.compositeBase}`); }
    if (p.gradeSim !== p.gradeBase) { beGradeBad++; if (beEx.length < 3) beEx.push(`p${p.personId}: grade sim=${p.gradeSim} 영속=${p.gradeBase}`); }
    if (p.gatePassBase != null && p.gatePassSim !== p.gatePassBase) beGateBad++;
  }
  const bePass = beRes.perPerson.length > 0 && beCompBad === 0 && beGradeBad === 0 && beGateBad === 0 && beRes.changedGroups.length === 0 && beRes.exact;
  push("(be) 시뮬 base 재현(simPV=basePV==영속)", bePass,
    `코호트 ${beRes.perPerson.length}명 · composite(±0.5) 불일치 ${beCompBad} · grade_rel 불일치 ${beGradeBad} · gate 불일치 ${beGateBad} · changedGroups ${beRes.changedGroups.length}(0기대)·exact ${beRes.exact}${beEx.length ? " · " + beEx.join(" / ") : ""}`);

  // ── (bf) param_version 거버넌스·F5 ──
  const bfActive = cnt(`SELECT COUNT(*) n FROM param_version WHERE status='ACTIVE'`);
  const bfPv2 = db.prepare(`SELECT status, is_default, benchmark_stale FROM param_version WHERE param_version_id=2`).get() as { status: string; is_default: number; benchmark_stale: number } | undefined;
  const bfCycleBad = cnt(`SELECT COUNT(*) n FROM dim_cycle c WHERE NOT EXISTS (SELECT 1 FROM param_version pv WHERE pv.param_version_id=c.param_version_id)`);
  const bfBenchNonCal = cnt(`SELECT COUNT(*) n FROM param_benchmark WHERE origin<>'CALIBRATED'`);
  const bfBenchNoRun = cnt(`SELECT COUNT(*) n FROM (SELECT DISTINCT param_version_id pv FROM param_benchmark) b WHERE NOT EXISTS (SELECT 1 FROM param_calibration_run r WHERE r.param_version_id=b.pv)`);
  const bfStaleActive = cnt(`SELECT COUNT(*) n FROM param_version WHERE status='ACTIVE' AND benchmark_stale<>0`);
  const bfPass = bfActive === 1 && bfPv2?.status === "ACTIVE" && bfPv2?.is_default === 1 && bfCycleBad === 0 && bfBenchNonCal === 0 && bfBenchNoRun === 0 && bfStaleActive === 0;
  push("(bf) param_version 거버넌스·F5", bfPass,
    `ACTIVE ${bfActive}/1 · PV2(status=${bfPv2?.status}·is_default=${bfPv2?.is_default}·stale=${bfPv2?.benchmark_stale}) · dim_cycle 부재참조 ${bfCycleBad} · benchmark origin≠CALIBRATED ${bfBenchNonCal} · calibration_run 부재 PV ${bfBenchNoRun} · ACTIVE stale≠0 ${bfStaleActive}`);

  // ── (bg) 저널마스터: 규모·매칭률·MAX percentile·영향분석 결정성·코드 IF 리터럴 0 ──
  const mv = currentMasterVersion(db);
  const bgN = cnt(`SELECT COUNT(*) n FROM journal_metric`);
  const bgYears = cnt(`SELECT COUNT(DISTINCT metric_year) n FROM journal_metric WHERE master_version=?`, mv);
  const bgTot = cnt(`SELECT COUNT(*) n FROM act_paper WHERE journal_match IS NOT NULL`);
  const bgMatched = cnt(`SELECT COUNT(*) n FROM act_paper WHERE journal_match='NORM'`);
  const bgRatio = bgTot > 0 ? bgMatched / bgTot : 0;
  const imp1 = journalImpactReport(db, mv); const imp2 = journalImpactReport(db, mv);
  const bgDet = imp1.flipCount >= 0 && imp1.flipCount === imp2.flipCount && imp1.affectedFaculty === imp2.affectedFaculty && imp1.gateChanges === imp2.gateChanges;
  // MAX(percentile) 카테고리 선택: 2 카테고리(2024) 저널 표본 → resolveJournalMetricAt 이 MAX percentile 선택.
  const twoCat = db.prepare(
    `SELECT journal_norm jn FROM journal_metric WHERE master_version=? AND metric_year=2024 GROUP BY journal_norm HAVING COUNT(*)>1 LIMIT 1`
  ).get(mv) as { jn: string } | undefined;
  let bgMaxOk = true, bgMaxDetail = "2카테고리 표본 없음";
  if (twoCat) {
    const maxp = (db.prepare(`SELECT MAX(percentile) m FROM journal_metric WHERE master_version=? AND metric_year=2024 AND journal_norm=?`).get(mv, twoCat.jn) as { m: number }).m;
    const title = (db.prepare(`SELECT journal_title t FROM journal_metric WHERE master_version=? AND journal_norm=? LIMIT 1`).get(mv, twoCat.jn) as { t: string }).t;
    const res = resolveJournalMetricAt(db, title, 2024, "PUB_YEAR_METRIC", mv);
    bgMaxOk = res.match === "NORM" && res.percentile === maxp;
    bgMaxDetail = `${twoCat.jn}: resolved=${res.percentile} MAX=${maxp}`;
  }
  const bgLit: string[] = [];
  stripComments(fs.readFileSync(path.join(process.cwd(), "src/lib/journal.ts"), "utf8")).split("\n").forEach((ln, i) => {
    if (/["'](SNC|SCIE_P\d+|SSCI_AHCI|SCIE_GEN|KCI_CAND|KCI)["']/.test(ln)) bgLit.push(`L${i + 1}`);
  });
  const bgPass = bgN >= 50 && bgYears >= 2 && bgRatio >= 0.7 && bgMaxOk && bgDet && bgLit.length === 0;
  push("(bg) 저널마스터(규모·매칭·MAX pct·결정성·IF리터럴0)", bgPass,
    `journal_metric ${bgN}행·master v${mv}·metric_year ${bgYears}종 · R01 NORM ${bgMatched}/${bgTot}(${(bgRatio * 100).toFixed(0)}%) · MAX pct 선택 ${bgMaxOk ? "O" : "X"}(${bgMaxDetail}) · 영향분석 결정성 ${bgDet ? "O" : "X"}(flip ${imp1.flipCount}/affected ${imp1.affectedFaculty}/gate ${imp1.gateChanges}) · lib/journal IF리터럴 ${bgLit.length}`);

  // ── (bh) 시뮬 민감도: track_weight→composite만·grade_policy→grade만(재환산 경로 격리) ──
  let bhTwArea = true, bhTwComp = false, bhGpScore = true, bhGpGrade = false; let bhErr = "";
  {
    const w = new Database(DB_PATH);
    w.pragma("foreign_keys = ON"); w.pragma("busy_timeout = 5000");
    const cloneInto = (dst: number) => w.exec(`
      INSERT INTO param_version (param_version_id,label,status,is_default) VALUES (${dst},'probe-sim-${dst}','DRAFT',0);
      INSERT INTO param_coefficient (param_version_id,coef_group,coef_key,coef_value,note) SELECT ${dst},coef_group,coef_key,coef_value,note FROM param_coefficient WHERE param_version_id=2;
      INSERT INTO param_track_weight (param_version_id,track_code,track_name,w_R,w_E,w_I,w_S,is_default_track) SELECT ${dst},track_code,track_name,w_R,w_E,w_I,w_S,is_default_track FROM param_track_weight WHERE param_version_id=2;
      INSERT INTO param_grade_policy (param_version_id,target_type,mode,grade,cut_score,dist_ratio) SELECT ${dst},target_type,mode,grade,cut_score,dist_ratio FROM param_grade_policy WHERE param_version_id=2;
    `);
    const HSSP = { kind: "GROUP" as const, groups: ["G_HSSP"] };
    try {
      w.exec("BEGIN");
      // track_weight 만 변경(901): w_R↔w_E 스왑(합 100 유지) → area raw 불변·composite 변화.
      cloneInto(901);
      w.exec(`UPDATE param_track_weight SET w_R=w_E, w_E=w_R WHERE param_version_id=901`);
      const twBase = simulate(w, { simPV: 2, cohort: HSSP });
      const tw = simulate(w, { simPV: 901, cohort: HSSP });
      const twMap = new Map(tw.perPerson.map((p) => [p.personId, p]));
      for (const b of twBase.perPerson) {
        const t = twMap.get(b.personId); if (!t) continue;
        for (const a of ["R", "E", "I", "S"] as const) if (Math.abs(b.areaRawSim[a] - t.areaRawSim[a]) > 1e-6) bhTwArea = false;
        if (Math.abs(b.compositeSim - t.compositeSim) > 0.01) bhTwComp = true;
      }
      // grade_policy 만 변경(902): REL_DIST S 상한 축소(0.02) → score 불변·grade 변화.
      cloneInto(902);
      w.exec(`UPDATE param_grade_policy SET dist_ratio=0.02 WHERE param_version_id=902 AND mode='REL_DIST' AND grade='S'`);
      const gpBase = simulate(w, { simPV: 2, cohort: HSSP });
      const gp = simulate(w, { simPV: 902, cohort: HSSP });
      const gpMap = new Map(gp.perPerson.map((p) => [p.personId, p]));
      for (const b of gpBase.perPerson) {
        const g = gpMap.get(b.personId); if (!g) continue;
        if (Math.abs(b.scoreSim - g.scoreSim) > 0.001) bhGpScore = false;
        if (b.gradeSim !== g.gradeSim) bhGpGrade = true;
      }
    } catch (e) { bhErr = String((e as Error).message); }
    finally { try { w.exec("ROLLBACK"); } catch { /* noop */ } w.close(); }
  }
  const bhPass = bhTwArea && bhTwComp && bhGpScore && bhGpGrade && !bhErr;
  push("(bh) 시뮬 민감도(track→composite·grade_policy→grade 격리)", bhPass,
    bhErr ? `프로브 예외: ${bhErr}`
      : `track_weight(901): area raw 불변 ${bhTwArea ? "O" : "X"}·composite 변화 ${bhTwComp ? "O" : "X"} / grade_policy(902): score 불변 ${bhGpScore ? "O" : "X"}·grade 변화 ${bhGpGrade ? "O" : "X"}`);

  // ══════════════════ Stage 6 직원 전략·성과보상 관리자 원장 검사 (bm~bp) ══════════════════
  const bmKinds = db.prepare(`SELECT item_kind k, COUNT(*) n FROM strategy_item WHERE plan_id=1 AND is_active=1 GROUP BY item_kind`).all() as { k: string; n: number }[];
  const bmMap = Object.fromEntries(bmKinds.map((r) => [r.k, r.n]));
  const bmBadParent = cnt(`SELECT COUNT(*) n FROM strategy_item c LEFT JOIN strategy_item p ON p.item_id=c.parent_item_id
    WHERE c.plan_id=1 AND ((c.item_kind='STRATEGY' AND c.parent_item_id IS NOT NULL)
      OR (c.item_kind='CORE_TASK' AND (p.item_kind<>'STRATEGY' OR p.plan_id<>c.plan_id))
      OR (c.item_kind='EXECUTION_TASK' AND (p.item_kind<>'CORE_TASK' OR p.plan_id<>c.plan_id)))`);
  const bmDup = cnt(`SELECT COUNT(*) n FROM (SELECT item_code FROM strategy_item WHERE plan_id=1 GROUP BY item_code HAVING COUNT(*)>1)`);
  const bmSource = cnt(`SELECT COUNT(*) n FROM strategy_item WHERE plan_id=1 AND row_origin='SOURCE' AND source_item_code IS NOT NULL AND source_name_raw IS NOT NULL AND source_page_raw IS NOT NULL`);
  const bmPass = bmMap.STRATEGY === 4 && bmMap.CORE_TASK === 10 && bmMap.EXECUTION_TASK === 40 && bmBadParent === 0 && bmDup === 0 && bmSource === 54;
  push("(bm) VISION 2035 계층(4전략·10핵심·40실행)", bmPass,
    `STRATEGY ${bmMap.STRATEGY ?? 0}/4 · CORE ${bmMap.CORE_TASK ?? 0}/10 · EXEC ${bmMap.EXECUTION_TASK ?? 0}/40 · 원문스냅샷 ${bmSource}/54 · 부모위반 ${bmBadParent} · 코드중복 ${bmDup}`);

  const bnKpi = cnt(`SELECT COUNT(*) n FROM strategy_kpi WHERE plan_id=1 AND is_official=1 AND is_active=1`);
  const bnTarget = cnt(`SELECT COUNT(*) n FROM strategy_kpi_target t JOIN strategy_kpi k ON k.kpi_id=t.kpi_id WHERE k.plan_id=1 AND k.is_official=1 AND t.target_year BETWEEN 2025 AND 2029`);
  const bnMissing = cnt(`SELECT COUNT(*) n FROM strategy_kpi k CROSS JOIN (SELECT 2025 y UNION ALL SELECT 2026 UNION ALL SELECT 2027 UNION ALL SELECT 2028 UNION ALL SELECT 2029) y
    WHERE k.plan_id=1 AND k.is_official=1 AND NOT EXISTS (SELECT 1 FROM strategy_kpi_target t WHERE t.kpi_id=k.kpi_id AND t.target_year=y.y)`);
  const bnDirSourceBad = cnt(`SELECT COUNT(*) n FROM strategy_kpi WHERE plan_id=1 AND is_official=1 AND direction_basis<>'INFERRED'`);
  const bnSourceKpi = cnt(`SELECT COUNT(*) n FROM strategy_kpi WHERE plan_id=1 AND is_official=1 AND row_origin='SOURCE' AND source_name_raw IS NOT NULL`);
  const bnSourceTarget = cnt(`SELECT COUNT(*) n FROM strategy_kpi_target t JOIN strategy_kpi k ON k.kpi_id=t.kpi_id WHERE k.plan_id=1 AND k.is_official=1 AND t.row_origin='SOURCE' AND t.source_target_value IS NOT NULL`);
  const bnPass = bnKpi === 18 && bnTarget === 90 && bnMissing === 0 && bnDirSourceBad === 0 && bnSourceKpi === 18 && bnSourceTarget === 90;
  push("(bn) 공식 KPI 18개·2025~2029 목표 90셀", bnPass,
    `공식 KPI ${bnKpi}/18 · 목표 ${bnTarget}/90 · 원문스냅샷 KPI ${bnSourceKpi}/18·목표 ${bnSourceTarget}/90 · 누락셀 ${bnMissing} · 원문 방향 미기재(INFERRED 표식 위반 ${bnDirSourceBad})`);

  const boMaps = cnt(`SELECT COUNT(*) n FROM strategy_org_map m JOIN strategy_item i ON i.item_id=m.item_id WHERE i.plan_id=1 AND m.source_note LIKE 'KMU VISION 2035 p%'`);
  const boTaskCoverage = cnt(`SELECT COUNT(*) n FROM strategy_item i WHERE i.plan_id=1 AND i.item_kind='EXECUTION_TASK' AND NOT EXISTS (SELECT 1 FROM strategy_org_map m WHERE m.item_id=i.item_id AND m.is_active=1)`);
  const boCheckBad = cnt(`SELECT COUNT(*) n FROM strategy_org_map WHERE (target_type='ORG' AND org_id IS NULL) OR (target_type<>'ORG' AND org_id IS NOT NULL)`);
  const boSourceRows = db.prepare(`SELECT i.item_code code,m.target_label label,
      CASE WHEN m.target_type IN ('ORG_GROUP','ALL_ORGS') THEN m.target_type ELSE 'DEPARTMENT_LABEL' END sourceType
    FROM strategy_org_map m JOIN strategy_item i ON i.item_id=m.item_id
    WHERE i.plan_id=1 AND m.source_note LIKE 'KMU VISION 2035 p%'
    ORDER BY i.item_code,m.target_label,sourceType`).all() as { code: string; label: string; sourceType: string }[];
  const boDigest = createHash("sha256")
    .update(boSourceRows.map((r) => `${r.code}\t${r.label}\t${r.sourceType}`).join("\n"))
    .digest("hex");
  const boExpectedDigest = "49daf3b70eb05ea23cb7a144160892e210b81e4ec0094d75e893f3469cae28cd";
  const boPass = boMaps === 157 && boTaskCoverage === 0 && boCheckBad === 0 && boDigest === boExpectedDigest;
  push("(bo) 실행과제 관련부서 원문 157건·40과제 coverage", boPass,
    `PDF 관련부서 ${boMaps}/157 · 원문 튜플 집합 ${boDigest === boExpectedDigest ? "일치" : "불일치"} · 매핑없는 실행과제 ${boTaskCoverage} · target_type/FK 위반 ${boCheckBad}`);

  const bpRate = cnt(`SELECT COUNT(*) n FROM bnd_rate_source_row WHERE rate_table_id=1 AND is_active=1`);
  const bpSourceRows = db.prepare(`SELECT source_row_no n,source_occupation_label o,COALESCE(source_grade_label,'') g,source_annual_amount_krw a
    FROM bnd_rate_source_row WHERE rate_table_id=1 AND row_origin='SOURCE' ORDER BY source_row_no`).all() as { n: number; o: string; g: string; a: number }[];
  const bpSourceDigest = createHash("sha256").update(bpSourceRows.map((r) => `${r.n}\t${r.o}\t${r.g}\t${r.a}`).join("\n")).digest("hex");
  const bpExpectedSourceDigest = "903c265cc2ebc6959587742f0428bf86c59841958d44e6a1f93ee92c14c32c92";
  const bpCohortTable = cnt(`SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='dept_eval_cohort_member'`);
  const bpBands = db.prepare(`SELECT band_code c,lower_percentile lo,upper_percentile hi,multiplier_bps m FROM reward_policy_band WHERE policy_id=1 ORDER BY sort_order`).all() as { c: string; lo: number; hi: number; m: number }[];
  const bpBandOk = bpBands.length === 3 && bpBands[0].c === "TOP" && bpBands[0].lo === 0 && bpBands[0].hi === 10 && bpBands[0].m === 30000
    && bpBands[1].c === "MIDDLE" && bpBands[1].lo === 10 && bpBands[1].hi === 90 && bpBands[1].m === 10000
    && bpBands[2].c === "BOTTOM" && bpBands[2].lo === 90 && bpBands[2].hi === 100 && bpBands[2].m === 0;
  const bpRows = Array.from({ length: 10 }, (_, i) => ({ orgId: i + 1, orgName: `D${i + 1}`, score: 100 - i, status: "LOCKED" }));
  const bpPreview = buildRewardPreview(bpRows,
    { rankingDirection: "DESC", quotaRounding: "ROUND_HALF_UP", tiePolicy: "BLOCK_AT_BOUNDARY", minimumPopulation: 10 },
    [
      { code: "TOP", multiplierBps: 30000, lowerPercentile: 0, upperPercentile: 10 },
      { code: "MIDDLE", multiplierBps: 10000, lowerPercentile: 10, upperPercentile: 90 },
      { code: "BOTTOM", multiplierBps: 0, lowerPercentile: 90, upperPercentile: 100 },
    ]);
  const bpDist = ["TOP", "MIDDLE", "BOTTOM"].map((b) => bpPreview.rows.filter((r) => r.band === b).length).join("/");
  const bpPass = bpRate === 18 && bpSourceDigest === bpExpectedSourceDigest && bpCohortTable === 1 && bpBandOk && !bpPreview.blocked && bpDist === "1/8/1";
  push("(bp) 직급별 기준액 18행·보상 10/80/10×300/100/0", bpPass,
    `직무연구비 원문행 ${bpRate}/18·스냅샷 ${bpSourceDigest === bpExpectedSourceDigest ? "일치" : "불일치"} · 대상명부 원장 ${bpCohortTable ? "O" : "X"} · 기본밴드 ${bpBandOk ? "O" : "X"} · N=10 분포 ${bpDist}(1/8/1 기대) · 산출차단 ${bpPreview.blocked ? "Y" : "N"}`);

  // ══════════════════ Stage 7 공식 조직원장 검사 (bq) ══════════════════
  // 공식 홈페이지 원문은 최신 snapshot 안에서만 330건을 단언한다. 후속 snapshot과
  // 사람의 검수결정은 이력으로 누적될 수 있으므로 전역 COUNT나 PENDING 330을 강제하지 않는다.
  const bqMigration = cnt(`SELECT COUNT(*) n FROM schema_migrations WHERE version='012' AND name='012_official_org_registry.sql'`);
  const bqSnapshot = db.prepare(
    `SELECT s.snapshot_id id,s.record_count recordCount,s.payload_checksum payloadChecksum,
            s.source_checksum sourceChecksum,s.status,c.source_code sourceCode
       FROM org_source_snapshot s JOIN org_source_catalog c ON c.source_id=s.source_id
      WHERE c.source_code='KMU_OFFICIAL_ORG_WEB'
      ORDER BY s.captured_at DESC,s.snapshot_id DESC LIMIT 1`,
  ).get() as { id: number; recordCount: number; payloadChecksum: string; sourceChecksum: string; status: string; sourceCode: string } | undefined;
  const bqSourcePath = path.join(process.cwd(), "data", "kmu-official-org-nodes-20260810.json");
  const bqPayloadDigest = fs.existsSync(bqSourcePath)
    ? createHash("sha256").update(fs.readFileSync(bqSourcePath)).digest("hex")
    : "SOURCE_FILE_MISSING";
  const bqRaw = bqSnapshot ? cnt(`SELECT COUNT(*) n FROM org_source_raw_node WHERE snapshot_id=?`, bqSnapshot.id) : 0;
  const bqDistinct = bqSnapshot ? cnt(`SELECT COUNT(DISTINCT source_node_key) n FROM org_source_raw_node WHERE snapshot_id=?`, bqSnapshot.id) : 0;
  const bqReview = bqSnapshot ? cnt(`SELECT COUNT(*) n FROM org_source_review r JOIN org_source_raw_node n ON n.raw_node_id=r.raw_node_id WHERE n.snapshot_id=?`, bqSnapshot.id) : 0;
  const bqPending = bqSnapshot ? cnt(`SELECT COUNT(*) n FROM org_source_review r JOIN org_source_raw_node n ON n.raw_node_id=r.raw_node_id WHERE n.snapshot_id=? AND r.review_status='PENDING'`, bqSnapshot.id) : 0;
  const bqScopeInvalid = bqSnapshot ? cnt(
    `SELECT COUNT(*) n FROM org_source_review r JOIN org_source_raw_node n ON n.raw_node_id=r.raw_node_id
      WHERE n.snapshot_id=? AND r.review_status IN ('ALIAS','EXCLUDE')
        AND (r.staffing_unit_status<>'NO' OR r.individual_eval_unit_status<>'NO'
          OR r.dept_performance_unit_status<>'NO' OR r.reward_population_status<>'NO')`, bqSnapshot.id,
  ) : 0;
  const bqAliasCrossSnapshot = bqSnapshot ? cnt(
    `SELECT COUNT(*) n FROM org_source_review r
       JOIN org_source_raw_node n ON n.raw_node_id=r.raw_node_id
       JOIN org_source_raw_node a ON a.raw_node_id=r.alias_target_raw_node_id
      WHERE n.snapshot_id=? AND a.snapshot_id<>n.snapshot_id`, bqSnapshot.id,
  ) : 0;
  const bqRawTriggers = cnt(
    `SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND name IN
      ('trg_org_source_raw_no_update','trg_org_source_raw_no_delete',
       'trg_org_review_alias_same_snapshot_insert','trg_org_review_alias_same_snapshot_update')`,
  );
  const bqPass = bqMigration === 1 && !!bqSnapshot && bqSnapshot.recordCount === 330
    && bqRaw === 330 && bqDistinct === 330 && bqReview === 330
    && bqSnapshot.payloadChecksum === bqPayloadDigest
    && bqScopeInvalid === 0 && bqAliasCrossSnapshot === 0 && bqRawTriggers === 4;
  push("(bq) 공식 조직원장(330 raw·수동검수 분리·원문 불변)", bqPass,
    `migration ${bqMigration}/1 · 최신 snapshot ${bqSnapshot?.id ?? "없음"}(${bqSnapshot?.status ?? "-"})` +
    ` · 선언/원문/고유 deptCd/review ${bqSnapshot?.recordCount ?? 0}/${bqRaw}/${bqDistinct}/${bqReview}` +
    ` · payload SHA ${bqSnapshot?.payloadChecksum === bqPayloadDigest ? "일치" : "불일치"}` +
    ` · 원문불변·alias 트리거 ${bqRawTriggers}/4 · alias/exclude 범위위반 ${bqScopeInvalid}` +
    ` · 다른 snapshot alias ${bqAliasCrossSnapshot} · [정보] 미검수 ${bqPending}`);

  // ══════════════════ Stage 8 DEMO 조직별 가상인력 설계 (br) ══════════════════
  const brMigration = cnt(`SELECT COUNT(*) n FROM schema_migrations
    WHERE (version='013' AND name='013_demo_staffing_scenario.sql')
       OR (version='014' AND name='014_demo_staffing_preview_guard.sql')
       OR (version='015' AND name='015_demo_staffing_review_guard.sql')`);
  const brPublic = db.prepare(
    `SELECT scenario_id id,status,max_preview_people maxPeople,source_snapshot_id snapshotId
       FROM demo_scenario WHERE scenario_code='DEMO_ORG_2026_H2_V1'`,
  ).get() as { id: number; status: string; maxPeople: number; snapshotId: number } | undefined;
  const brLegacy = db.prepare(
    `SELECT scenario_id id,status FROM demo_scenario WHERE scenario_code='LEGACY_SYNTHETIC_2026'`,
  ).get() as { id: number; status: string } | undefined;
  const brPlanN = brPublic ? cnt(`SELECT COUNT(*) n FROM demo_org_plan WHERE scenario_id=?`, brPublic.id) : 0;
  const brIncluded = brPublic ? cnt(`SELECT COUNT(*) n FROM demo_org_plan WHERE scenario_id=? AND plan_status='INCLUDED'`, brPublic.id) : 0;
  const brPreview = brPublic ? cnt(`SELECT COUNT(*) n FROM v_demo_staffing_preview WHERE scenario_id=?`, brPublic.id) : 0;
  const brLegacyPlans = brLegacy ? cnt(`SELECT COUNT(*) n FROM demo_org_plan WHERE scenario_id=?`, brLegacy.id) : 0;
  const brLegacyPreview = brLegacy ? cnt(`SELECT COUNT(*) n FROM v_demo_staffing_preview WHERE scenario_id=?`, brLegacy.id) : 0;
  const brGroups = brPublic ? db.prepare(
    `SELECT candidate_group k,COUNT(*) n FROM demo_org_plan WHERE scenario_id=? GROUP BY candidate_group`,
  ).all(brPublic.id) as { k: string; n: number }[] : [];
  const brGroupMap = Object.fromEntries(brGroups.map((r) => [r.k, r.n]));
  const brRangeBad = brPublic ? cnt(
    `SELECT COUNT(*) n FROM demo_org_plan p
       JOIN demo_org_size_band b ON b.scenario_id=p.scenario_id AND b.band_code=p.band_code
      WHERE p.scenario_id=? AND p.plan_status='INCLUDED'
        AND b.default_headcount+p.headcount_adjustment NOT BETWEEN b.min_headcount AND b.max_headcount`,
    brPublic.id,
  ) : 0;
  const brSourceBad = brPublic ? cnt(
    `SELECT COUNT(*) n FROM demo_org_plan p
       JOIN org_source_raw_node n ON n.raw_node_id=p.raw_node_id
      WHERE p.scenario_id=? AND (p.source_kind<>'OFFICIAL_RAW' OR n.snapshot_id<>?)`,
    brPublic.id, brPublic.snapshotId,
  ) : 0;
  const brUidDup = brPublic ? cnt(
    `SELECT COUNT(*) n FROM (SELECT person_uid FROM v_demo_staffing_preview
      WHERE scenario_id=? GROUP BY person_uid HAVING COUNT(*)>1)`, brPublic.id,
  ) : 0;
  const brPreviewBad = brPublic ? cnt(
    `SELECT COUNT(*) n FROM v_demo_staffing_preview
      WHERE scenario_id=? AND (display_name NOT LIKE '[가상]%' OR data_class<>'SYNTHETIC_ONLY'
        OR projection_status<>'PREVIEW_NOT_PROJECTED')`, brPublic.id,
  ) : 0;
  const brActualProjection = cnt(`SELECT COUNT(*) n FROM dim_person WHERE person_code LIKE 'D2-%'`);
  const brGuardTriggers = cnt(
    `SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger' AND name IN
      ('trg_demo_band_scenario_immutable','trg_demo_band_insert_stale','trg_demo_band_update_stale',
       'trg_demo_band_delete_stale','trg_demo_plan_insert_stale','trg_demo_plan_update_stale',
       'trg_demo_plan_delete_stale','trg_demo_scenario_lock_gate','trg_org_source_review_no_delete')`,
  );
  const brPass = brMigration === 3 && !!brPublic && !!brLegacy
    && brPlanN === 330
    && brGroupMap.PRIMARY === 51 && brGroupMap.REVIEW_REQUIRED === 32
    && brGroupMap.CONTAINER_LOCATION === 50 && brGroupMap.DEFAULT_EXCLUDED === 197
    && brLegacy.status === "ACTIVE" && brLegacyPlans === 25 && brLegacyPreview === 100
    && brRangeBad === 0 && brSourceBad === 0 && brUidDup === 0 && brPreviewBad === 0
    && brPreview <= brPublic.maxPeople && brActualProjection === 0 && brGuardTriggers === 9;
  push("(br) DEMO 조직별 차등인원(sidecar·실제투영 0)", brPass,
    `migration ${brMigration}/3 · 공식raw계획 ${brPlanN}/330 · 후보 PRIMARY ${brGroupMap.PRIMARY ?? 0}` +
    `/REVIEW ${brGroupMap.REVIEW_REQUIRED ?? 0}/CONTAINER ${brGroupMap.CONTAINER_LOCATION ?? 0}` +
    `/EXCLUDED ${brGroupMap.DEFAULT_EXCLUDED ?? 0} · 현재 포함 ${brIncluded}·가상 preview ${brPreview}` +
    `/${brPublic?.maxPeople ?? 0} · legacy ${brLegacyPlans}/25조직·${brLegacyPreview}/100명` +
    ` · 범위/출처/UID/표시 위반 ${brRangeBad}/${brSourceBad}/${brUidDup}/${brPreviewBad}` +
    ` · 실제 dim_person 투영 ${brActualProjection} · guard ${brGuardTriggers}/9`);

  // ── (bk) PUBLIC_DEMO 무결성 — 기본 모드에서도 실행(role 11 추가 정합·can 격리 회귀 감시) ──
  checkPublicDemoIntegrity(db, push);

  db.close();
  writeReport(checks);
}

main();
