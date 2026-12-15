# VidKeep 개발 기록

## 2026-12-15 — 문서 바로잡기, CI 추가

### 구현 내역
- `README.md`: 첫 안내의 YouTube 문장을 "공개 빌드는 지원하지 않음"으로 고쳤다(개인용 빌드는 유튜브를 받는다). e2e 시험 개수를 9개에서 11개로 고쳤다(`test/e2e-chrome.mjs`, `test/e2e-firefox.mjs`의 `scenario` 수). 저장소 밖 파일(`../분석보고서.md`)을 가리키는 줄에 그 사실을 적었다. CI 설명을 더했다.
- `ARCHITECTURE.md`: Firefox 빌드는 Manifest V2다(`build.mjs`). 개요 문장을 고쳤다. 최종 갱신 날짜를 고쳤다.
- `DEVLOG.md`: 기록을 날짜 역순으로 다시 놓았다. 2026-12-09 PR #1 기록을 더했다. 현재 상태 요약의 "미커밋" 줄을 고쳤다.
- `.github/workflows/ci.yml` 신설: 푸시와 PR마다 Ubuntu에서 `npm ci`, 타입 검사, 단위 시험, 빌드 2종(공개·개인용)을 돌린다.

### 기록
- 결정 근거: `test/test-safety.mjs`는 `APPDATA`가 필요한 Windows 전용 시험이라 CI에 넣지 않았다. 브라우저 e2e는 컴패니언·ffmpeg·헤드리스 제약이 있어 넣지 않았다.

---

## 2026-12-09 — 헤더·탭 고정 복구

> 기록 시각: 22:50

### 구현 내역
- **헤더·탭 고정**: 팝업과 옆 패널에서 아래로 스크롤하면 `.sticky-head`(VidKeep 제목, 찾은 영상/다운로드/대기열 탭)가 함께 올라가 사라지던 문제를 고쳤다. `src/ui/popup.css`의 `html, body { overflow-x }` 값을 `hidden`에서 `clip`으로 바꿨다.

### 원인
`html`과 `body`에 모두 `overflow-x: hidden`이 걸리면 `body`의 overflow가 창으로 넘어가지 않고 `body` 자신이 스크롤 상자가 된다. 그런데 `body`는 높이가 내용만큼 늘어나 실제로는 스크롤되지 않으므로, `position: sticky`가 실제 스크롤 주체인 창이 아니라 `body` 기준으로 붙어 고정되지 않았다. `clip`은 가로 넘침을 똑같이 잘라 내지만 스크롤 상자를 만들지 않는다.

### 검증
- `npm test` 통과 (타입 검사, 단위 시험, 개인용 빌드, 안전 시험).
- 카드 13개를 넣고 900px 스크롤한 상태에서 팝업(420px)과 옆 패널(360px) 모두 `.sticky-head` 위치가 0으로 유지되는 것을 화면 캡처로 확인했다.

---

## 2026-12-09 — 탭 소리 녹음 1단계, 작업 모듈 구조 정리 (PR #1)

### 구현 내역
- 탭 소리 녹음(개인용 Chrome, 32비트 float WAV): `src/background/tab-audio.ts`, `src/offscreen/tab-audio.ts`, `src/shared/wav.ts`, `test/e2e-tabaudio.mjs`.
- `src/background/jobs.ts`(893줄)를 `src/background/jobs/` 아래 파일로 나누었다. 실행기(`JobRunner`)와 후처리기(`PostProcessor`) 인터페이스를 쓴다.
- 이름 규칙 통일, 상수 이름, 머리 주석 정리.
- 자세한 내용: [docs/tab-audio-and-jobs-refactor.md](docs/tab-audio-and-jobs-refactor.md).

---

## 2026-12-08 — Suno 음성 감지 검토

### 한 일
- 사용자 요청: Suno 라이브러리 목록의 곡을 VidKeep이 인식하게.
- 조사 결과 Suno는 곡을 `…cloudfront.net/1/clip/<id>.m4a`에서 받아 페이지 안에서 풀어 blob으로 재생한다. 이 파일은 MP4 머리(ftyp/moov)가 없는 암호화 데이터라 그대로 받으면 열리지 않는다. `cdn1.suno.ai/<id>.mp3`는 403. 정식 다운로드(곡 메뉴 → 다운로드: M4A/MP3/WAV)는 Free 플랜 횟수 제한이 있다.
- 곡 목록 수집·MP3 변환 항목을 만들었다가 위 이유로 되돌렸다. 보호를 풀어 받는 기능은 만들지 않는다.
- 대신: 재생 때 잡히는 Suno 재생용 음성은 `blockedReason`으로 "받을 수 없음 + Suno 다운로드 메뉴 안내"를 보여 준다(`detector.ts`). Suno의 무음 파일(`sil-*.mp3`)·`forbidden.webm`은 DOM 감지에서 뺀다(`isolated.ts`).
- 시험: `test/e2e-suno.mjs`(실사이트, 인터넷 필요) 통과, `npm test` 통과. `release/vidkeep-chrome`(Brave 설치본)에 개인용 빌드 복사.

