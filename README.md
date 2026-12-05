# VidKeep

웹 페이지에서 재생되는 **DRM 없는** 영상(HLS, DASH, 일반 MP4/WebM 등)을 자동으로 찾아 저장하는 Chrome·Firefox 확장 프로그램입니다.
컴패니언 앱(별도 설치 프로그램) 없이 브라우저 안에서 내려받기, 복호화(AES-128), 영상·음성 병합까지 처리합니다.

> 저작권자가 허락했거나 내려받을 권리가 있는 영상에만 쓰세요. DRM(Widevine, PlayReady, FairPlay, SAMPLE-AES 등)이 걸린 영상은 감지해도 받지 않고 이유를 보여 줍니다. YouTube는 이용약관 때문에 지원하지 않습니다.

## 설치

```bash
npm install
npm run build        # dist/chrome (MV3), dist/firefox (MV2)
```

### Chrome / Edge / Whale
1. `chrome://extensions` → 오른쪽 위 **개발자 모드** 켜기
2. **압축해제된 확장 프로그램을 로드합니다** → `dist/chrome` 폴더 선택

### Firefox
- **임시 설치(바로 시험):** `about:debugging#/runtime/this-firefox` → **임시 부가 기능 로드** → `dist/firefox/manifest.json` 선택. Firefox를 끄면 사라집니다.
- **명령으로 실행:** `npm run run:firefox` (깨끗한 임시 프로필로 Firefox가 뜹니다)
- **영구 설치(서명):** 일반 Firefox는 Mozilla가 서명한 부가 기능만 영구 설치됩니다.
  1. https://addons.mozilla.org/developers/addon/api/key/ 에 로그인해 API 키(JWT issuer, JWT secret)를 발급합니다.
  2. `%USERPROFILE%\.vidkeep-amo.json`에 `{"key": "user:…", "secret": "…"}`로 저장합니다 (또는 환경 변수 `WEB_EXT_API_KEY`, `WEB_EXT_API_SECRET`).
  3. `npm run sign:firefox` → AMO에 비공개(unlisted)로 올라가 자동 검사 후 `release/*.xpi`가 생깁니다. 스토어 목록에는 공개되지 않습니다.
  4. 받은 `.xpi`를 Firefox 창에 끌어다 놓아 설치합니다.
  버전을 올릴 때마다(같은 버전은 다시 서명 불가) `package.json`의 `version`을 올리세요. Firefox 142 이상이 필요합니다.

## 사용법
1. 영상이 있는 페이지를 열고 영상을 재생합니다.
2. 툴바의 VidKeep 아이콘에 찾은 영상 수가 표시됩니다. 아이콘을 누르면 목록이 열립니다.
3. 화질을 고르고 **다운로드**를 누릅니다. 음성만 필요하면 **음성만**(M4A)을 누릅니다.
4. 생방송(라이브)은 **녹화**로 시작하고 **녹화 끝내기**로 멈춥니다.
5. **대기열:** 여러 영상을 한 번에 받으려면 **＋ 대기열**을 누릅니다(담긴 영상은 **대기열 ✓**로 바뀌고, 다시 누르면 빠집니다). 다른 탭이나 사이트의 영상도 함께 담깁니다. 아래 막대나 **대기열** 탭에서 순서·화질을 고친 뒤 **모두 받기**를 누르면 차례로 받습니다(동시 다운로드 수 설정을 따름). 대기열은 브라우저를 다시 켜도 남습니다. 개인용 빌드는 저장 폴더를 한 번만 고르고, 같은 이름이 있으면 번호를 붙입니다. 공개 빌드는 브라우저 다운로드로 저장하므로, 브라우저의 "다운로드 전에 각 파일의 저장 위치 확인"이 켜져 있으면 파일마다 브라우저 저장 창이 뜹니다.
6. 화면 위쪽 탭: **찾은 영상 · 다운로드 · 대기열**. 다운로드 탭에서 기록을 검색하고 상태(진행 중/완료/실패)로 거르거나 정렬할 수 있습니다. 각 항목에 썸네일, 진행률(받은 용량/전체, 속도, 남은 시간), 저장 폴더가 보이고, 제목 줄의 ✕로 취소하거나 기록을 지웁니다.
7. 사이드 패널 버튼을 누르면 창 옆에 목록을 계속 띄워 둘 수 있습니다.

파일은 기본 다운로드 폴더 아래 `VidKeep` 폴더에 저장됩니다. 설정(톱니바퀴)에서 동시 다운로드 수, 조각 병렬 수, 저장 형식(MP4/MKV), 하위 폴더, 최소 크기, 페이지 응답 검사, 선호 음성 언어를 바꿀 수 있습니다.

