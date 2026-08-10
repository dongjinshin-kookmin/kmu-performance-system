#!/usr/bin/env node
/**
 * Stage 5-B — 정적 export 산출물(out/)에 Server Actions 런타임이 새지 않았는지 검증.
 *
 * 정적 export 는 서버가 없으므로, export 스텁 치환이 제대로 됐다면 "라이브 서버액션"이
 * 클라이언트 그래프에 남으면 안 된다. 판정 신호:
 *  1) `__next_internal_action` — 컴파일된 "use server" 액션 코드에만 나타나는 마커. out/ 에 0.
 *  2) `createServerReference(<40hex 액션id>)` — 클라이언트 액션 프록시 호출. out/ 에 0.
 *     (주의: react-server-dom 런타임의 `createServerReference=function(...)` "정의"는 액션 유무와
 *      무관하게 항상 번들되므로 마커로 쓸 수 없다 — 반드시 "hex 액션 id 인자를 가진 호출"만 탐지.)
 *  3) .next/server/server-reference-manifest.json 의 등록 액션(node+edge)이 0 이어야 한다(권위 신호).
 *  4) 대표 HTML(out/index.html 등)이 실제로 생성됐어야 한다.
 * 위반 시 exit 1. (참고: output:'export' 는 라이브 액션이 있으면 빌드 자체가 실패하므로 이 검사는 이중확인.)
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = process.cwd();
const OUT = resolve(ROOT, "out");
// 라이브 서버액션 신호만 탐지(런타임 헬퍼 "정의"는 제외).
//  - __next_internal_action: 컴파일된 액션 모듈 마커
//  - createServerReference)("<hex>" 또는 createServerReference("<hex>": 액션 id 를 가진 클라이언트 프록시 호출
const LIVE_MARKERS = [
  { name: "__next_internal_action", re: /__next_internal_action/ },
  { name: "createServerReference(<actionId>)", re: /createServerReference\)?\(\s*["'][0-9a-f]{8,}["']/ },
];

function fail(msg) {
  console.error(`[check-export-safe] ✗ ${msg}`);
  process.exit(1);
}

if (!existsSync(OUT)) fail(`out/ 디렉터리가 없습니다(${OUT}). 먼저 export 빌드를 실행하세요.`);

// ── 1) out/ 전체를 훑어 라이브 서버액션 신호 탐지 ──
const offenders = [];
let scanned = 0;
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) { walk(p); continue; }
    // 텍스트 자산만 검사(HTML/JS/JSON/CSS/맵). 바이너리는 건너뜀.
    if (!/\.(html?|js|mjs|cjs|json|css|txt|map)$/i.test(name)) continue;
    scanned++;
    let content;
    try { content = readFileSync(p, "utf8"); } catch { continue; }
    for (const m of LIVE_MARKERS) {
      if (m.re.test(content)) { offenders.push(`${p} :: ${m.name}`); break; }
    }
  }
}
walk(OUT);

if (offenders.length > 0) {
  console.error(`[check-export-safe] 라이브 서버액션 신호 발견 ${offenders.length}건:`);
  for (const o of offenders.slice(0, 20)) console.error("   - " + o);
  fail("정적 export 에 라이브 Server Actions 가 남아 있습니다(스텁 치환 실패).");
}

// ── 2) 대표 HTML 존재 확인 ──
const REP = ["index.html", "login/index.html", "dashboard/index.html"];
const foundRep = REP.filter((r) => existsSync(join(OUT, r)));
if (foundRep.length === 0) fail(`대표 HTML 이 없습니다(${REP.join(", ")} 중 최소 1개 필요).`);

// ── 3) (있으면) server-reference-manifest 의 액션 0 단언 ──
const manifestPath = resolve(ROOT, ".next/server/server-reference-manifest.json");
let manifestNote = "manifest 없음(정상 — export 는 서버 매니페스트 미생성 가능)";
if (existsSync(manifestPath)) {
  try {
    const mf = JSON.parse(readFileSync(manifestPath, "utf8"));
    const nodeN = mf?.node ? Object.keys(mf.node).length : 0;
    const edgeN = mf?.edge ? Object.keys(mf.edge).length : 0;
    if (nodeN + edgeN > 0) fail(`server-reference-manifest 에 등록 액션 ${nodeN + edgeN}건(node ${nodeN}·edge ${edgeN}) — 0 이어야 합니다.`);
    manifestNote = `manifest 액션 0 (node ${nodeN}·edge ${edgeN})`;
  } catch (e) {
    manifestNote = `manifest 파싱 실패(무시): ${e.message}`;
  }
}

const htmlCount = (function count(dir) {
  let n = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) n += count(p);
    else if (/\.html?$/i.test(name)) n++;
  }
  return n;
})(OUT);

console.log(`[check-export-safe] ✓ 서버액션 런타임 마커 0 · 검사파일 ${scanned} · HTML ${htmlCount}`);
console.log(`[check-export-safe] ✓ 대표 HTML: ${foundRep.join(", ")}`);
console.log(`[check-export-safe] ✓ ${manifestNote}`);
