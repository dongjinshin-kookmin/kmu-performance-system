#!/bin/sh
set -eu
umask 077

script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$script_dir"

# 이미지 빌드값과 로그인 런타임값을 일치시키기 위한 비밀값 없는 manifest다.
# 다른 빌드의 파일이 섞이는 일을 막기 위해 누락 시 추정하지 않고 설치를 중단한다.
if [ ! -f nas-build.env ]; then
  echo "필수 파일 nas-build.env를 찾을 수 없습니다. 배포 묶음 전체를 다시 업로드해주세요." >&2
  exit 1
fi
# shellcheck disable=SC1091
. "$script_dir/nas-build.env"
image_dev_login="${KMP_IMAGE_ALLOW_DEV_LOGIN:-}"
case "$image_dev_login" in
  true|false) ;;
  *)
    echo "nas-build.env의 KMP_IMAGE_ALLOW_DEV_LOGIN 값이 올바르지 않습니다." >&2
    exit 1
    ;;
esac

if [ "$(id -u)" -ne 0 ]; then
  echo "sudo sh install.sh 명령으로 실행해주세요." >&2
  exit 1
fi

if command -v docker >/dev/null 2>&1; then
  docker_bin="$(command -v docker)"
elif [ -x /var/packages/Docker/target/usr/bin/docker ]; then
  docker_bin="/var/packages/Docker/target/usr/bin/docker"
else
  echo "DSM 패키지 센터에서 Docker를 먼저 설치해주세요." >&2
  exit 1
fi

if [ ! -f .env ]; then
  if [ -f .env.example ]; then
    cp .env.example .env
  else
    cat > .env <<EOF
KMP_HOST_PORT=3100
KMP_DATA_DIR=/volume2/docker/kmu-performance/data
TZ=Asia/Seoul
BACKUP_RETENTION_DAYS=30
KMP_SESSION_SECRET=
KMP_ALLOW_DEV_LOGIN=$image_dev_login
KMP_REQUIRE_AUTH=true
KMP_ALLOW_LEGACY_ROLE_COOKIE=false
KMP_COOKIE_SECURE=false
EOF
    echo ".env 파일이 없어 볼륨 2 기준 기본 설정을 생성했습니다."
  fi
fi

# 구버전 NAS .env는 보존하면서 신규 키만 보충한다. 기존 포트·볼륨·비밀키는
# 절대 배포 묶음의 기본값으로 덮어쓰지 않는다.
ensure_env_key() {
  env_key="$1"
  env_value="$2"
  if ! grep -q "^${env_key}=" .env; then
    printf '%s=%s\n' "$env_key" "$env_value" >> .env
  fi
}
ensure_env_key KMP_SESSION_SECRET ""
ensure_env_key KMP_ALLOW_DEV_LOGIN "$image_dev_login"
ensure_env_key KMP_REQUIRE_AUTH true
ensure_env_key KMP_ALLOW_LEGACY_ROLE_COOKIE false
ensure_env_key KMP_COOKIE_SECURE false

# standalone 서버는 32자 이상의 세션 비밀키 없이는 의도적으로 부팅하지 않는다.
# 비밀키는 이미지/저장소에 넣지 않고 NAS의 deploy/.env에 최초 설치 시 한 번 생성한다.
current_secret="$(sed -n 's/^KMP_SESSION_SECRET=//p' .env | tail -n 1 | tr -d '\r')"
if [ "${#current_secret}" -lt 32 ]; then
  generated_secret="$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')"
  if [ "${#generated_secret}" -ne 64 ]; then
    echo "안전한 세션 비밀키를 생성하지 못했습니다." >&2
    exit 1
  fi

  env_tmp=".env.secret.$$"
  awk -v secret="$generated_secret" '
    BEGIN { replaced=0 }
    /^KMP_SESSION_SECRET=/ {
      if (!replaced) { print "KMP_SESSION_SECRET=" secret; replaced=1 }
      next
    }
    { print }
    END { if (!replaced) print "KMP_SESSION_SECRET=" secret }
  ' .env > "$env_tmp"
  mv "$env_tmp" .env
  echo "NAS 전용 세션 비밀키를 .env에 생성했습니다."
fi
chmod 0600 .env

set -a
. "$script_dir/.env"
set +a

if [ "${#KMP_SESSION_SECRET}" -lt 32 ]; then
  echo "KMP_SESSION_SECRET는 32자 이상이어야 합니다." >&2
  exit 1
fi
case "${KMP_ALLOW_DEV_LOGIN:-}" in
  true|false) ;;
  *)
    echo "KMP_ALLOW_DEV_LOGIN은 true 또는 false여야 합니다." >&2
    exit 1
    ;;
esac
if [ "$KMP_ALLOW_DEV_LOGIN" != "$image_dev_login" ]; then
  echo "이미지 빌드값(KMP_ALLOW_DEV_LOGIN=$image_dev_login)과 NAS .env 값(KMP_ALLOW_DEV_LOGIN=$KMP_ALLOW_DEV_LOGIN)이 다릅니다." >&2
  echo "NAS .env 값을 맞추거나 같은 값으로 이미지를 다시 빌드하세요." >&2
  exit 1
fi

archive="${1:-$script_dir/kmu-performance-ds916-amd64.tar.gz}"
if [ ! -f "$archive" ]; then
  echo "Docker 이미지 파일을 찾을 수 없습니다: $archive" >&2
  exit 1
fi

mkdir -p "${KMP_DATA_DIR:-/volume2/docker/kmu-performance/data}"
gzip -dc "$archive" | "$docker_bin" load

if "$docker_bin" compose version >/dev/null 2>&1; then
  compose() {
    "$docker_bin" compose "$@"
  }
elif command -v docker-compose >/dev/null 2>&1; then
  compose() {
    docker-compose "$@"
  }
elif [ -x /var/packages/Docker/target/usr/bin/docker-compose ]; then
  compose() {
    /var/packages/Docker/target/usr/bin/docker-compose "$@"
  }
else
  echo "docker-compose 명령을 찾을 수 없습니다. DSM Docker 패키지를 업데이트해주세요." >&2
  exit 1
fi

# 같은 태그로 새 이미지를 load하면 구형 Compose가 기존 컨테이너를 up-to-date로
# 오판할 수 있다. 새 image/config/env를 확실히 반영하도록 매 배포마다 재생성한다.
compose -f docker-compose.yml up -d --force-recreate
compose -f docker-compose.yml ps

attempt=0
while [ "$attempt" -lt 45 ]; do
  health="$("$docker_bin" inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' kmu-performance 2>/dev/null || true)"
  case "$health" in
    healthy)
      break
      ;;
    unhealthy|exited|dead)
      echo "컨테이너 상태가 비정상입니다: $health" >&2
      "$docker_bin" logs --tail 100 kmu-performance >&2 || true
      exit 1
      ;;
  esac

  attempt=$((attempt + 1))
  sleep 2
done

if [ "${health:-}" != "healthy" ]; then
  echo "90초 안에 상태 점검이 완료되지 않았습니다." >&2
  "$docker_bin" logs --tail 100 kmu-performance >&2 || true
  exit 1
fi

echo
echo "설치가 완료되었습니다."
echo "컨테이너 상태: healthy"
echo "접속 주소: http://NAS_IP:${KMP_HOST_PORT:-3100}/dashboard"