---

## 2026-12-06 — 생방송 녹화 안정화와 yt-dlp 연동 확대 (0.3.6~0.3.7)

> 기록 시각: 15:34

### 구현 내역
- **닫기 확인창**: `src/background/close-guard.ts` 신설. 브라우저 녹화 중인 탭에 `vk.guard` 메시지를 보내고, `src/content/isolated.ts`가 최상위 프레임에 `beforeunload`를 건다.
- **yt-dlp 자동 확인**: `youtube.ts`의 `autoProbe`, 컴패니언 `probe` 명령(`yt-dlp -J --ies default,-generic`). 목록 밖 사이트도 yt-dlp 전용 처리기가 있으면 "추천" 항목을 올린다.
- **yt-dlp 생방송 녹화기**: `companion/recorder.mjs` 신설. 컴패니언 명령 `recStart`, `recStop`, `recAttach`. 브라우저를 닫아도 녹화가 이어진다.
- **SPA 썸네일 수정**: 주소만 바뀌는 사이트(치지직)에서 지난 `og:image`가 남는 문제. `detector.ts`의 `setPageMeta`, `pageMoved`, `isolated.ts`의 영상 장면 캡처.
- **중복 녹화 방지**: `jobs.ts`의 `recordingOf`, 팝업 버튼 "녹화 중"(`media-view.ts`). 같은 저장 위치가 겹치면 `targetTaken`이 관련 작업 모두를 번호 붙이기로 바꾼다.
- **녹화 복구**: 엔진이 생방송 트랙을 `vkl-` 이름으로 기록하고, 재시작 시 `recoverRecordings` → 엔진 `recover` 명령 → `worker.ts`의 `recoverJob`이 남은 파일을 합친다.
- **yt-dlp 재접속·멈춤 감지**: `recorder.mjs`를 시도 반복 구조로 재작성.
- **브라우저 녹화 전환**: `jobs.ts`의 `switchToBrowserRecording`, `needsLogin`.
- **녹화와 동시 다운로드 수 분리**: `pump`가 생방송 작업을 세지 않고 바로 시작한다.
- **녹화 시간 표시**: `JobInfo.startedAt`, `jobs-view.ts`의 `recTime`/`tickRecordingTimes`.
- **자동 확인 사이트별 기억**: `siteMisses`(연속 3회 실패 시 그 사이트 중단), `probes` 300개 제한.
- **시험 보강**: `test/ext-open.mjs`(서비스 워커 60초 대기), `e2e-live`, `e2e-recover`, `e2e-thumb`, `e2e-ytlive`, `companion/test-rec.mjs`. 시험 서버에 가짜 라이브(`/live/`), 로그인 필요 방송(`/page/ytlive-login`), SPA 페이지 추가.
- **정리**: `release/`의 옛 서명 파일·소스 묶음을 휴지통으로 이동.

### 구현 방법
녹화 복구는 별도 기록 형식을 만들지 않고, 엔진이 원래 쓰던 트랙 파일을 지우지 않는 방식으로 구현했다. 생방송 트랙만 접두사를 `vk-`에서 `vkl-`로 바꾸고, 엔진 호스트 정리 루틴이 `vkl-`는 3일간 남긴다. 녹화 중 5초마다 `FileSystemSyncAccessHandle.flush()`를 호출한다. 복구 시 fMP4 트랙은 최상위 상자를 순회해 마지막 온전한 `mdat`까지 자른 뒤 기존 `mergeSinks`(libav remux)로 합친다.

```ts
// moof 다음 mdat까지 있어야 한 조각이 온전하다
if (len < 8 || pos + len > f.size) break;
pos += len;
if (type !== "moof") good = pos;
```

yt-dlp 녹화기는 시도 단위 루프다. 시도마다 새 `.ts`(이름.ts, 이름.2.ts …)에 쓰고, 끝난 이유를 세 가지로 나눈다. 중지·취소 파일이 있으면 종료, yt-dlp 출력이 방송 종료 문구와 맞으면 종료, 그 밖에는 5초 뒤 재접속한다. 재접속 시도에는 `--match-filters "live_status!=?was_live & ..."`를 붙여 끝난 방송의 다시보기를 받지 않는다. 마지막에 ffmpeg concat demuxer로 `-c copy` 결합한다.

### 문제 기록