## 지원 범위

| 종류 | 처리 |
|---|---|
| HLS (MPEG-TS) | 조각 병렬 받기 → mux.js로 fMP4 변환 → libav로 MP4 저장 |
| HLS (fMP4, 분리 음성) | 영상·음성 트랙 따로 받기 → libav로 병합 |
| HLS AES-128 | 키를 받아 WebCrypto로 복호화 |
| DASH (SegmentTemplate/List/Base) | 영상·음성 트랙 받기 → 병합 |
| MP4/WebM/MP3 등 단일 파일 | 브라우저 다운로드 또는 Referer가 필요한 경우 엔진에서 이어받기 |
| 숨은 매니페스트 | 페이지가 fetch/XHR로 받은 응답에서 `#EXTM3U`, `<MPD` 검사 |
| DRM | 감지만 하고 차단(이유 표시) |

알려진 한계: 라이브 DASH는 받지 않습니다. 매우 긴 영상은 브라우저 저장소(OPFS) 여유 공간이 필요합니다. 로그인·토큰이 필요한 사이트는 페이지를 연 상태에서 받아야 합니다.

## 개인용 빌드: 한 번에 설치 (배포 압축 파일)

GitHub 릴리스의 `VidKeep-<버전>.zip` 하나만 받아 풀고 **`설치.cmd`**를 더블클릭하면 됩니다. 업데이트도 새 압축 파일의 `설치.cmd`를 다시 실행하면 됩니다.

```
VidKeep-<버전>\
  설치.cmd  제거.cmd  사용법.txt
  files\companion\  컴패니언 + MCP 서버 + 설치 프로그램(setup.mjs)
  files\chrome\     Chrome·Edge·Brave용 확장 폴더
  files\firefox\    서명된 Firefox .xpi
```

설치 프로그램(`companion/setup.mjs`)이 하는 일. 먼저 계획을 보여 주고 확인을 받습니다:

| 대상 | 없을 때 | 있을 때 |
|---|---|---|
| yt-dlp | winget 설치 | 항상 최신으로 (자체 업데이트 → 안 되면 winget) |
| ffmpeg | winget 설치 | 그대로 (병합에만 써서 버전 영향 적음) |
| deno | winget 설치 | 최신으로 (winget 관리면 winget, 아니면 `deno upgrade`) |
| Node.js | `설치.cmd`가 winget으로 설치 (물어봄) | 18 미만일 때만 올림 |
| 컴패니언·확장 파일 | `%LOCALAPPDATA%\VidKeep\app`에 복사·등록 | 덮어쓰기 (압축을 푼 폴더는 지워도 됨) |
| Claude Code / Claude Desktop | MCP 서버 등록 | 경로가 다르면 고침 |
| 브라우저 | Chrome 확장 관리 페이지·Firefox 설치 창을 열고 폴더 경로를 클립보드에 복사 | 브라우저를 다시 켜면 새 버전. 다른 폴더에서 불러온 VidKeep이 있으면(Chrome·Brave·Brave Origin·Edge 프로필을 읽어 확인) 설치 폴더로 바꾸도록 안내 |

- 업데이트 하나가 실패해도 멈추지 않고 끝에 실패 항목만 알려 줍니다. 같은 파일을 다시 실행해도 됩니다.
- Chrome은 웹 스토어 밖 확장을 자동 설치할 수 없어 "개발자 모드 → 압축해제된 확장 프로그램 로드"는 직접 해야 합니다(처음 한 번). Firefox도 "추가" 버튼은 직접 누릅니다.
- 제거: `제거.cmd` (압축 폴더 또는 `%LOCALAPPDATA%\VidKeep\app` 안). 도구(yt-dlp 등)는 지우지 않습니다.
- 옵션(시험용): `node companion/setup.mjs --dry-run`(계획만), `--yes`, `--skip-tools`, `--no-mcp`, `--no-browser`, `--no-register`, `--dest <폴더>`.
- 배포 파일 만들기: `npm run build:personal` → `npm run sign:personal` → `npm run bundle` → `release/VidKeep-<버전>.zip`.

## 개인용 빌드: 유튜브 (컴패니언 + yt-dlp)

공개 빌드에는 유튜브가 없습니다. 개인용 빌드(`npm run build:personal` → `dist-personal/`)는 이 PC의 yt-dlp를 컴패니언으로 연결해 유튜브를 받습니다. 원본 Video DownloadHelper의 컴패니언 앱과 같은 구조(브라우저 네이티브 메시징)입니다.

