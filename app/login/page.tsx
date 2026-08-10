import type { Metadata } from "next";
import Link from "next/link";
import { DevLoginProvider } from "@/server/auth/provider";
import { loginAs } from "@/server/auth/actions";
import { isDevLoginEnabled } from "@/server/auth/dev-access";
import { IS_EXPORT } from "@/lib/runtime";

// 정적 export(output:'export')는 route segment config 를 정적 분석하므로 계산식(삼항)을 쓸 수 없다
// (Next 15.5: "Unsupported node type ConditionalExpression" → 빌드 실패). 따라서 무조건 force-static.
// export: 아래 IS_EXPORT 조기반환이 동적 API(쿠키/세션)를 전혀 쓰지 않아 정적 생성 가능.
// standalone: 로그인 렌더가 쿠키/헤더 등 동적 API 를 쓰지 않고(빌드-세이프 DB 조회 + server action 폼 참조뿐),
//   force-static 로 사전 생성돼도 후보 목록은 시드 고정 DB 파생이라 불변이고 loginAs 액션은 런타임에 정상 동작한다.
export const dynamic = "force-static";

export const metadata: Metadata = { title: "로그인 · 국민대 직원 성과관리시스템" };

/** 정적 export 전용 안내 — server action/DB 조회 없이 순수 정적 JSX 로만 렌더. */
function ExportLoginNotice() {
  return (
    <main
      className="wrap"
      style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: "72vh", padding: "3rem 0" }}
    >
      <div className="panel" style={{ width: "min(560px, 100%)", padding: "clamp(1.5rem, 4vw, 2.75rem)" }}>
        <div className="eyebrow" style={{ color: "var(--accent)" }}>공개 데모(비식별) · 정적 배포</div>
        <h1 style={{ fontSize: "1.6rem", fontWeight: 750, letterSpacing: "-0.02em", margin: "0.4rem 0 0.5rem" }}>
          로그인이 필요 없습니다
        </h1>
        <p style={{ color: "var(--text-2)", fontSize: "0.9rem", lineHeight: 1.6, margin: "0 0 1.6rem" }}>
          이 사이트는 서버 없는 정적 데모입니다. 계정 로그인·역할 전환·쓰기 기능은 비활성화되어 있으며,
          공개 데모(비식별) 권한으로 직원 성과 화면을 열람할 수 있습니다. 역할 전환·쓰기 등 전체 기능은
          로컬 실행에서 확인하세요.
        </p>
        <Link
          href="/units"
          className="mono"
          style={{
            display: "inline-flex", alignItems: "center", gap: 8, minHeight: 48, padding: "0.7rem 1.2rem",
            background: "var(--surface-2)", border: "1px solid var(--border-strong)", borderRadius: 13,
            color: "var(--text)", fontSize: "0.9rem", fontWeight: 700, textDecoration: "none",
            boxShadow: "var(--shadow-sm)",
          }}
        >
          직원 성과 대시보드로 이동 <span aria-hidden="true">→</span>
        </Link>
      </div>
    </main>
  );
}

/** 운영 배포에서는 비밀번호 없는 계정 선택 화면 자체를 노출하지 않는다. */
function DisabledDevLoginNotice() {
  return (
    <main
      className="wrap"
      style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: "72vh", padding: "3rem 0" }}
    >
      <div className="panel" style={{ width: "min(560px, 100%)", padding: "clamp(1.5rem, 4vw, 2.75rem)" }}>
        <div className="eyebrow" style={{ color: "var(--accent)" }}>직원 성과관리시스템</div>
        <h1 style={{ fontSize: "1.6rem", fontWeight: 750, letterSpacing: "-0.02em", margin: "0.4rem 0 0.5rem" }}>
          개발용 로그인이 비활성화되어 있습니다
        </h1>
        <p style={{ color: "var(--text-2)", fontSize: "0.9rem", lineHeight: 1.6, margin: 0 }}>
          비밀번호 없는 계정 선택은 로컬 개발 환경에서만 제공됩니다. 운영 계정 로그인은 시스템 관리자에게 문의하세요.
        </p>
      </div>
    </main>
  );
}

export default function LoginPage() {
  // 정적 export: DB 조회·server action 폼 없이 안내만 렌더(동적 API 미사용 → 정적 생성 가능).
  if (IS_EXPORT) return <ExportLoginNotice />;
  // 운영 기본값: 후보 DB 조회도, loginAs server action 폼도 HTML에 포함하지 않는다.
  if (!isDevLoginEnabled()) return <DisabledDevLoginNotice />;

  const candidates = DevLoginProvider.listLoginCandidates();

  return (
    <main
      className="wrap"
      style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: "72vh", padding: "3rem 0" }}
    >
      <div className="panel" style={{ width: "min(560px, 100%)", padding: "clamp(1.5rem, 4vw, 2.75rem)" }}>
        <div className="eyebrow" style={{ color: "var(--accent)" }}>직원 평가 · 개발용 로그인</div>
        <h1 style={{ fontSize: "1.6rem", fontWeight: 750, letterSpacing: "-0.02em", margin: "0.4rem 0 0.5rem" }}>
          계정 선택
        </h1>
        <p style={{ color: "var(--text-2)", fontSize: "0.9rem", lineHeight: 1.6, margin: "0 0 1.6rem" }}>
          비밀번호 없이 대표 계정으로 로그인합니다. 인사팀 계정으로 로그인하면 감사 기록이 남는 대리보기(대리 열람)를
          사용할 수 있습니다.
        </p>

        <div style={{ display: "grid", gap: 10 }}>
          {candidates.map((c) => (
            <form key={c.userId} action={loginAs.bind(null, c.userId)}>
              <button
                type="submit"
                style={{
                  width: "100%",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  minHeight: 54,
                  padding: "0.75rem 1rem",
                  textAlign: "left",
                  background: "var(--surface-2)",
                  border: "1px solid var(--border-strong)",
                  borderRadius: 13,
                  color: "var(--text)",
                  fontSize: "0.92rem",
                  fontWeight: 600,
                  cursor: "pointer",
                  boxShadow: "var(--shadow-sm)",
                }}
              >
                <span>{c.label}</span>
                <span className="mono" aria-hidden="true" style={{ color: "var(--muted)", fontSize: "1.1rem" }}>
                  →
                </span>
              </button>
            </form>
          ))}
        </div>

        <p className="mono" style={{ color: "var(--muted)", fontSize: "0.7rem", lineHeight: 1.55, marginTop: "1.6rem" }}>
          로그인 시 app_session 생성 및 LOGIN 감사 이벤트가 기록됩니다. 대리보기·로그아웃은 좌측 사이드바에서
          이어집니다.
        </p>
      </div>
    </main>
  );
}
