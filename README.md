# VidKeep

웹 페이지에서 재생되는 **DRM 없는** 영상(HLS, DASH, 일반 MP4/WebM 등)을 자동으로 찾아 저장하는 Chrome·Firefox 확장 프로그램입니다.
컴패니언 앱(별도 설치 프로그램) 없이 브라우저 안에서 내려받기, 복호화(AES-128), 영상·음성 병합까지 처리합니다.

> 저작권자가 허락했거나 내려받을 권리가 있는 영상에만 쓰세요. DRM(Widevine, PlayReady, FairPlay, SAMPLE-AES 등)이 걸린 영상은 감지해도 받지 않고 이유를 보여 줍니다. 공개 빌드는 YouTube를 이용약관 때문에 지원하지 않습니다(개인용 빌드는 아래 "개인용 빌드: 유튜브"를 보세요).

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
3. 화질을 고르고 **다운로드**를 누릅니다. 음성만 필요하면 같은 선택칸 아래쪽 **음성만** 묶음에서 **M4A**(원본 음질 그대로)나 **MP3**(개인용, 컴패니언이 바꿈)를 고릅니다. FLAC은 원본이 이미 손실 압축이라 용량만 커져서 넣지 않았습니다.
   - 치지직 라이브는 한 방송이 한 줄로 나오고, 치지직 클립은 재생을 시작하면 MP4 화질(720p 등)로 잡힙니다.
4. 생방송(라이브)은 **녹화**로 시작하고 **녹화 끝내기**로 멈춥니다.
   - 이미 녹화 중인 방송은 목록에 **녹화 중**으로 보이고 다시 누를 수 없습니다. 같은 이름으로 저장되는 녹화가 둘 이상이면 덮어쓰지 않고 이름에 번호를 붙입니다.
   - 다운로드 탭에 녹화 시간(빨간 점, 예: `녹화 1:23:45`)이 보입니다. 녹화는 오래 걸리므로 동시 다운로드 수에 세지 않습니다(녹화 중에도 다른 다운로드가 밀리지 않음).
   - **녹화 복구:** 녹화 중에 브라우저가 갑자기 꺼지거나 그냥 닫혀도, 다시 켜면 그때까지 녹화한 부분을 한 파일로 복구해 저장합니다(시크릿 창 녹화는 디스크에 남기지 않으므로 제외). 녹화 내용은 몇 초마다 디스크에 써 두고, 복구하지 못한 임시 파일은 3일 뒤 지웁니다.
   - **닫기 확인:** 녹화 중에 그 방송 탭이나 브라우저를 닫으려 하면 브라우저의 "사이트에서 나가시겠습니까?" 창이 뜹니다. **취소**를 누르면 녹화가 이어집니다. 문구는 브라우저가 정한 기본 문구만 나오고, 그 탭을 한 번이라도 누른 적이 있어야 뜨며, 방송 탭을 먼저 닫았거나 강제 종료·PC 종료에는 소용없습니다.
   - 다른 탭으로 가거나 창을 내려도 녹화는 계속됩니다. 방송 탭을 닫아도 녹화는 이어지지만, 주소의 접속 토큰이 만료되면 그때까지 받은 것을 저장하고 끝냅니다.
   - 개인용 빌드에서 yt-dlp가 받을 수 있는 생방송(치지직, SOOP, Twitch, 유튜브 라이브 등)은 **yt-dlp 녹화**가 추천으로 나옵니다. 이쪽은 브라우저를 닫아도 계속 녹화됩니다(아래 "개인용 빌드" 6번).