1. yt-dlp, ffmpeg, deno, Node.js가 설치돼 있어야 합니다 (`winget install yt-dlp.yt-dlp Gyan.FFmpeg DenoLand.Deno`).
2. `companion\install.cmd`를 더블클릭합니다. 현재 사용자 레지스트리(HKCU)에 Chrome·Brave·Brave Origin·Edge·Firefox용 등록만 하고 관리자 권한은 쓰지 않습니다. 해제: `npm run companion:uninstall`.
3. 브라우저를 완전히 껐다 켭니다.
4. 유튜브 영상(일반·Shorts·youtu.be·뮤직)을 열면 VidKeep 목록에 화질이 나옵니다. 받은 파일은 `다운로드\VidKeep`에 바로 저장됩니다.

- 개인용 Chrome/Brave 빌드는 manifest `key`로 확장 ID가 고정됩니다(`companion/chrome-key.pub.b64`). 컴패니언은 이 ID와 Firefox ID(`vidkeep@local.dev`)의 연결만 허용합니다.
- **저장 위치 먼저 고르기:** 설정의 "다운로드 전에 저장 위치 묻기"를 켜면 **다운로드**를 누르는 순간 컴패니언이 Windows 저장 창을 띄웁니다. 고른 위치에 바로 받습니다. 유튜브가 아닌 영상은 확장 프로그램이 받아 변환한 뒤 컴패니언이 고른 위치에 직접 씁니다. 브라우저 다운로드를 거치지 않으므로, 브라우저 자체 설정 "다운로드 전에 각 파일의 저장 위치 확인"(Brave는 기본으로 켜져 있음)이 켜져 있어도 창은 한 번만 뜹니다. 컴패니언이 없으면 예전처럼 다 받은 뒤 브라우저 저장 창이 뜹니다.
- 컴패니언은 유튜브 주소만 받고, 다운로드 폴더 밖의 파일은 열지 않습니다(저장 창에서 직접 고른 위치는 예외). "열기"는 영상·음성 형식만 기본 앱으로 열고(cmd를 거치지 않음), 실행 파일 등은 거부합니다. 기록: `%TEMP%\vidkeep-companion.log` (주소의 `?` 뒤는 가려서 기록, 1MB가 넘으면 `.old`로 넘김).
- **yt-dlp 자동 업데이트:** 컴패니언과 MCP 서버가 하루 한 번(실패하면 6시간 뒤), 받는 작업이 없을 때 yt-dlp를 최신으로 올립니다(`yt-dlp -U`, 안 되면 `winget upgrade`). 기록: `%LOCALAPPDATA%\VidKeep\ytdlp-update.json`. 끄려면 환경 변수 `VIDKEEP_NO_AUTOUPDATE=1`.
- 유튜브가 막히면 `설치.cmd`를 다시 실행하거나 `winget upgrade yt-dlp.yt-dlp`로 yt-dlp를 올리면 대부분 해결됩니다. 생방송 녹화와 DRM 영상(유료 영화 등)은 지원하지 않습니다.
- 유튜브 이용약관은 제공된 기능 밖의 다운로드를 금지합니다. 본인 영상이나 권리가 있는 영상에 쓰세요.

## 개인용 빌드: AI 연결 (MCP)

Claude Code, Claude Desktop 같은 AI 도구가 VidKeep을 직접 쓰게 할 수 있습니다. MCP(Model Context Protocol, AI 도구가 외부 프로그램을 쓰는 표준 방식) 서버 `companion/mcp.mjs`는 설치할 패키지 없이 Node만으로 돌아갑니다.

1. 위의 컴패니언 설치를 먼저 합니다.
2. 브라우저의 VidKeep 설정(톱니바퀴) → **AI 연결 (MCP)** → "AI 도구가 VidKeep을 쓰도록 허용"을 켭니다. 기본은 꺼져 있습니다. 켜면 등록 명령이 함께 보이고 **복사** 버튼으로 복사할 수 있습니다.
3. AI 도구에 한 번만 등록합니다.
   - Claude Code: `claude mcp add --scope user vidkeep -- node "<이 폴더>\companion\mcp.mjs"`
   - Claude Desktop 등: 설정 파일의 `mcpServers`에 `{"vidkeep": {"command": "node", "args": ["<이 폴더>\\companion\\mcp.mjs"]}}`
4. AI에게 "지금 보고 있는 탭의 영상을 720p로 받아 줘", "이 유튜브 주소를 음성만 받아 줘"처럼 부탁합니다.

