#!/bin/sh
set -eu

umask 027
data_dir="/app/data"
database="$data_dir/kmu.db"
seed_database="/app/seed-data/kmu.db"
official_org_source="/app/seed-data/kmu-official-org-nodes-20260810.json"

mkdir -p "$data_dir"

if [ ! -s "$database" ]; then
  if [ ! -s "$seed_database" ]; then
    echo "초기 데이터베이스를 찾을 수 없습니다: $seed_database" >&2
    exit 1
  fi

  cp "$seed_database" "$database.initializing"
  mv "$database.initializing" "$database"
  echo "성과관리 초기 데이터베이스를 생성했습니다."
else
  # 기존 볼륨은 마이그레이션 전에 백업본을 남긴다.
  cp "$database" "$data_dir/kmu.$(date +%Y%m%d%H%M%S).bak"
  echo "기존 데이터베이스 백업을 생성했습니다."
fi

# 두 경로 공통으로 마이그레이션을 실행한다(신규 시드 볼륨은 baseline 채택 = no-op).
node /app/scripts/migrate.mjs || { echo "마이그레이션 실패" >&2; exit 1; }

# 신규 시드 DB에는 빌드 중 수입되지만, 기존 볼륨은 012 적용 후 raw 조직원장이 비어 있다.
# 빌드 단계에서 JavaScript로 변환한 같은 멱등 importer를 두 경로 모두에 실행한다.
if [ ! -s "$official_org_source" ]; then
  echo "공식 조직도 원문을 찾을 수 없습니다: $official_org_source" >&2
  exit 1
fi
node /app/scripts/import-official-org.mjs \
  --db="$database" --file="$official_org_source" \
  || { echo "공식 조직원장 수입 실패" >&2; exit 1; }

# 공식 원문을 참조하는 DEMO 인력설계는 기존 100명과 실제 dim/fact를 건드리지 않는
# sidecar다. 신규·기존 볼륨에 같은 결정론적 83개 후보/가상인원 preview를 멱등 생성한다.
node /app/scripts/seed-demo-staffing.mjs --db="$database" \
  || { echo "DEMO 인력설계 초기화 실패" >&2; exit 1; }

chown -R node:node "$data_dir"
chmod 0750 "$data_dir"
chmod 0640 "$database"

exec su-exec node:node "$@"
