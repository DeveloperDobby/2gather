# GitHub 등록과 베타 릴리스

## GitHub 웹에서 수정판 적용

1. 기존 저장소는 먼저 기본 브랜치의 최신 상태를 확인합니다. 수정 ZIP을 풀고 `01-upload` 안의 항목을 저장소 최상위의 **Add file → Upload files**로 드래그합니다. 수정 ZIP에는 바뀐 파일만 들어 있으므로 기존 소스를 유지해 주세요.
2. 경로가 `.github/workflows/release.yml`, `scripts/package_connect.py`, `tests/browser.py`처럼 시작하는지 확인한 뒤 **Commit changes**를 누릅니다. 새 브랜치를 사용했다면 기본 브랜치에 병합합니다. `.github`가 숨겨져 빠졌다면 `START.html`을 열어 워크플로 내용을 복사하고 기존 파일 편집 화면에 붙여 넣습니다.
3. 기존 `extension/` 폴더는 그대로 둬도 됩니다. 1.x판의 전용 폴더로 간주해 베타의 소스와 설치 파일에서 제외합니다. 다른 경로에 누락 또는 예상 밖의 파일이 있으면 빌드를 중단하고 경로를 표시합니다. `02-release` 폴더와 업로드용 ZIP은 저장소에 추가하지 마세요.

## 버튼으로 베타 릴리스 만들기

1. 저장소의 **Actions → Beta checks and release → Run workflow**를 선택합니다. 기본 브랜치를 고릅니다. 워크플로 파일이 기본 브랜치에 들어가 있어야 이 메뉴를 사용할 수 있습니다.
2. **검사 통과 후 기본 브랜치의 실행 커밋을 베타 릴리스로 게시** 옵션을 켜 둔 채 **Run workflow**를 누릅니다. 검사만 하려면 체크를 해제합니다.
3. **Clients and services**와 **Chromium and WebKit**이 모두 통과하면 **Publish prerelease**가 실행됩니다. 기본 브랜치 실행 시 `VERSION`의 값으로 `v3.0.0-beta.1` 태그를 만들고 검사한 커밋을 게시합니다. 태그와 릴리스를 먼저 만들 필요가 없습니다.
4. 작업 요약에 표시되는 링크 또는 **Releases**에서 설치·서버·안내 파일 9개와 `SHA256SUMS.txt`를 확인합니다. GitHub가 자동으로 제공하는 소스 압축 파일은 이 수에 포함하지 않습니다.

일반 `main` 푸시와 PR에서는 검사만 합니다. 수동 실행을 선택하면 새 실행이 시작됩니다. 지난 실패 작업의 **Re-run jobs**는 당시 소스를 다시 검사하므로 수정판을 배포할 때는 최신 기본 브랜치에서 새로 실행하세요.

### 중복 실행과 오류 처리

| 상태 | 처리 방법 |
|---|---|
| 같은 커밋의 태그만 있음 | 해당 태그로 사전 릴리스를 만듭니다. |
| 같은 커밋의 게시된 릴리스가 있음 | 기존 첨부 파일을 비교하고 같은 파일은 유지합니다. 누락된 파일만 추가하고 제목과 설명을 유지합니다. |
| 기존 태그가 다른 커밋을 가리키거나 첨부 파일 내용이 다름 | 기존 버전을 변경하지 않고 중단합니다. 아래 안내에 따라 새 버전을 준비하세요. |
| 같은 태그의 초안이 있음 | 초안을 자동으로 공개하지 않습니다. Releases에서 초안을 확인하세요. |
| 게시가 권한 오류로 실패함 | 게시 작업은 `contents: write`를 요청합니다. 저장소와 조직의 Actions 권한, 태그 생성 규칙, 릴리스 수정 허용 여부를 확인하세요. |
| Chromium의 탐색 검사가 실패함 | 실행 로그의 `FAIL` 단계와 Alice·Bob의 `time`, `seekable`, `ready`, `metrics`, `notice`를 확인하세요. 시험은 두 탭의 영상을 실제로 재생하고 20초 탐색 오차가 0.5초 미만인지 검사합니다. |