도구 25개:

| 묶음 | 도구 |
|---|---|
| 상태 | `vidkeep_status` |
| 찾은 영상 (브라우저) | `list_tabs`, `list_media`, `download_media`, `stop_recording`, `rescan_tab` |
| 대기열 (브라우저) | `queue_list`, `queue_add`, `queue_remove`, `queue_move`, `queue_set_variant`, `queue_clear`, `queue_start` |
| 다운로드 (브라우저) | `list_jobs`, `get_job`, `cancel_job`, `retry_job`, `remove_job`, `clear_finished` |
| 설정 (브라우저) | `get_settings`, `set_settings` (하위 폴더, 형식, 동시 다운로드 수 등. 저장 위치 묻기와 AI 연결 자체는 사용자만 바꿈) |
| 브라우저 없이 | `url_info`, `url_download`, `url_jobs`, `url_cancel` (이 PC의 yt-dlp로 바로 받음. 브라우저가 꺼져 있어도 됨) |

- **구조:** AI 도구 → `mcp.mjs` → 로컬 통로(`\\.\pipe\vidkeep-mcp-<사용자>`, 비밀 토큰 확인) → 컴패니언 → 브라우저 확장. 토큰은 `%LOCALAPPDATA%\VidKeep\mcp-token`에 있습니다.
- AI가 시작한 다운로드는 저장 창을 띄우지 않고 `다운로드\<하위 폴더>`에 받으며, 다운로드 탭에 **AI** 표시가 붙습니다. 브라우저 자체 설정 "다운로드 전에 각 파일의 저장 위치 확인"이 켜져 있으면 브라우저 창은 뜰 수 있습니다.
- 브라우저 연동 도구는 브라우저가 켜져 있고 AI 연결이 켜져 있을 때만 됩니다. 브라우저 여러 개에서 켜면 먼저 켠 쪽이 연결을 맡습니다.
- 브라우저 없이 받기(`url_download`)는 그 AI 세션이 끝나면 멈춥니다. 받던 `.part` 파일은 남아 다음에 이어받을 수 있습니다. 로그인이 필요한 사이트는 `cookiesFromBrowser`(예: `firefox`)를 줄 수 있지만, Chrome 계열은 브라우저가 켜져 있으면 쿠키를 읽지 못할 수 있습니다.
- DRM 영상은 어느 쪽으로도 받을 수 없습니다. 받을 권리가 있는 영상에만 쓰세요.
- **안전장치:** `url_download`의 `folder`는 사용자 폴더 아래, 사용자 TEMP, C: 이외 드라이브만 허용합니다(Windows·Program Files·AppData·시작프로그램 폴더는 거부). `cookiesFromBrowser`는 브라우저 이름(firefox, chrome, edge, brave 등)만 받습니다. 백그라운드는 다운로드·열기 같은 `ui.*` 요청을 확장 자체 페이지에서만 받고 웹 페이지 쪽에서 온 것은 거부합니다.

## 개발

```bash
npm run typecheck          # TypeScript 검사
npm run lint:firefox       # Firefox 부가 기능 검사 (web-ext lint)
npm run test:e2e:chrome    # Playwright Chromium 종단 간 테스트 9개
npm run test:e2e:firefox   # 설치된 Firefox(헤드리스, 임시 프로필) 종단 간 테스트 9개
npm run test:e2e:mcp       # AI 연결(MCP) 종단 간 테스트 (개인용 빌드, 컴패니언 등록 필요)
npm run package            # release/ 아래 Chrome·Firefox zip 생성
```

테스트는 `test/make-media.mjs`가 만든 시험 영상을 `test/server.mjs`(Referer 없으면 403)로 제공하고, 받은 파일을 ffprobe·ffmpeg로 디코딩해 오류가 없는지 확인합니다. ffmpeg가 PATH에 있어야 합니다.

구조:
- `src/background` 감지(webRequest·DOM·페이지 응답), 대기열, 헤더 재현(Chrome DNR / Firefox webRequestBlocking)
- `src/engine` 다운로드·복호화·변환·병합 워커 (Chrome은 offscreen 문서, Firefox는 배경 페이지에서 실행)
- `src/content` 페이지의 `<video>`·fetch/XHR·EME 관찰
- `src/ui` 팝업·사이드 패널
- 분석 근거와 설계: `../분석보고서.md`

라이선스: MIT. 함께 배포되는 라이브러리(libav.js는 LGPL)는 `THIRD_PARTY_NOTICES.md` 참고.
