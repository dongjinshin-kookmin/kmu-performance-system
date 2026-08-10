#!/usr/bin/env bash
set -euo pipefail

project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
bundle_dir="$project_root/dist/synology-ds916"
image_name="kmu-performance-system:ds916-amd64"
image_archive="$bundle_dir/kmu-performance-ds916-amd64.tar.gz"
allow_dev_login="${KMP_NAS_ALLOW_DEV_LOGIN:-true}"

case "$allow_dev_login" in
  true|false) ;;
  *)
    echo "KMP_NAS_ALLOW_DEV_LOGIN은 true 또는 false여야 합니다." >&2
    exit 1
    ;;
esac

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker Desktop을 먼저 설치하고 실행해주세요." >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "Docker 엔진에 연결할 수 없습니다. Docker Desktop 실행 상태를 확인해주세요." >&2
  exit 1
fi

if ! docker buildx version >/dev/null 2>&1; then
  echo "Docker Buildx를 사용할 수 없습니다. Docker Desktop을 업데이트해주세요." >&2
  exit 1
fi

mkdir -p "$bundle_dir"
# NAS의 실제 비밀값·포트·볼륨 설정을 덮어쓰는 배포용 .env는 묶음에 넣지 않는다.
# 과거 빌드 산출물이 남아 있으면 이 정확한 파일만 제거한다.
rm -f "$bundle_dir/.env"

docker buildx build \
  --platform linux/amd64 \
  --build-arg "KMP_ALLOW_DEV_LOGIN=$allow_dev_login" \
  --tag "$image_name" \
  --load \
  "$project_root"

docker save "$image_name" | gzip -9 > "$image_archive"

cp "$project_root/deploy/synology/docker-compose.yml" "$bundle_dir/docker-compose.yml"
sed "s/^KMP_ALLOW_DEV_LOGIN=.*/KMP_ALLOW_DEV_LOGIN=$allow_dev_login/" \
  "$project_root/deploy/synology/.env.example" > "$bundle_dir/.env.example"
printf 'KMP_IMAGE_ALLOW_DEV_LOGIN=%s\n' "$allow_dev_login" > "$bundle_dir/nas-build.env"
cp "$project_root/deploy/synology/install.sh" "$bundle_dir/install.sh"
cp "$project_root/deploy/synology/README.md" "$bundle_dir/README.md"
chmod 0755 "$bundle_dir/install.sh"

echo
echo "DS916+ 배포 묶음을 생성했습니다:"
echo "$bundle_dir"
echo "내부망 개발용 로그인: $allow_dev_login"
echo
echo "이 폴더의 파일을 NAS의 /volume2/docker/kmu-performance/deploy 에 업로드하세요."
