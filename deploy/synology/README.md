# Synology DS916+ 내부망 배포

적용 장비:

- Synology DS916+
- DSM 7.1.1-42962 Update 9
- 메모리 8GB
- DSM 패키지 센터의 **Docker** 패키지
- 내부망 접속 우선

이 구성은 Mac에서 `linux/amd64` 이미지를 완성한 뒤 NAS에서는 이미지를 불러와
실행만 합니다. DS916+에서 소스 빌드를 수행하지 않으므로 설치가 빠르고
`better-sqlite3`의 CPU 아키텍처도 NAS에 맞게 고정됩니다.

NAS 배포는 GitHub Pages와 달리 **동적 Next.js standalone 서버**입니다. 세션·Server
Actions·SQLite 쓰기가 동작하며 `/app/data`만 NAS 볼륨에 영구 보관됩니다. 최초
설치 시 `install.sh`가 저장소나 이미지에 포함되지 않는 64자리 세션 비밀키를
`deploy/.env`에 자동 생성합니다.

## 1. NAS 사전 준비

1. DSM 패키지 센터에서 **Docker**를 설치합니다.
2. 제어판 → 터미널 및 SNMP에서 SSH 서비스를 잠시 활성화합니다.
3. File Station에서 다음 폴더를 만듭니다.

   `/volume2/docker/kmu-performance/deploy`

4. DSM 방화벽을 사용 중이면 내부망에서 TCP `3100` 포트만 허용합니다.

## 2. Mac에서 NAS용 이미지 만들기

Docker Desktop을 실행한 다음 프로젝트 폴더에서 실행합니다.

```bash
npm run nas:build
```

기본값은 내부망 기능시험을 위해 서명된 개발용 로그인 화면을 이미지와 런타임에
모두 활성화합니다. 읽기 전용 또는 외부 공개 준비 이미지에서는 다음처럼 끕니다.

```bash
KMP_NAS_ALLOW_DEV_LOGIN=false npm run nas:build
```

완료되면 다음 폴더가 생성됩니다.

```text
dist/synology-ds916/
├── .env.example
├── README.md
├── docker-compose.yml
├── install.sh
├── nas-build.env
└── kmu-performance-ds916-amd64.tar.gz
```

폴더 안의 파일을 모두 NAS의
`/volume2/docker/kmu-performance/deploy`에 업로드합니다.
배포 묶음에는 실제 `.env`를 포함하지 않습니다. 최초 설치 때만 `install.sh`가
NAS에 `.env`를 생성하며, 업데이트 때 기존 `.env`의 비밀키·포트·데이터 경로를
그대로 보존합니다. Finder에서 `.env.example`이 빠져도 `nas-build.env`를 기준으로
안전한 기본 설정을 생성합니다.

## 3. NAS에서 최초 설치

Mac 터미널에서 NAS에 접속합니다.

```bash
ssh DSM관리자계정@NAS_IP
cd /volume2/docker/kmu-performance/deploy
sudo sh install.sh
```

설치가 끝난 후 내부망의 브라우저에서 접속합니다.

```text
http://NAS_IP:3100/login
```

`인사팀 (hr_team)`으로 로그인한 뒤 `/admin/performance`의 `DEMO 인력설계` 탭에서
공식 raw 330개, 후보 83개, 가상 직원 preview 328명을 확인합니다. 이는 실제 직원
투영이나 운영 평가가 아닌 DEMO DRAFT입니다.

최초 실행 시 `/volume2/docker/kmu-performance/data/kmu.db`가 자동으로 생성됩니다.
컨테이너를 삭제하거나 교체해도 이 폴더의 데이터는 유지됩니다.

## 운영 명령

상태 확인:

```bash
sudo docker ps --filter name=kmu-performance
sudo docker logs --tail 100 kmu-performance
```

재시작:

```bash
sudo docker restart kmu-performance
```

중지 및 시작:

```bash
sudo docker stop kmu-performance
sudo docker start kmu-performance
```

## DB 백업

수동 백업:

```bash
sudo docker exec kmu-performance backup-db
```

백업은 `/volume2/docker/kmu-performance/data/backups`에 저장되며 기본 보존 기간은
30일입니다. DSM 제어판 → 작업 스케줄러에서 매일 다음 명령을 실행하도록 등록하면
자동 백업할 수 있습니다.

```bash
/usr/local/bin/docker exec kmu-performance backup-db
```

NAS에서 `docker` 위치가 다르면 SSH에서 `which docker`로 확인한 경로를 사용합니다.

복원할 때는 먼저 컨테이너를 중지한 뒤 백업 파일을 `kmu.db`로 복사합니다.

```bash
sudo docker stop kmu-performance
sudo cp /volume2/docker/kmu-performance/data/backups/kmu-YYYYMMDD-HHMMSS.db \
  /volume2/docker/kmu-performance/data/kmu.db
sudo rm -f /volume2/docker/kmu-performance/data/kmu.db-wal \
  /volume2/docker/kmu-performance/data/kmu.db-shm
sudo docker start kmu-performance
```

## 버전 업데이트

Mac에서 최신 코드를 받은 뒤 `npm run nas:build`를 다시 실행합니다. 새로 생성된
배포 묶음을 NAS에 덮어쓰되, NAS에 이미 생성된 `deploy/.env`는 삭제하거나
덮어쓰지 않습니다. 배포 묶음 자체에는 `.env`가 없으므로 나머지 파일을 올리고
`sudo sh install.sh`를 실행하면 기존 비밀키·포트·DB를 유지하면서 이미지와
필요한 마이그레이션만 교체됩니다.

## 외부 공개 전 확인사항

현재 NAS 기본값의 비밀번호 없는 계정 선택은 **내부망 기능시험 전용**입니다. 서명
세션을 사용하지만 사용자 본인인증은 아닙니다. 인터넷에 공개하기 전에는
`KMP_NAS_ALLOW_DEV_LOGIN=false`로 이미지를 다시 만들고, 정식 SSO, HTTPS 역방향
프록시(`KMP_COOKIE_SECURE=true`), 접속 기록, 로그인 시도 제한을 먼저 구현해야 합니다.
준비 전에는 공유기 포트 포워딩이나 DSM의 직접 외부 노출을 사용하지 마세요.