5. **대기열:** 여러 영상을 한 번에 받으려면 **＋ 대기열**을 누릅니다(담긴 영상은 **대기열 ✓**로 바뀌고, 다시 누르면 빠집니다). 다른 탭이나 사이트의 영상도 함께 담깁니다. 아래 막대나 **대기열** 탭에서 순서·화질을 고친 뒤 **모두 받기**를 누르면 차례로 받습니다(동시 다운로드 수 설정을 따름). 대기열은 브라우저를 다시 켜도 남습니다. 개인용 빌드는 저장 폴더를 한 번만 고르고, 같은 이름이 있으면 번호를 붙입니다. 공개 빌드는 브라우저 다운로드로 저장하므로, 브라우저의 "다운로드 전에 각 파일의 저장 위치 확인"이 켜져 있으면 파일마다 브라우저 저장 창이 뜹니다.
6. 화면 위쪽 탭: **찾은 영상 · 다운로드 · 대기열**. 다운로드 탭에서 기록을 검색하고 상태(진행 중/완료/실패)로 거르거나 정렬할 수 있습니다. 각 항목에 썸네일, 진행률(받은 용량/전체, 속도, 남은 시간), 저장 폴더가 보이고, 제목 줄의 ✕로 취소하거나 기록을 지웁니다.
7. 사이드 패널 버튼을 누르면 창 옆에 목록을 계속 띄워 둘 수 있습니다.
8. **브라우저를 껐다 켜면:** 받던 작업이 다운로드 탭에 "멈춤"으로 남습니다.
   - **단일 파일(MP4 링크 등)과 유튜브**는 **이어받기**를 누르면 받던 곳부터 이어서 받습니다. 단일 파일은 디스크에 써 둔 조각(나눠 받기) 또는 8MB 단위 지점(연결 하나)부터, 유튜브는 yt-dlp가 남긴 `.part` 파일에 이어 받습니다. 사이트가 파일을 바꿨거나 주소가 만료되면 처음부터 받거나 실패합니다. 로그인이 필요한 사이트는 그 페이지를 다시 연 뒤 이어받으세요(쿠키는 디스크에 남기지 않음).
   - **HLS/DASH(조각 영상)**는 이어받을 수 없어 **다시 시도**하면 처음부터 받습니다.
   - 멈춘 작업을 ✕로 지우면 받다 만 임시 파일도 지웁니다. "끝난 항목 지우기"는 이어받을 수 있는 작업을 지우지 않습니다. 시크릿 창 작업과 생방송 녹화는 남기지 않습니다.

파일은 기본 다운로드 폴더 아래 `VidKeep` 폴더에 저장됩니다. 설정(톱니바퀴)에서 동시 다운로드 수, 조각 병렬 수, 저장 형식(MP4/MKV), 하위 폴더, 최소 크기, 페이지 응답 검사, 선호 음성 언어를 바꿀 수 있습니다.

## 지원 범위

| 종류 | 처리 |
|---|---|
| HLS (MPEG-TS) | 조각 병렬 받기 → mux.js로 fMP4 변환 → libav로 MP4 저장 |
| HLS (fMP4, 분리 음성) | 영상·음성 트랙 따로 받기 → libav로 병합 |
| HLS AES-128 | 키를 받아 WebCrypto로 복호화 |
| DASH (SegmentTemplate/List/Base) | 영상·음성 트랙 받기 → 병합 |
| MP4/WebM/MP3 등 단일 파일 | 엔진이 여러 연결로 나눠 받기(서버가 Range 지원 시), 끊기면 이어받기, 브라우저를 다시 켠 뒤에도 이어받기 |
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

설치 프로그램(`companion/setup.mjs`)은 먼저 설치할 항목 목록을 보여 줍니다. 순서는 확장 프로그램, 컴패니언, yt-dlp, ffmpeg, deno, Node.js, 그리고 이 PC에 있는 AI 에이전트(Claude Code, Claude Desktop, Codex, Gemini CLI, Cursor, LM Studio)입니다. 첫 화면 **무엇을 다운로드하고 싶으세요?**에서 쓰려는 기능(일반 웹사이트 영상 = 확장 / 유튜브 = 확장·컴패니언·yt-dlp·ffmpeg·deno / AI 에이전트 연결 = 확장·컴패니언·에이전트 등록)만 켜고 끄면, 그 아래 **설치될 내용**에 실제로 설치·업데이트할 항목이 요약됩니다. 항목을 하나씩 바꾸려면 **자세히 고르기** 화면으로 들어갑니다. ↑↓와 Space로 고르고 **설치 시작**에서 Enter를 누르면, 고른 항목만 설치합니다. 에이전트 등록을 켜면 컴패니언도 함께 켜집니다. 할 일이 없는 항목은 `[=]`로 표시만 합니다. 화면 없이 고르려면 `--pick youtube` 또는 `--pick ext,companion,ytdlp`처럼 씁니다. `--dry-run`은 고르기와 계획만 보여 주고 아무것도 바꾸지 않습니다. 항목별로 하는 일:

| 대상 | 없을 때 | 있을 때 |
|---|---|---|
| yt-dlp | winget 설치 | 항상 최신으로 (자체 업데이트 → 안 되면 winget) |
| ffmpeg | winget 설치 | 그대로 (병합에만 써서 버전 영향 적음) |
| deno | winget 설치 | 최신으로 (winget 관리면 winget, 아니면 `deno upgrade`) |
| Node.js | `설치.cmd`가 winget으로 설치 (물어봄) | 18 미만일 때만 올림 |
| 컴패니언·확장 파일 | `%LOCALAPPDATA%\VidKeep\app`에 복사·등록 | 덮어쓰기 (압축을 푼 폴더는 지워도 됨) |
| AI 에이전트 (Claude Code·Codex: `mcp add` 명령 / Claude Desktop·Gemini CLI·Cursor·LM Studio: 설정 JSON의 `mcpServers`) | MCP 서버 등록 (설정 파일은 고치기 전에 `.vidkeep-backup`으로 백업) | 경로가 다르면 고침. 제거할 때 이 설치를 가리키는 등록만 지움 |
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
5. **유튜브 밖의 yt-dlp 지원 사이트**(`companion/sites.mjs`: Dailymotion, Twitch 다시보기·클립, 치지직 다시보기, SOOP 다시보기, bilibili, Vimeo, TikTok, X, Instagram)의 영상 페이지를 열면, 브라우저가 찾은 영상과 함께 **`yt-dlp · 사이트이름`** 항목이 하나 더 나옵니다.
   - 로그인 없이 받히는 사이트(Dailymotion, Twitch, 치지직, SOOP, bilibili)는 **추천** 표시와 함께 맨 위에 둡니다. yt-dlp가 더 높은 화질을 고르고 음성·영상을 깔끔하게 합칩니다.
   - 로그인이 필요하거나 막히는 일이 잦은 사이트(Vimeo, TikTok, X, Instagram)는 추천하지 않고 맨 아래에 둡니다. 브라우저 방식은 로그인 상태를 그대로 쓰므로 그쪽이 더 잘 됩니다.
   - yt-dlp가 정보를 못 가져오면 추천을 풀고 이유를 보여 줍니다. 영상이 없는 글이거나 컴패니언이 없으면 항목을 조용히 뺍니다. yt-dlp로 받다 실패하면 브라우저가 찾은 영상으로 다시 받으라고 알려 줍니다.
   - **목록 밖 사이트 자동 확인:** 브라우저가 영상을 찾은 페이지가 위 목록에 없으면, 컴패니언이 yt-dlp에 그 주소를 받을 수 있는지 물어봅니다(`probe`, 처음 한 번, 보통 1~3초). yt-dlp에 **그 사이트 전용 처리기**가 있고 정보를 가져오면 `yt-dlp · 사이트 주소` 추천 항목이 생깁니다. 범용 처리기(generic)는 쓰지 않으므로(`--ies default,-generic`) 전용 처리기가 없는 사이트에는 접속하지도 않고 바로 "지원하지 않음"으로 끝납니다. 로그인이 필요해 실패하면 항목을 만들지 않고 브라우저 방식만 씁니다. 시크릿 창에서는 묻지 않습니다. 설정 "영상을 찾은 사이트를 yt-dlp로 받을 수 있는지 자동으로 확인"으로 끌 수 있습니다.