**[같은 방송을 두 번 누르면 파일이 하나만 남음]**
- 인지: 사용자가 녹화를 두 번 눌렀는데 결과가 1개였다고 보고.
- 정의: 두 번째 클릭이 같은 방송의 두 번째 작업을 만들었고, 두 작업이 같은 고른 경로에 저장되어 나중에 끝난 작업이 앞 파일을 덮어썼다.
- 시행착오: 나중 작업에만 번호 붙이기를 켰더니, 나중 작업이 먼저 끝나면 원래 이름을 차지하고 앞 작업이 그 위에 덮어썼다(e2e-live에서 재현).
- 해결: 같은 방송은 다시 녹화하지 못하게 막고, 저장 위치가 겹치면 겹치는 모든 작업을 번호 붙이기로 바꾼다.

**[브라우저를 다시 켜면 고른 저장 위치에 쓰지 못함]**
- 인지: 녹화 복구 시험에서 "저장 창에서 고른 위치가 아닙니다" 경고 후 다운로드 폴더로 저장됨.
- 정의: `targets.mjs`가 시작할 때 존재하지 않는 경로를 기록에서 지웠다. 녹화 중에는 결과 파일이 아직 없으므로 재시작 후 그 경로가 사라졌다.
- 해결: 고른 시각(`at`)을 함께 기록하고, 파일이 없어도 3일 이내에 고른 경로는 남긴다.

**[치지직 yt-dlp 녹화 실패: ffmpeg exited with code 3199971767]**
- 인지: 실제 치지직 녹화가 즉시 실패.
- 정의: ffmpeg 7.1이 확장자가 `.m4v`인 HLS 조각을 거부한다(`extension_picky`).
- 해결: ffmpeg 도움말에 `extension_picky`가 있으면 `--downloader-args "ffmpeg_i:-extension_picky 0"`을 붙인다.

**[로그인 필요 방송에서 yt-dlp 녹화가 0바이트로 멈춤]**
- 인지: 브라우저 녹화 전환 시험에서 yt-dlp 작업이 실패하지 않고 계속 "녹화 중"으로 남음.
- 정의: 조각이 401이어도 ffmpeg HLS 처리기는 생방송 재생 목록을 계속 다시 읽으며 종료하지 않는다.
- 해결: 녹화기에 멈춤 감지를 넣었다. 처음 접속 후 25초, 녹화 중 60초 동안 파일이 자라지 않으면 그 시도를 끊는다.

**[SPA 사이트에서 이전 방송 썸네일]**
- 인지: 치지직에서 다른 방송으로 넘어가도 썸네일이 처음 방송 것으로 표시.
- 정의: 페이지를 새로 읽지 않아 `og:image`가 갱신되지 않았고, page.media 처리기가 메타를 먼저 갱신해 제목 비교가 어긋났다.
- 해결: 주소가 바뀌면 메타 썸네일을 버리고 재생 중인 영상 장면을 캡처한다. 항목 갱신을 `setPageMeta` 하나로 모았다.

### 기록
- 결정 근거: 30분 나눠 저장을 구현했다가 사용자 요청으로 제거했다. 브라우저가 꺼질 때의 손실 방지는 나눠 저장 대신 재시작 시 복구로 해결했다. 파일이 나뉘지 않고, 엔진의 기존 트랙 파일을 그대로 쓰므로 추가 디스크 사용이 없다.
- 결정 근거: yt-dlp 녹화기는 Node `spawn(detached)` 대신 WMI(`Win32_Process.Create`)로 띄운다. 브라우저가 네이티브 호스트를 Job Object에 넣어 브라우저 종료 시 자식 프로세스까지 끝내기 때문이다.
- 결정 근거: 자동 확인의 사이트 단위 차단은 "연속 3회 실패"로 했다. yt-dlp 처리기는 주소 패턴 단위라 같은 사이트에서도 일부 경로만 지원될 수 있으므로(치지직 라이브는 되고 클립은 안 됨) 첫 실패로 사이트 전체를 막지 않는다.
- 다음에 바꿀 것: 녹화 복구는 Chrome 계열에서만 e2e로 검증했다. Firefox 백그라운드 페이지 워커의 OPFS 동작과, 복구 중 결과 파일(`vk-<작업>-out`)이 만들어진 뒤 꺼지는 경우는 아직 다루지 않는다.
- 다음에 바꿀 것: yt-dlp 녹화와 자동 확인은 브라우저 쿠키를 넘기지 않는다. Chrome 계열은 실행 중 쿠키 파일이 잠겨 있어 현재는 브라우저 녹화 전환으로 대신한다.

---

## 현재 상태 요약

| 항목 | 상태 |
|------|------|
| 확장 버전 | 0.3.8 (Brave 설치본 반영, 위 개선 포함) |
| 컴패니언 버전 | 1.7.0 |
| Firefox 서명 | 0.3.5, 0.3.6, 0.3.7 AMO 검토 대기. 0.3.8 미제출 |
| 탭 소리 녹음 | 1단계 (개인용 Chrome). 남은 일은 `ARCHITECTURE.md` 3장 |
| 커밋 | 0.3.8 변경과 PR #1이 `main`에 있음 |
