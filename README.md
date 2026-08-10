# 국민대학교 직원 성과관리시스템

현재 제품 범위는 **직원 평가 전용**입니다. 직원 성과카드·평가 워크플로와 함께
`KMU VISION 2035 → 실행과제/KPI → 부서 → 실제 수행자`를 관리하고, 공식 부서평가
표준화점수를 기준으로 BND 보상 정책을 SHADOW 검증하는 프로토타입입니다.

탑재된 기준선은 다음과 같습니다.

- VISION 2035: 4대 전략·10대 핵심과제·40개 실행과제·공식 KPI 18개·2025~2029 목표 90셀·관련부서 157건
- 공식 조직 원장: 홈페이지 조직도 원문 330개를 기존 합성조직과 분리 보존(정본 검수 전 자동병합 금지)
- DEMO 인력설계: 83개 후보 조직에 규모별 2~6명, 총 328명 미리보기(실제 인물·평가 팩트 투영 0건)
- 직무연구비 원문표: 18행, 매년 4월 1일 직급, 원문 checksum과 운영값 분리 보존
- 보상 SHADOW: 상위 10% 300%, 중간 80% 100%, 하위 10% 0%; 대상명부·비잠금/점수누락·경계동점 차단
- 제출 마스터 문서: `docs/국민대학교_직원평가시스템_성숙화_점검및실행계획.md`

기존 교수 데이터·산식·라우트는 원본 보전과 단계적 분리를 위한 레거시 기반으로만 남겨 두었으며,
직원 제품의 메뉴·역할 전환·로그인 후보에서는 노출하지 않습니다.

## 🔗 라이브 데모

**https://dongjinshin-kookmin.github.io/kmu-performance-system/**

Next.js 정적 export(`output: 'export'`) 산출물을 GitHub Pages로 서빙합니다.
모든 서버 컴포넌트 쿼리는 **빌드 타임에 SQLite에서 실행**되어 정적 HTML로 굳으며,
레거시 교원 데이터와 직원 100명 데모 데이터가 빌드 스냅샷에 보존되지만,
제품 정보구조는 직원 성과 화면만 안내합니다.

**비식별 스냅샷 소비.** 배포본은 원본(`data/kmu.db`)이 아니라 실명·자유텍스트를 비식별한
데모 스냅샷(`data/kmu-demo.db`)을 소비합니다. 빌드 흐름은
`db:rebuild`(원본 결정론 재생성) → `snapshot:demo`(비식별 스냅샷 생성) →
`KMU_DB_PATH=data/kmu-demo.db GITHUB_PAGES=true BASE_PATH=/kmu-performance-system npm run build`
→ `out/` 생성 → `node scripts/check-export-safe.mjs`(서버액션 런타임 부재 검증).

**Server Actions 해소.** 정적 export 는 Server Actions 와 비양립입니다. 쓰기 액션
(`src/lib/actions.ts`)·인증 액션(`src/server/auth/actions.ts`)은 `"use server"` 없는 스텁
(`*.export.ts`)으로 **export 빌드에서만** `next.config.mjs` 의 webpack 모듈 치환을 통해 교체됩니다
(동적/standalone 빌드는 실모듈 그대로 사용 — 무영향). 쓰기 폼은 스텁 호출 시 "비활성" 메시지를 표시합니다.

CI 자동 배포용 GitHub Actions 워크플로가 `.github/workflows/deploy.yml`에 준비되어 있습니다
(`main` push → db:rebuild → snapshot:demo → export → check-export-safe → `gh-pages` 브랜치 publish).
라이브 데모는 `gh-pages` 브랜치에서 서빙되며, `main` 머지 시 CI 가 이 브랜치를 갱신합니다
(GitHub Pages Source 설정 변경 불요).
이 파일을 원격에 커밋하려면 토큰에 `workflow` 스코프가 필요합니다(`gh auth refresh -s workflow`).

### 데모 제약 (정적 배포)
정적 사이트에는 서버가 없어 요청별 쿠키/세션 분기가 불가능합니다. 따라서 데모는:
- **역할 = 공개 데모(비식별, PUBLIC_DEMO) 고정** — 실명·자유텍스트는 스냅샷 단계에서 비식별되며,
  개인 raw 는 차단되고 집계는 마스킹됩니다(총장 경로 상속). 사이드바 역할 전환·로그인·쓰기 UI는
  로컬 실행에서만 동작합니다. (RBAC 역할 전환·개인정보 마스킹 시연은 로컬에서 확인)
- 직원 성과카드의 **반기 선택은 최신 반기 고정** (추이 차트는 전 반기 표시).
- 성과카드 드릴다운·성과 총람(성과맵) 클릭·차트·테마·사이드바 내비게이션 등
  **클라이언트 상호작용은 정상 동작**합니다.
- 반면 서버 쿼리스트링에 의존하는 필터(학과/부서 상세 선택, 계열·부서유형 필터,
  상관분석 히트맵 축 전환)는 **기본 뷰로 고정**됩니다. (전체 데이터를 빌드타임에
  주입해 `useSearchParams` 클라이언트 선택으로 전환하면 복원 가능 — 후속 개선 항목)

전체 기능(역할 전환·반기 전환·쿠키 RBAC)은 아래 **로컬 실행**으로 확인하세요.

Synology NAS용 `npm run nas:build`는 정적 export가 아니라 동적 Next.js
`standalone` 이미지를 만듭니다. 내부망 기본 배포에서는 설치 시 세션 비밀키를
NAS의 `.env`에 생성하고 서명된 시연 로그인을 활성화합니다. 자세한 절차는
`deploy/synology/README.md`를 따르세요.