6. **yt-dlp 생방송 녹화:** yt-dlp 항목이 생방송이면 **녹화**를 누를 때 컴패니언이 녹화기(`companion/recorder.mjs`)를 브라우저와 따로 띄웁니다.
   - 녹화기는 Windows 관리 서비스(WMI)로 실행돼 브라우저 프로세스 묶음 밖에서 돕니다. **브라우저를 닫아도 녹화가 계속**되고, 브라우저를 다시 켜면 다운로드 탭에 녹화 중으로 다시 보입니다. **녹화 끝내기**를 누르거나 방송이 끝나면 MP4로 정리합니다.
   - 녹화 중에는 `.ts`(MPEG-TS)로 바로 씁니다. 녹화기가 갑자기 꺼져도(PC 종료 등) 그때까지 받은 부분은 재생됩니다. 끝나면 다시 압축하지 않고(-c copy) MP4로 옮겨 담고 `.ts`를 지웁니다. 녹화 정보: `%LOCALAPPDATA%\VidKeep\rec\` (끝나면 지움).
   - **다시 접속:** 인터넷이 잠깐 끊기는 등으로 yt-dlp가 도중에 끝나면, 방송이 아직 하고 있는 동안 다시 접속해 다음 파일(`이름.2.ts` …)에 이어 녹화하고, 끝낼 때 한 MP4로 이어 붙입니다. 방송이 끝났다고 나오거나 3분 동안 다시 받지 못하면 녹화를 마칩니다. 접속은 됐는데 처음 25초 동안(녹화 중에는 60초 동안) 아무것도 받지 못하면 그 접속을 끊습니다.
   - **브라우저 녹화로 바꾸기:** yt-dlp 녹화가 실패하면(로그인·성인 인증이 필요한 방송 등) 같은 페이지에서 브라우저가 찾은 방송으로 녹화를 새로 시작합니다. 브라우저 녹화는 사용자의 로그인 상태로 받습니다.
   - 브라우저를 닫은 채 녹화를 멈추려면 브라우저를 다시 켜서 **녹화 끝내기**를 누르세요. 작업 관리자에서 `node.exe`(녹화기)를 끝내도 받은 `.ts`는 남습니다.

- 개인용 Chrome/Brave 빌드는 manifest `key`로 확장 ID가 고정됩니다(`companion/chrome-key.pub.b64`). 컴패니언은 이 ID와 Firefox ID(`vidkeep@local.dev`)의 연결만 허용합니다.
- **저장 위치 먼저 고르기:** 설정의 "다운로드 전에 저장 위치 묻기"를 켜면 **다운로드**를 누르는 순간 컴패니언이 Windows 저장 창을 띄웁니다. 고른 위치에 바로 받습니다. 유튜브가 아닌 영상은 확장 프로그램이 받아 변환한 뒤 컴패니언이 고른 위치에 직접 씁니다. 브라우저 다운로드를 거치지 않으므로, 브라우저 자체 설정 "다운로드 전에 각 파일의 저장 위치 확인"(Brave는 기본으로 켜져 있음)이 켜져 있어도 창은 한 번만 뜹니다. 컴패니언이 없으면 예전처럼 다 받은 뒤 브라우저 저장 창이 뜹니다.
- 자동 확인은 같은 사이트에서 "받을 수 없음"이 세 번 연달아 나오면 그 사이트를 브라우저를 다시 켤 때까지 더 묻지 않습니다(페이지마다 yt-dlp를 띄우지 않게).
- 컴패니언은 `sites.mjs`에 있는 사이트의 영상 페이지 주소와, 확장이 자동 확인을 요청한 주소(범용 처리기를 끈 채로, 로컬 주소 제외)만 yt-dlp에 넘기고, 다운로드 폴더 밖의 파일은 열지 않습니다(저장 창에서 직접 고른 위치는 예외). "열기"는 영상·음성 형식만 기본 앱으로 열고(cmd를 거치지 않음), 실행 파일 등은 거부합니다. 기록: `%TEMP%\vidkeep-companion.log` (주소의 `?` 뒤는 가려서 기록, 1MB가 넘으면 `.old`로 넘김).
- **yt-dlp 자동 업데이트:** 컴패니언과 MCP 서버가 하루 한 번(실패하면 6시간 뒤), 받는 작업이 없을 때 yt-dlp를 최신으로 올립니다(`yt-dlp -U`, 안 되면 `winget upgrade`). 기록: `%LOCALAPPDATA%\VidKeep\ytdlp-update.json`. 끄려면 환경 변수 `VIDKEEP_NO_AUTOUPDATE=1`.
- 유튜브가 막히면 `설치.cmd`를 다시 실행하거나 `winget upgrade yt-dlp.yt-dlp`로 yt-dlp를 올리면 대부분 해결됩니다. DRM 영상(유료 영화 등)은 지원하지 않습니다.
- 유튜브 이용약관은 제공된 기능 밖의 다운로드를 금지합니다. 본인 영상이나 권리가 있는 영상에 쓰세요.

## 개인용 빌드: 탭 소리 녹음 (Chrome)

다운로드가 되지 않는 음원(받을 수 없음으로 표시된 항목 등)을 위한 보조 수단입니다. 탭에서 재생되는 소리를 그대로 32비트 float WAV로 녹음합니다. 파일을 받는 것이 아니라 재생되는 소리를 녹음하므로, 받을 수 있는 음원은 다운로드가 언제나 더 원본에 가깝습니다.

1. 녹음할 탭에서 툴바의 VidKeep 아이콘을 눌러 팝업을 엽니다(옆 패널에서는 Chrome이 탭 소리를 넘겨주지 않을 수 있습니다).
2. **찾은 영상** 탭 위쪽의 **탭 소리 녹음 → 녹음**을 누른 뒤 음원을 처음부터 재생합니다.
3. 다 들었으면 **녹음 끝내기**를 누릅니다. `VidKeep/<페이지 제목> (탭 소리 44.1kHz float).wav`로 저장됩니다. 탭을 닫으면 그때까지 녹음한 것을 저장합니다.

- **음질:** 브라우저가 소리를 내보내는 샘플링 레이트(보통 출력 장치 설정)로 녹음됩니다. 음원과 레이트가 같으면 샘플이 바뀌지 않고, 다르면 Chrome이 한 번 바꿉니다. Windows **소리 설정 → 출력 장치 속성 → 형식**을 음원 레이트(대개 44.1 kHz 또는 48 kHz)에 맞추면 손실을 줄일 수 있습니다. 시험 결과는 PR 설명과 `npm run test:e2e:tabaudio`를 보세요.
- 녹음 중에는 탭 볼륨을 100%로 두세요. 페이지·탭의 볼륨은 녹음에 그대로 반영됩니다. Windows 전체 볼륨이나 다른 프로그램 소리는 섞이지 않습니다.
- 녹음은 탭 하나의 소리 전체를 담습니다(그 탭의 알림음 등도 포함). Chrome 전용이며 시크릿 창에서는 쓸 수 없습니다. WAV 한도(4 GiB, 48 kHz 스테레오 기준 약 3시간)에 닿으면 저장하고 끝냅니다.

## 개인용 빌드: AI 에이전트 연결 (MCP)

AI 에이전트가 VidKeep을 직접 쓰게 할 수 있습니다. MCP(Model Context Protocol, AI 에이전트가 외부 프로그램을 쓰는 공개 표준) 서버 `companion/mcp.mjs`는 설치할 패키지 없이 Node만으로 돌아갑니다. Claude 전용이 아니라 Codex, Gemini CLI, Cursor, LM Studio(로컬 모델) 등 MCP를 지원하는 에이전트면 어느 것이든 됩니다.

1. 위의 컴패니언 설치를 먼저 합니다.
2. 브라우저의 VidKeep 설정(톱니바퀴) → **AI 에이전트 연결 (MCP)** → "AI 에이전트가 VidKeep을 쓰도록 허용"을 켭니다. 기본은 꺼져 있습니다. 켜면 "등록할 에이전트"(Claude Code / Codex / 그 밖의 에이전트)를 골라 등록 명령이나 설정 JSON을 **복사**할 수 있습니다.
3. 에이전트에 한 번만 등록합니다. `설치.cmd`는 이 PC에 있는 에이전트에 자동으로 등록합니다.
   - Claude Code: `claude mcp add --scope user vidkeep -- node "<이 폴더>\companion\mcp.mjs"`
   - Codex: `codex mcp add vidkeep -- node "<이 폴더>\companion\mcp.mjs"` (`~/.codex/config.toml`의 `[mcp_servers.vidkeep]`)
   - Claude Desktop, Gemini CLI(`~/.gemini/settings.json`), Cursor(`~/.cursor/mcp.json`), LM Studio(`~/.lmstudio/mcp.json`) 등: 설정 파일의 `mcpServers`에 `{"vidkeep": {"command": "node", "args": ["<이 폴더>\\companion\\mcp.mjs"]}}`
4. 에이전트에게 "지금 보고 있는 탭의 영상을 720p로 받아 줘", "이 유튜브 주소를 음성만 받아 줘"처럼 부탁합니다.

도구 25개:

| 묶음 | 도구 |
|---|---|
| 상태 | `vidkeep_status` |
| 찾은 영상 (브라우저) | `list_tabs`, `list_media`, `download_media`, `stop_recording`, `rescan_tab` |
| 대기열 (브라우저) | `queue_list`, `queue_add`, `queue_remove`, `queue_move`, `queue_set_variant`, `queue_clear`, `queue_start` |
| 다운로드 (브라우저) | `list_jobs`, `get_job`, `cancel_job`, `retry_job`, `remove_job`, `clear_finished` |
| 설정 (브라우저) | `get_settings`, `set_settings` (하위 폴더, 형식, 동시 다운로드 수 등. 저장 위치 묻기와 AI 에이전트 연결 자체는 사용자만 바꿈) |
| 브라우저 없이 | `url_info`, `url_download`, `url_jobs`, `url_cancel` (이 PC의 yt-dlp로 바로 받음. 브라우저가 꺼져 있어도 됨) |

- **구조:** AI 에이전트 → `mcp.mjs` → 로컬 통로(`\\.\pipe\vidkeep-mcp-<사용자>`, 비밀 토큰 확인) → 컴패니언 → 브라우저 확장. 토큰은 `%LOCALAPPDATA%\VidKeep\mcp-token`에 있습니다.
- AI 에이전트가 시작한 다운로드는 저장 창을 띄우지 않고 `다운로드\<하위 폴더>`에 받으며, 다운로드 탭에 **AI** 표시가 붙습니다. 브라우저 자체 설정 "다운로드 전에 각 파일의 저장 위치 확인"이 켜져 있으면 브라우저 창은 뜰 수 있습니다.
- 브라우저 연동 도구는 브라우저가 켜져 있고 AI 에이전트 연결이 켜져 있을 때만 됩니다. 브라우저 여러 개에서 켜면 먼저 켠 쪽이 연결을 맡습니다.
- 브라우저 없이 받기(`url_download`)는 그 에이전트 세션이 끝나면 멈춥니다. 받던 `.part` 파일은 남아 다음에 이어받을 수 있습니다. 로그인이 필요한 사이트는 `cookiesFromBrowser`(예: `firefox`)를 줄 수 있지만, Chrome 계열은 브라우저가 켜져 있으면 쿠키를 읽지 못할 수 있습니다.
- **로컬 모델:** 모델이 직접 붙는 것이 아니라 MCP를 지원하는 앱(LM Studio 등)이 VidKeep에 연결합니다. Ollama처럼 MCP가 없는 실행기는 MCP를 지원하는 대화 앱을 앞에 둡니다. 도구가 25개라 도구 호출(tool calling)을 잘하는 모델이어야 합니다.
- DRM 영상은 어느 쪽으로도 받을 수 없습니다. 받을 권리가 있는 영상에만 쓰세요.
- **안전장치:** `url_download`의 `folder`는 사용자 폴더 아래, 사용자 TEMP, C: 이외 드라이브만 허용합니다(Windows·Program Files·AppData·시작프로그램 폴더는 거부). `cookiesFromBrowser`는 브라우저 이름(firefox, chrome, edge, brave 등)만 받습니다. 백그라운드는 다운로드·열기 같은 `ui.*` 요청을 확장 자체 페이지에서만 받고 웹 페이지 쪽에서 온 것은 거부합니다.
- **개인정보:** AI 대화는 외부 서버로 가므로 `list_tabs`는 영상을 찾은 탭과 지금 보고 있는 탭만 보여 주고, 주소의 `?` 뒤(로그인 토큰·검색어)는 뺍니다(유튜브 영상 번호만 남김). 다른 탭까지 보려면 `all: true`.

## 보안·개인정보 요약

- **yt-dlp 설정 파일 무시:** 컴패니언과 MCP 서버는 yt-dlp를 항상 `--ignore-config`로 실행합니다. 저장 폴더나 현재 폴더에 놓인 `yt-dlp.conf`(예: 웹에서 자동으로 받아진 파일)에 `--exec` 같은 옵션이 있어도 읽지 않습니다. 주소 앞에는 `--`를 둬 옵션으로 해석되지 않게 합니다.
- **고른 위치에만, 영상 형식으로만 쓰기:** 컴패니언은 저장 창에서 고른 경로(또는 고른 폴더 바로 아래)에만 쓰고, 확장자는 영상·음성 형식만 허용합니다(.exe·.bat 등 거부). 폴더만 고른 경우(대기열 모두 받기)에는 같은 이름이 있으면 덮어쓰지 않고 번호를 붙입니다. 파일 열기도 영상·음성 형식만, cmd를 거치지 않고 엽니다.
- **쿠키는 같은 사이트에만:** 확장이 다시 보내는 페이지 쿠키는 쿠키를 잡은 주소와 기본 도메인이 같은 호스트에만 붙습니다. 매니페스트가 다른 회사 주소를 가리켜도 로그인 쿠키가 넘어가지 않습니다. 헤더 규칙은 이 확장이 보낸 요청에만 적용됩니다(Chrome `initiatorDomains`, Firefox 보낸 곳 확인).
- **디스크에 남는 것:** 쿠키·인증 헤더는 메모리 저장소(`storage.session`)에만 둡니다. 디스크에는 설정, 대기열(쿠키 뺀 헤더), 끝난 작업 50개(제목·파일 경로, 주소 없음), 이어받기용 끝나지 않은 작업(제목·영상 주소·쿠키 뺀 헤더, 받는 중인 임시 파일)만 남습니다. 끝나지 않은 작업은 끝나거나 목록에서 지우면 함께 지워집니다. 컴패니언 기록(`%TEMP%\vidkeep-companion.log`, 최대 약 2MB)에는 주소의 `?` 뒤와 영상 제목·저장 경로를 남기지 않습니다. `%LOCALAPPDATA%\VidKeep\companion.json`의 저장 경로 목록은 시작할 때 없어진 파일을 지웁니다. 제거하면 이 기록들도 함께 지웁니다.
- **시크릿(사생활 보호) 창:** 확장이 시크릿 창에서도 돌도록 허용한 경우, 시크릿 창에서 받은 작업과 담은 대기열은 일반 창 목록과 따로 보입니다. 디스크(대기열·끝난 작업 기록)에 쓰지 않고, 시크릿 창을 모두 닫으면 목록에서 지웁니다(받은 파일은 남음, 진행 중이던 받기는 취소). Firefox는 사생활 보호 다운로드로 받고, Chrome·Brave는 확장 다운로드가 일반 다운로드 기록에 들어가므로 끝나는 대로(개인용 빌드) 또는 목록에서 지울 때 브라우저 다운로드 기록만 지웁니다. 컴패니언은 시크릿 창에서 고른 위치를 `companion.json`에 남기지 않고 메모리에만 두며, 시크릿 요청은 기록 파일에 아무 것도(주소·시각·오류) 쓰지 않습니다. 완료 알림에도 파일 이름을 쓰지 않습니다. AI(MCP)는 시크릿 탭·작업·대기열을 보거나 다룰 수 없습니다.
  - **쿠키:** 확장은 일반 프로필로 요청을 보내므로, 시크릿 작업의 요청은 `credentials: "omit"`으로 보내 일반 창의 쿠키를 붙이지도, 사이트가 준 쿠키를 일반 창에 저장하지도 않습니다(사이트가 시크릿 활동을 일반 계정과 잇지 못하게). 시크릿 탭에서 잡은 쿠키만 헤더 규칙으로 다시 붙입니다. 시크릿 작업은 브라우저 직접 다운로드(일반 프로필 쿠키 사용, 파일에 원본 주소 기록)를 쓰지 않고 항상 엔진이 받습니다. 그래서 받은 파일의 출처 표시(Zone.Identifier)에 사이트 주소가 없습니다.
  - **남는 것:** 받은 파일 자체(이름·내용)와 Windows가 남기는 흔적(최근 항목·썸네일·검색 색인), 받는 동안 일반 프로필 폴더에 잠시 쓰였다 지워지는 HLS/DASH 조각, 네트워크에서 보이는 접속(IP)은 막지 못합니다. `npm run test:e2e:incognito`가 목록 분리·디스크 기록·쿠키·출처 표시를 확인합니다.
- **AI 에이전트 연결:** 컴패니언의 로컬 통로(named pipe)는 설정에서 켰을 때만 열리고, `%LOCALAPPDATA%\VidKeep\mcp-token`의 무작위 토큰(64자)을 아는 프로그램만 붙을 수 있습니다. 에이전트는 저장 위치 묻기·AI 에이전트 연결 자체를 바꿀 수 없습니다.
- `npm run test:safety`가 위 내용을 확인합니다.

## 구조

확장은 웹 페이지(content), 백그라운드, offscreen 문서(Chrome의 다운로드 엔진과 녹음기), 팝업으로 나뉜다. 개인용 빌드는 네이티브 메시징으로 컴패니언(Node)과 연결한다. 파일별 역할과 작업 실행 구조(실행기 인터페이스)는 [ARCHITECTURE.md](ARCHITECTURE.md)에 있다.

```mermaid
flowchart LR
  subgraph Page["웹 페이지 (content)"]
    MH["main-hook<br/>fetch·XHR·EME 엿보기"] --> ISO["isolated<br/>제목·썸네일·미디어 검사"]
  end
  subgraph BG["background (서비스 워커)"]
    IDX["index<br/>메시지 라우터"]
    DET["detector + site-rules"]
    YT["youtube<br/>yt-dlp 확인"]
    Q["queue"]
    JOBS["jobs/*"]
    ST["store"]
    TA["tab-audio (개인용 Chrome)"]
    MCP["mcp (개인용)"]
    EC["engine-client"]
  end
  subgraph OFF["offscreen 문서 (Chrome)"]
    EH["engine/host → worker<br/>조각 받기·OPFS·libav 합치기"]
    REC["tab-audio 녹음기<br/>float32 WAV"]
  end
  UI["ui (팝업·옆 패널)"]
  COMP["companion (Node, 개인용)<br/>yt-dlp·저장 창·녹화기·MCP 서버"]
  ISO -->|runtime 메시지| IDX
  UI <-->|port·메시지| IDX
  IDX --> DET & YT & Q & JOBS & TA & MCP
  Q --> JOBS
  JOBS --> EC --> EH
  TA --> EC --> REC
  JOBS & YT & MCP -->|네이티브 메시징| COMP
  DET & JOBS & Q --> ST
