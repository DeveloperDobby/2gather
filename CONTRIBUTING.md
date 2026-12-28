# 개발과 기여

버그를 재현할 때는 시험용 계정과 로컬 서버를 사용해 주세요. 민감한 제보는 [보안 안내](SECURITY.md)를 따라 주세요.

## 환경 준비

Python 3.11 이상, Node.js 24, OpenSSL 명령줄 도구가 필요합니다. 아래 명령은 저장소 루트에서 실행합니다. 셸 예시는 macOS와 Linux 기준입니다.

```sh
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install -r pwa/requirements.txt
python3 scripts/build.py
```

브라우저용 소스는 `src/`, Rooms는 `pwa/`, Connect 서버는 `relay/`에 있습니다. `dist/`와 `packages/`는 다시 만들 수 있으므로 수정하거나 커밋하지 마세요.

## 로컬 검사

```sh
node --test tests/*.mjs
python3 tests/javascriptcore_test.py
python3 tests/vault_test.py
python3 tests/managed_test.py
python3 tests/relay_test.py
python3 tests/relay_service_test.py
python3 scripts/prepare_safari.py --bundle-id org.example.twogather --platform ios --check
```

JavaScriptCore가 없으면 해당 검사는 건너뜁니다. Ubuntu 24.04에서 사용하는 패키지는 `libjavascriptcoregtk-4.1-0`입니다. Safari의 `--check`는 파일 구성과 변환 명령만 확인합니다. Apple 서명 절차는 [배포 전 확인 사항](docs/RELEASE.md)을 참고하세요.

브라우저 검사는 FFmpeg와 Playwright를 사용합니다. 브라우저 다운로드와 시스템 패키지 설치가 가능한 별도 환경에서 실행하세요.

```sh
python3 -m pip install playwright==1.62.0
python3 -m playwright install --with-deps chromium webkit
python3 tests/browser.py
python3 tests/mobile_web.py
```

[부하 시험 명령과 기준값](docs/TEST-RESULTS.md) · [기기별 시청 시험](docs/PILOT.md)

## 변경 제출

1. 수정한 기능의 정상 동작과 실패 후 복구를 확인하는 테스트를 추가합니다.
2. 권한, 저장 데이터, 설치 방법을 바꿨으면 관련 문서도 갱신합니다.
3. 파일을 추가하거나 삭제했다면 스테이징한 목록을 검토하고 소스 목록을 갱신합니다. 기존 파일의 내용만 바꾼 경우 이 단계는 생략합니다.

```sh
git status --short
git -c core.quotepath=false ls-files -- . ':(exclude)extension/**' | LC_ALL=C sort > scripts/source-files.txt
git add scripts/source-files.txt
git diff --cached --check
python3 scripts/package_connect.py
```

패키징은 Git이 추적하는 경로와 `scripts/source-files.txt`를 비교합니다. 이전 1.x판의 최상위 `extension/` 폴더는 비교와 배포에서 제외합니다. Git 정보가 없는 소스 ZIP에서도 같은 목록을 사용합니다. 새 파일 유형을 배포할 때는 `scripts/package_connect.py`의 허용 경로와 확장자도 검토하세요. 변경된 파일의 실제 내용은 작업 폴더에서 읽으므로 배포 전에는 커밋과 작업 폴더가 일치해야 합니다.
