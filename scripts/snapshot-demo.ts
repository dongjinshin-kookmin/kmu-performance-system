/**
 * Stage 5 (A) — 비식별 데모 스냅샷 생성기 (결정론·RNG 미사용).
 *
 * data/kmu.db(원본 무손상) → data/kmu-demo.db 복제 후 변환:
 *   ① 감사불변/freeze 트리거 7종 DROP (스냅샷 변환을 위해 — 데모는 append-only 불변 대상 아님)
 *   ② 민감·수집·감사·세션 테이블 비움
 *   ③ 실명·인물식별 비식별 (person_id/user_id 키, 결정론)
 *   ④ build_mode=DEMO_SNAPSHOT 표식
 * 원본은 readonly 로만 열어 VACUUM INTO 복제하므로 무손상. FK 무결성(foreign_key_check=0) 단언 후 VACUUM.
 *
 * 사용: npm run snapshot:demo
 * 검증: npm run db:validate:demo (bi~bl)
 */
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const SRC = path.join(ROOT, "data", "kmu.db");
const OUT = path.join(ROOT, "data", "kmu-demo.db");

const pad4 = (n: number) => String(n).padStart(4, "0");

function main() {
  if (!fs.existsSync(SRC)) {
    console.error(`[snapshot] 원본 DB 없음: ${SRC} — 먼저 npm run db:rebuild`);
    process.exit(1);
  }

  // ── 0) 기존 OUT·wal·shm 제거 후, 원본(readonly)에서 VACUUM INTO 로 무손상 복제 ──
  for (const suf of ["", "-wal", "-shm", "-journal"]) {
    const f = OUT + suf;
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
  const src = new Database(SRC, { readonly: true });
  src.exec(`VACUUM INTO '${OUT.replace(/'/g, "''")}'`);
  src.close();

  const db = new Database(OUT);
  db.pragma("foreign_keys = OFF"); // 변환 중 즉시강제 해제(마지막에 foreign_key_check 로 일괄 단언).

  const tx = db.transaction(() => {
    // ── 1) 감사불변·freeze 트리거 DROP (008) — 변환(DELETE/UPDATE)을 위해 해제 ──
    for (const t of [
      "trg_audit_no_update", "trg_audit_no_delete",
      "trg_wfsteplog_no_update", "trg_wfsteplog_no_delete",
      "trg_activity_freeze_insert", "trg_activity_freeze_update", "trg_activity_freeze_delete",
    ]) db.exec(`DROP TRIGGER IF EXISTS ${t}`);

    // ── 2) 민감/수집/감사/세션 테이블 비움 ──
    // 선해소: fact_activity.staging_id(→staging_activity FK) NULL — 승격 provenance 링크 제거(FK 무결성).
    db.exec(`UPDATE fact_activity SET staging_id=NULL WHERE staging_id IS NOT NULL`);
    // indicator_source_map 는 spec 명시 목록 밖이나 source_key→harvest_source FK 를 가지므로
    // harvest_source 비움(bi 요구) 시 dangling 방지 위해 함께 비운다(수집 라우팅 config, 비민감).
    for (const t of [
      "staging_activity", "harvest_source", "harvest_job", "harvest_raw", "indicator_source_map",
      "evidence_file", "app_session", "audit_log", "person_external_id", "match_exclusion",
    ]) db.exec(`DELETE FROM ${t}`);

    // ── 3) 비식별 ──
    // (3a) dim_person: 실명·person_code → 결정론 가명(person_id 키). name 형식 = bj 정규식 ^(교원|직원) \d{4}$.
    db.exec(`
      UPDATE dim_person SET
        name        = (CASE person_type WHEN 'FACULTY' THEN '교원 ' ELSE '직원 ' END) || printf('%04d', person_id),
        person_code = (CASE person_type WHEN 'FACULTY' THEN 'F'     ELSE 'S'      END) || printf('%04d', person_id)
    `);

    // (3b) app_user: login_id → user####(bj ^user\d{4}$) · display_name → 대응 person 가명 상속(시스템계정=login).
    db.exec(`
      UPDATE app_user SET
        login_id     = 'user' || printf('%04d', user_id),
        display_name = COALESCE((SELECT p.name FROM dim_person p WHERE p.person_id = app_user.person_id),
                                'user' || printf('%04d', user_id))
    `);

    // (3c) fact_activity.attributes(JSON): co_authors[]·ownerName·performers[].name → 가명(id 키).
    const pseudo = new Map<number, string>();
    for (const r of db.prepare(`SELECT person_id id, person_type t FROM dim_person`).all() as { id: number; t: string }[])
      pseudo.set(r.id, (r.t === "FACULTY" ? "교원 " : "직원 ") + pad4(r.id));
    const nameOf = (id: number | null | undefined): string =>
      (id != null ? pseudo.get(id) : undefined) ?? (id != null ? "구성원 " + pad4(id) : "구성원");
    const upd = db.prepare(`UPDATE fact_activity SET attributes=? WHERE activity_id=?`);
    const rows = db.prepare(
      `SELECT activity_id id, attributes a FROM fact_activity
        WHERE attributes LIKE '%co_authors%' OR attributes LIKE '%ownerName%' OR attributes LIKE '%performers%'`
    ).all() as { id: number; a: string | null }[];
    for (const r of rows) {
      if (!r.a) continue;
      let o: any;
      try { o = JSON.parse(r.a); } catch { continue; }
      let changed = false;
      if (Array.isArray(o.co_authors)) { o.co_authors = o.co_authors.map((_: unknown, i: number) => `공저자 ${i + 1}`); changed = true; }
      if (o.ownerName != null) { o.ownerName = nameOf(o.ownerId); changed = true; }
      if (Array.isArray(o.performers)) { o.performers = o.performers.map((p: any) => ({ ...p, name: nameOf(p.id) })); changed = true; }
      if (changed) upd.run(JSON.stringify(o), r.id);
    }

    // (3d) 서술 자유텍스트 → 고정 플레이스홀더(내용만 치환, NULL/빈값은 보존). 코드/상태/등급은 불변.
    const PH = "(비식별 데모: 내용 생략)";
    const scrub = (table: string, cols: string[]) => {
      for (const c of cols) db.prepare(`UPDATE ${table} SET ${c}=? WHERE ${c} IS NOT NULL AND ${c}<>''`).run(PH);
    };
    scrub("fact_evaluation", ["self_comment", "chair_comment", "committee_comment", "impact_narrative"]);
    scrub("fact_appeal", ["reason", "resolution"]);
    scrub("fact_feedback", ["comment"]);
    scrub("wf_step_log", ["comment"]);
    scrub("fact_correction_request", ["proposed_change", "resolution_note"]);
    scrub("fact_activity", ["reject_comment", "retro_reason"]);

    // ── 4) 표식 ──
    db.prepare(
      `INSERT OR REPLACE INTO system_setting (key,value,value_kind,is_unresolved,note)
       VALUES ('build_mode','DEMO_SNAPSHOT','STRING',0,'Stage5 비식별 스냅샷')`
    ).run();
  });
  tx();

  // ── FK 무결성 단언 ──
  const fk = db.pragma("foreign_key_check") as unknown[];
  if (fk.length !== 0) {
    console.error(`[snapshot] FK 위반 ${fk.length}건:`, fk.slice(0, 10));
    db.close();
    process.exit(1);
  }
  db.exec("VACUUM");

  const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const buildMode = (db.prepare(`SELECT value FROM system_setting WHERE key='build_mode'`).get() as { value: string } | undefined)?.value;
  const summary = {
    dim_person: n(`SELECT COUNT(*) n FROM dim_person`),
    staging_activity: n(`SELECT COUNT(*) n FROM staging_activity`),
    harvest_raw: n(`SELECT COUNT(*) n FROM harvest_raw`),
    audit_log: n(`SELECT COUNT(*) n FROM audit_log`),
    evidence_file: n(`SELECT COUNT(*) n FROM evidence_file`),
    triggers: n(`SELECT COUNT(*) n FROM sqlite_master WHERE type='trigger'`),
  };
  db.close();

  console.log(`[snapshot] 완료 → ${OUT}`);
  console.log(
    `[snapshot] dim_person ${summary.dim_person} · staging ${summary.staging_activity} · harvest_raw ${summary.harvest_raw}` +
    ` · audit_log ${summary.audit_log} · evidence ${summary.evidence_file} · trigger ${summary.triggers} · build_mode=${buildMode} · FK 위반 0`
  );
}

main();
