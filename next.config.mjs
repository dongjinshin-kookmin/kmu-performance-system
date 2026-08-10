/** @type {import('next').NextConfig} */
import path from "node:path";

// GitHub Pages 정적 배포 분기: GITHUB_PAGES=true 일 때만 static export.
// 로컬 개발(npm run dev)은 쿠키 기반 RBAC를 그대로 사용한다.
const isPages = process.env.GITHUB_PAGES === "true";
// 저장소 경로(https://<user>.github.io/<repo>/) — 필요 시 BASE_PATH로 override
const basePath = isPages ? (process.env.BASE_PATH ?? "/kmu-performance-system") : "";

const nextConfig = {
  // better-sqlite3는 네이티브 모듈 → 서버 컴포넌트에서 external 처리
  serverExternalPackages: ["better-sqlite3"],
  eslint: { ignoreDuringBuilds: true },
  ...(isPages
    ? {
        output: "export",
        basePath,
        assetPrefix: basePath,
        trailingSlash: true,
        images: { unoptimized: true },
        // 클라이언트에서 basePath를 참조할 수 있도록 노출
        env: { NEXT_PUBLIC_BASE_PATH: basePath },
        // Server Actions 는 static export 와 비양립 → export 빌드에서만 `"use server"` 없는
        // 스텁 모듈로 치환한다(빌드타임 모듈 치환). standalone 분기엔 webpack 키가 없어 동적 빌드 무영향.
        //
        // resolve.alias 는 Next 의 JsConfigPathsPlugin(`@/*` 매핑, described-resolve 단계)이
        // webpack AliasPlugin(raw-resolve)보다 먼저 실행돼 발화하지 않는다(실측: server actions 에러 잔존).
        // → NormalModuleReplacementPlugin(NormalModuleFactory.beforeResolve, 리졸버 이전)로 request 를
        //   확정 치환한다. alias 는 무해한 보조로 남겨 둔다.
        webpack: (config, { webpack }) => {
          const actionsStub = path.resolve(process.cwd(), "src/lib/actions.export.ts");
          const authStub = path.resolve(process.cwd(), "src/server/auth/actions.export.ts");
          const adminActionsStub = path.resolve(process.cwd(), "src/lib/admin/actions.export.ts");
          config.resolve.alias = {
            ...config.resolve.alias,
            "@/lib/actions$": actionsStub,
            "@/server/auth/actions$": authStub,
            "@/lib/admin/actions$": adminActionsStub,
          };
          config.plugins.push(
            new webpack.NormalModuleReplacementPlugin(/^@\/lib\/actions$/, actionsStub),
            new webpack.NormalModuleReplacementPlugin(/^@\/server\/auth\/actions$/, authStub),
            new webpack.NormalModuleReplacementPlugin(/^@\/lib\/admin\/actions$/, adminActionsStub),
          );
          return config;
        },
      }
    : {
        // NAS/Docker 배포 시 실행에 필요한 파일만 모은 경량 서버 번들을 생성한다.
        output: "standalone",
      }),
};

export default nextConfig;