## 기술 스택
- Next.js 15 (App Router, TypeScript) · React 19
- better-sqlite3 (동기 임베디드 DB) — 스키마는 마이그레이션 SQL + 초기화 스크립트로 단순 관리
- 생성기: seedrandom(시드 고정) + 자체 분포 샘플러(포아송/로그정규/베타/절단정규/ZIP)
- 설치만 된 UI 라이브러리: tailwindcss, recharts, framer-motion (Phase 3 대시보드용)

## 빠른 시작
```bash
npm install
npm run db:rebuild     # = init → migrate → seed → 공식조직 import → DEMO 인력설계 → validate
KMP_SESSION_SECRET="32자-이상-랜덤-비밀키" npm run dev
# http://localhost:3000 · 로컬의 비밀번호 없는 개발 로그인은 개발 모드에서만 활성
```

## 명령어
| 명령 | 설명 |
|---|---|
| `npm run db:init` | 새 DB에 기준 스키마를 생성 |
| `npm run db:seed` | 가상 데이터 생성 (`--seed=<문자열>`로 시드 변경 가능, 기본 `kmu-perf-2026`) |
| `npm run org:import` | 공식 홈페이지 조직도 원문 330개를 별도 불변 원장에 멱등 수입(기존 가상조직과 자동병합 금지) |
| `npm run demo:staffing` | 공식 원장을 참조해 83개 후보 조직·328명 규모별 가상 인력 미리보기를 멱등 생성(실제 인물 미투영) |
| `npm run db:validate` | 평가·권한·감사·VISION·보상 정합성 전체 검사 → `data/validation-report.txt`, 실패 시 exit 1 |
| `npm run test:strategy-reward` | 보상 구간·동점·대상명부·300/100/0 결정성 검사 |
| `npm run test:official-org` | 빈 DB 001~012·330개 수입·멱등성·검수 보존·원문 불변·alias 제약 검사 |
| `npm run test:demo-staffing` | 빈 DB 001~015·조직분류·2~6명 차등·328명 미리보기·잠금가드·기존 팩트 불변 검사 |
| `npm run db:rebuild` | 초기화·마이그레이션·가상 데이터·공식 조직 원문·전체 검증을 순서대로 재생성 |
| `npm run dev` / `build` / `start` | Next.js 개발/빌드/프로덕션 (UI: 대시보드·성과카드·드릴다운·워크플로·지표투명성 + RBAC 역할전환 시뮬레이터) |

생성 산출물: `data/kmu.db`(약 16MB), `data/validation-report.txt`.

## 디렉터리 구조
```
db/migrations/001_init.sql       # SQLite DDL (차원·지표·파라미터·실적·평가·RBAC·공시)
scripts/
  init-db.ts    seed.ts    validate.ts
src/
  lib/db.ts                      # 앱 런타임 DB 커넥션(WAL, FK on)
  generator/
    rng.ts                       # 시드 RNG + 분포 샘플러
    seedData.ts                  # 파라미터·지표 마스터 시드값(배점·계수·분포)
    loadParams.ts                # param_* → 타입 구조 로더
    content/
      departments.ts             # 학과 50개 + 학과별 주제/저널/교과목 풀
      lexicon.ts                 # 인명·저널·제목·과제명·특허·강의명 조합기
    engine/                      # 생성기·앱 공용 계산 엔진
      score.ts                   # formula_type별 환산(PAPER_SUM·GRANT_SUM·IP_SUM·COUNT_WEIGHT…)
      composite.ts               # 영역 표준화·트랙 가중·종합점수·가점(5종)
      grade.ts                   # 절대컷 + 상대배분 상한 병기
      gate.ts                    # Quality Gate(IF 편수) + Moving Target 판정(현행, V_2024)
    generators/
      core.ts                    # 조직·기간·사이클·인물·계정
      activity.ts                # 실적 이벤트 + 상세(논문/연구비/특허) + 환산
      evaluation.ts              # 집계·공시·캘리브레이션·평가·워크플로
app/                             # Next.js — 데이터 요약 확인 페이지
```

## 데이터 생성 규모 (기본 시드, v1.2)
- 교수 600명(계열그룹 5종·50학과), 직원 100명(25부서, 골격), 5개년(2021~2025)
- fact_activity 33,128건(PAPER 5,389·ART 2,206·OSS 20 등) · fact_indicator_score 49,286
- fact_evaluation 3,000 · dim_moving_target 50 · dim_criteria 8 · DB 16.2MB
- 2025 종합점수 평균 85.8 · 등급 S 57 / A 150 / B 206 / C 159 / D 28
- Quality Gate(V_2024 신임 72명) 충족 18명 · Moving Target 달성률 평균 127% · 1인당 SCI급 0.79건
- 검증 8종 전체 통과 (개인=학과집계, 등급상한, 종합평균 80~90, 논문분포+SCI앵커, 학과-주제정합, 버전라우팅, 게이트, MT)

## 드릴다운 상세 데이터
각 실적 레코드는 클릭 시 실제 실적 수준의 상세를 갖습니다(학과 전공과 정합):
- 논문: 전공 주제 제목(국내지 국문/국제지 영문), 학과별 KCI 저널·계열별 국제 저널, 권·호·페이지,
  발행월, 저자 역할·총 저자수, 공저자 목록, DOI
- 연구비: 과제명·지원기관·프로그램·기간·총액·역할
- 특허/기술이전: 발명 명칭·출원/등록번호·발명자 지분·계약사·수입료
- 강의: 교과목명·분반·수강인원·강의평가

예) 영어영문학과 교수 → `담화 화용론의 영향 요인 분석` / KCI `현대영미어문학`,
`Analysis of Second Language Acquisition` / SCOPUS `Acta Koreana`.
