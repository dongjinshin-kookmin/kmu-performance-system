# syntax=docker/dockerfile:1.7

# DS916+의 x86-64 환경과 구형 Synology 커널을 고려해 musl 기반 이미지를 사용한다.
ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-alpine AS dependencies
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci

FROM dependencies AS builder
WORKDIR /app
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# /login 은 standalone에서도 빌드 타임 정적 페이지다. 내부망 시연 로그인 사용 여부를
# 빌드 결과와 런타임에서 동일하게 맞추기 위해 비밀값이 아닌 boolean만 build arg로 받는다.
ARG KMP_ALLOW_DEV_LOGIN=false
ENV KMP_ALLOW_DEV_LOGIN=${KMP_ALLOW_DEV_LOGIN}
# 생성 DB는 저장소에 포함하지 않는다. 이미지 빌드 때 재현한 뒤 정적 페이지와
# NAS 최초 실행용 seed DB에 동일한 데이터를 사용한다.
RUN npm run db:rebuild && npm run build
# 운영 이미지에 dev dependency(tsx)를 넣지 않고도 기존 DB 볼륨을 업그레이드하도록
# 멱등 조직원장 importer의 TypeScript type만 빌드 단계에서 제거한다.
RUN ./node_modules/.bin/esbuild scripts/import-official-org.ts \
    --bundle --platform=node --format=esm --packages=external \
    --outfile=/tmp/import-official-org.mjs
RUN ./node_modules/.bin/esbuild scripts/seed-demo-staffing.ts \
    --bundle --platform=node --format=esm --packages=external \
    --outfile=/tmp/seed-demo-staffing.mjs

FROM node:${NODE_VERSION}-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000

RUN apk add --no-cache libstdc++ sqlite tini su-exec \
    && mkdir -p /app/data /app/seed-data \
    && chown -R node:node /app

COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
COPY --from=builder --chown=node:node /app/data/kmu.db /app/seed-data/kmu.db
COPY --from=builder --chown=node:node /app/data/kmu-official-org-nodes-20260810.json /app/seed-data/kmu-official-org-nodes-20260810.json
COPY --from=builder --chown=node:node /app/scripts/migrate.mjs /app/scripts/migrate.mjs
COPY --from=builder --chown=node:node /tmp/import-official-org.mjs /app/scripts/import-official-org.mjs
COPY --from=builder --chown=node:node /tmp/seed-demo-staffing.mjs /app/scripts/seed-demo-staffing.mjs
COPY --from=builder --chown=node:node /app/db/migrations /app/db/migrations
COPY --chown=root:root deploy/synology/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY --chown=root:root deploy/synology/backup-db.sh /usr/local/bin/backup-db
RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh /usr/local/bin/backup-db

EXPOSE 3000
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "server.js"]