[GitHub 수동 실행 안내](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow) · [웹 업로드](https://docs.github.com/ko/repositories/working-with-files/managing-files/adding-a-file-to-a-repository) · [배포 전 점검](RELEASE.md)

## Git으로 새 저장소를 만들 때

아래는 전체 소스가 있는 개발자용 절차입니다. 위에서 웹 업로드를 마쳤다면 이 단계는 생략하세요.


소스 ZIP을 풀고 그 안의 `2gather` 폴더를 엽니다. 이 폴더 안에서 `README.md`, `VERSION`, `.github/workflows/release.yml`이 함께 보여야 합니다. 별도로 받은 릴리스 파일은 소스 폴더 밖에 두세요.

- **새 저장소**를 만들 때는 GitHub에서 빈 저장소를 준비합니다. 이름은 `2gather`를 권장합니다. 권리자와 재배포 조건을 확인하는 동안에는 비공개로 시작할 수 있습니다.
- **기존 저장소**는 먼저 복제한 뒤 별도 브랜치에서 소스 폴더의 내용을 비교하고 필요한 변경만 옮기세요. 기존 이력, 라이선스와 자동화 설정은 유지하고 PR로 병합하세요. 다음 초기화 명령은 새 저장소용입니다.
- GitHub Desktop을 쓰는 경우에도 `.github`, `.gitattributes`와 `.gitignore`가 커밋에 포함됐는지 확인하세요.

### 새 저장소에 Git으로 올리기

터미널에서 압축을 푼 `2gather` 폴더로 이동하고 실행합니다.

```sh
git init -b main
git add .
git status --short
git ls-files .github .gitattributes .gitignore
git diff --cached --check
```

실제 계정 정보, 인증서, 기기 키, 서비스 DB, 빌드 폴더가 목록에 없는지 확인합니다. 아래 `OWNER`를 본인 계정이나 조직 이름으로 바꾸고 저장소 이름도 맞춰 주세요.

```sh
git commit -m "Prepare 2gather v3.0.0-beta.1"
git remote add origin https://github.com/OWNER/2gather.git
git push -u origin main
```

저장소 첫 화면에 README가 표시되고 Actions의 **Beta checks and release**에서 두 검사 작업이 실행되는지 확인하세요. 기본 브랜치에서는 위의 게시 버튼을 사용할 수 있습니다. 아래 게시 절차는 대안이므로 하나만 선택하세요.

## 태그 푸시로 게시

검사 결과와 [.github/RELEASE_NOTES.md](../.github/RELEASE_NOTES.md)를 확인하고 [원본 및 의존성 고지](../THIRD_PARTY_NOTICES.md)를 검토한 다음 실행합니다. 같은 버전이 이미 게시되어 있다면 태그를 덮어쓰지 마세요.

```sh
git status --short
git tag -a v3.0.0-beta.1 -m "2gather v3.0.0-beta.1"
git push origin v3.0.0-beta.1
```

- 태그가 `v`와 `VERSION` 파일의 값을 합친 문자열과 일치해야 합니다.
- 클라이언트·서버 검사와 Chromium·WebKit 화면 검사를 모두 통과한 뒤에 게시 단계로 넘어갑니다.
- 게시 작업은 빌드 결과의 SHA-256을 확인하고 사전 릴리스를 만듭니다. 워크플로의 기본 권한은 읽기이며 게시 작업에만 `contents: write`를 지정했습니다. 조직이나 저장소에서 이 권한을 허용해야 합니다.
- 실패하면 Actions에서 실패한 단계를 확인하세요. 같은 커밋의 일시적 실패는 재실행하고 코드 변경이 필요하면 다음 베타 번호로 다시 준비하세요.

## 파일을 직접 첨부해 게시

자동 게시를 사용하지 않을 때만 선택하세요. 먼저 해당 소스 커밋이 업로드되어 있는지 확인합니다.

1. 별도 릴리스 ZIP을 풀고 `RELEASE_NOTES.md`와 `assets/`를 확인합니다.
2. **Releases → Draft a new release**에서 해당 커밋을 대상으로 `v3.0.0-beta.1` 태그와 `2gather v3.0.0-beta.1` 제목을 지정합니다. 기존 태그를 쓰는 경우 대상 커밋도 확인하세요.
3. 릴리스 설명에 `RELEASE_NOTES.md` 내용을 붙여 넣습니다. `assets/` 안의 배포 파일 9개와 `SHA256SUMS.txt`를 개별 첨부하고 **Pre-release**로 표시합니다.
4. 첨부 파일, 설명, 공개 범위를 확인하고 게시합니다. 자동 게시가 이미 완료됐으면 이 과정은 생략하세요.

## 소스에서 배포 파일 재생성

[개발과 검사 안내](../CONTRIBUTING.md)에 따라 테스트를 통과한 뒤 루트에서 실행하세요.

```sh
python3 scripts/build.py
python3 scripts/package_connect.py --github
(cd packages && sha256sum --check SHA256SUMS.txt)
```

macOS에서는 마지막 줄 대신 `(cd packages && shasum -a 256 -c SHA256SUMS.txt)`를 쓸 수 있습니다. 직접 받은 배포 파일을 확인할 때는 `packages`를 `assets`로 바꿉니다.

| 위치 | 용도 |
|---|---|
| `dist/` | 브라우저에서 바로 시험할 확장 폴더, 사용자 스크립트, 측정 도구 |
| `packages/` | 현재 버전의 개별 릴리스 파일과 SHA-256 목록 |
| `out/2gather-github-v3.0.0-beta.1.zip` | Git 기록, 빌드 출력과 운영 데이터가 없는 소스 |
| `out/2gather-release-assets-v3.0.0-beta.1.zip` | 수동 업로드용 설명과 첨부 파일 묶음 |

릴리스 묶음은 생성 시 지정한 파일만 포함합니다. 기존 `packages/`에 이전 버전이 남아 있어도 직접 업로드하는 파일은 현재 버전의 체크섬 목록을 기준으로 고르세요.

## 다음 베타를 준비할 때

`VERSION`, `scripts/build.py`의 브라우저별 숫자 버전, 릴리스 설명과 변경 내역, 문서의 파일 이름을 함께 갱신하세요. 현재 Chromium과 Connect는 `3.0.0.100`, Safari는 `3.0.100`입니다. RC나 정식 버전으로 전환할 때는 베타 전용 버전 검사와 사전 릴리스 옵션을 검토하세요.
