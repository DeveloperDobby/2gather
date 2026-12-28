# GitHub 등록과 베타 릴리스

## 웹 브라우저로 올리기

GitHub 웹 업로드용 ZIP을 쓰는 경우 다음 순서로 진행합니다. 터미널을 사용할 필요가 없습니다.

1. ZIP을 완전히 풀고 `START.html`을 엽니다. [GitHub 새 저장소](https://github.com/new)에서 빈 저장소를 만듭니다. 기존 저장소는 새 브랜치에 먼저 반영하고 변경 사항을 검토하세요.
2. 저장소의 **uploading an existing file** 또는 **Add file → Upload files**를 선택합니다. `01-upload` 폴더를 열고 안에 있는 파일과 폴더를 모두 선택해 놓습니다. 업로드 경로가 `README.md`, `src/main.js`처럼 시작하는지 확인하세요.
3. `.github` 폴더와 `.gitignore`, `.gitattributes`를 포함하여 총 91개입니다. 숨김 파일이 빠지면 `START.html`에서 경로와 내용을 복사해 **Add file → Create new file**로 추가하세요. 워크플로는 마지막에 등록합니다.
4. **Commit changes**를 누르고 저장소 첫 화면에 README와 `src`, `docs` 등이 보이는지 확인합니다. **Code → Download ZIP**으로 받은 소스 ZIP을 `START.html`에서 선택하면 빠진 파일과 내용이 다른 파일을 확인할 수 있습니다.
5. 설치 파일도 제공할 때는 [검증 범위](TEST-RESULTS.md)와 [라이선스 관련 사항](../THIRD_PARTY_NOTICES.md)을 검토하고 **Releases → Draft a new release**에서 `v3.0.0-beta.1` 태그를 선택하거나 만듭니다. `02-release` 안의 파일 10개를 첨부하고 **Pre-release**를 선택하세요. 설명은 `START.html`에서 복사할 수 있습니다. 같은 태그의 릴리스가 이미 있으면 게시 작업은 파일을 그대로 둡니다.

[GitHub 웹 업로드 안내](https://docs.github.com/ko/repositories/working-with-files/managing-files/adding-a-file-to-a-repository) · [릴리스 관리](https://docs.github.com/ko/repositories/releasing-projects-on-github/managing-releases-in-a-repository)

## Git으로 올리거나 자동 배포할 때

아래 내용은 별도 소스 ZIP과 릴리스 ZIP을 사용하거나 소스에서 직접 빌드할 때의 절차입니다. 위에서 웹 등록을 끝냈으면 이 과정을 다시 실행할 필요가 없습니다.

### 1. 처음 한 번 저장소에 올리기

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

저장소 첫 화면에 README가 표시되고 Actions의 **Beta checks and release**에서 두 검사 작업이 실행되는지 확인하세요. `main` 푸시, PR, 수동 실행은 릴리스를 게시하지 않습니다. 실제 게시에는 아래 두 방식 중 하나만 사용하세요.

## 2A. 태그로 자동 게시

검사 결과와 [.github/RELEASE_NOTES.md](../.github/RELEASE_NOTES.md)를 확인하고 [원본 및 의존성 고지](../THIRD_PARTY_NOTICES.md)를 검토한 다음 실행합니다. 같은 버전이 이미 게시되어 있다면 태그를 덮어쓰지 마세요.

```sh
git status --short
git tag -a v3.0.0-beta.1 -m "2gather v3.0.0-beta.1"
git push origin v3.0.0-beta.1
```

- 태그가 `v`와 `VERSION` 파일의 값을 합친 문자열과 일치해야 합니다.
- 클라이언트·서버 검사와 Chromium·WebKit 화면 검사를 모두 통과한 태그 푸시만 게시 단계로 넘어갑니다.
- 게시 작업은 빌드 결과의 SHA-256을 확인하고 사전 릴리스를 만듭니다. 워크플로의 기본 권한은 읽기이며 게시 작업에만 `contents: write`를 지정했습니다. 조직이나 저장소에서 이 권한을 허용해야 합니다.
- 실패하면 Actions에서 실패한 단계를 확인하세요. 같은 커밋의 일시적 실패는 재실행하고 코드 변경이 필요하면 다음 베타 번호로 다시 준비하세요.

## 2B. 파일을 직접 첨부해 게시

자동 게시를 사용하지 않을 때만 선택하세요. 먼저 해당 소스 커밋이 업로드되어 있는지 확인합니다.

1. 별도 릴리스 ZIP을 풀고 `RELEASE_NOTES.md`와 `assets/`를 확인합니다.
2. **Releases → Draft a new release**에서 해당 커밋을 대상으로 `v3.0.0-beta.1` 태그와 `2gather v3.0.0-beta.1` 제목을 지정합니다. 기존 태그를 쓰는 경우 대상 커밋도 확인하세요.
3. 릴리스 설명에 `RELEASE_NOTES.md` 내용을 붙여 넣습니다. `assets/` 안의 배포 파일 9개와 `SHA256SUMS.txt`를 개별 첨부하고 **Pre-release**로 표시합니다.
4. 첨부 파일, 설명, 공개 범위를 확인하고 게시합니다. 자동 게시가 이미 완료됐으면 이 과정은 생략하세요.

## 3. 소스에서 배포 파일 재생성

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