```

## 개발

```bash
npm test                   # 빠른 시험: 타입 검사 + 단위 시험 + 안전장치 시험 (약 1분)
npm run test:all           # 전체: 위 + 브라우저 종단 간 시험 전부 + 컴패니언 단독 시험 (20분 안팎)
npm run test:unit          # HLS/DASH 해석, 파일 이름, 헤더, 같은 사이트 판정 등 (브라우저 없이 몇 초)
npm run typecheck          # TypeScript 검사
npm run lint:firefox       # Firefox 부가 기능 검사 (web-ext lint)
npm run test:e2e:chrome    # Playwright Chromium 종단 간 테스트 11개
npm run test:e2e:firefox   # 설치된 Firefox(헤드리스, 임시 프로필) 종단 간 테스트 11개
npm run test:e2e:mcp       # AI 에이전트 연결(MCP) 종단 간 테스트 (개인용 빌드, 컴패니언 등록 필요)
npm run test:e2e:incognito # 시크릿 창 분리 (목록 따로, 디스크 기록 없음, 창 닫으면 지움)
npm run test:e2e:resume    # 브라우저를 껐다 켠 뒤 이어받기 (단일 파일: 남은 부분만·원본과 같은지, 유튜브: .part에 이어 받기)
npm run test:e2e:tabaudio  # 탭 소리 녹음 음질 측정 (개인용 Chrome 빌드, 사인파 원본 대비 THD+N·크기·시간 밀림)
npm run package            # release/ 아래 Chrome·Firefox zip 생성
```

**CI:** GitHub Actions(`.github/workflows/ci.yml`)가 푸시와 PR마다 Ubuntu에서 `npm ci`, 타입 검사, 단위 시험, 공개·개인용 빌드를 돌립니다. 안전장치 시험(`test:safety`)은 Windows 전용이고, 브라우저 e2e는 컴패니언과 ffmpeg가 필요해 CI에 넣지 않았습니다. PR을 올리기 전에 Windows에서 `npm test`를 직접 돌리세요.

테스트는 `test/make-media.mjs`가 만든 시험 영상을 `test/server.mjs`(Referer 없으면 403)로 제공하고, 받은 파일을 ffprobe·ffmpeg로 디코딩해 오류가 없는지 확인합니다. ffmpeg가 PATH에 있어야 합니다.

브라우저 시험(e2e)은 레지스트리에 등록된 컴패니언을 씁니다. 설치.cmd로 설치했다면 개발 폴더가 아니라 설치본이 돌고, 버전이 다르면 시험 시작 때 경고가 나옵니다. 컴패니언 단독·안전장치 시험은 임시 폴더를 다운로드·기록 폴더로 써서(`VIDKEEP_DOWNLOADS_DIR`, `VIDKEEP_STORE_DIR`) 실제 폴더를 건드리지 않습니다.

구조:
- `src/background` 감지(webRequest·DOM·페이지 응답), 작업 실행(`jobs/`: 작업 관리와 실행기), 고른 위치에 저장(`save-target.ts`), 대기열, 헤더 재현(Chrome DNR / Firefox webRequestBlocking), AI 요청 처리(`mcp.ts`)
- `src/engine` 다운로드·복호화·변환·병합 워커 (Chrome은 offscreen 문서, Firefox는 배경 페이지에서 실행)
- `src/content` 페이지의 `<video>`·fetch/XHR·EME 관찰
- `src/ui` 팝업·사이드 패널: `popup.ts`(연결·그리기), `media-view`·`queue-view`·`jobs-view`·`settings-view`(탭별 화면), `dom.ts`·`ctx.ts`(공용 도구·상태)
- `companion` 컴패니언: `host.mjs`(브라우저 요청 처리), `dialogs.mjs`(저장 창), `targets.mjs`(고른 경로 기록), `mcp-pipe.mjs`(AI 통로), `lib.mjs`(yt-dlp·공용), `sites.mjs`(yt-dlp로 받는 사이트 목록, 확장과 같이 씀), `recorder.mjs`(브라우저와 따로 도는 yt-dlp 생방송 녹화기), `mcp.mjs`(MCP 서버), `setup.mjs`(설치), `files.mjs`(배포 파일 목록: 새 파일은 여기에 넣어야 설치본에 복사됨)
- 분석 근거와 설계: `../분석보고서.md` (저장소 밖의 파일이라 이 저장소에는 없습니다)

라이선스: MIT. 함께 배포되는 라이브러리(libav.js는 LGPL)는 `THIRD_PARTY_NOTICES.md` 참고.
