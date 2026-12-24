# VidKeep 아키텍처

> 최초 작성: 2026-12-06 / 최종 갱신: 2026-12-15

## 1. 프로젝트 개요

VidKeep은 웹 페이지에서 재생되는 영상(HLS, DASH, 단일 MP4)을 찾아 저장하는 브라우저 확장이다. Chrome 계열 빌드는 Manifest V3, Firefox 빌드는 Manifest V2를 쓴다(`build.mjs`). Chrome 계열(Chrome, Brave)과 Firefox를 지원한다.

빌드는 두 종류다.

| 빌드 | 출력 폴더 | 특징 |
|------|-----------|------|
| 공개용 | `dist/` | 확장 단독. 브라우저 다운로드로 저장 |
| 개인용 (`__PERSONAL__`) | `dist-personal/` | 컴패니언(네이티브 메시징 호스트)과 연동. 저장 위치 먼저 고르기, yt-dlp 다운로드·녹화, AI(MCP) 연결 |

현재 버전: 확장 0.3.8, 컴패니언 1.7.0. 사용자 설치본은 `%LOCALAPPDATA%\VidKeep\app`에 있다.

## 2. 구조

```
vidkeep/
  src/background/   서비스 워커(Firefox는 백그라운드 페이지): 감지, 작업 관리, 컴패니언·엔진 중계
  src/engine/       다운로드 엔진: 워커에서 조각을 받아 OPFS에 쓰고 libav로 합침
  src/offscreen/    Chrome용 엔진 호스트 문서 (Firefox는 백그라운드 페이지가 호스트)
  src/content/      페이지 스크립트: 영상 요청 감지, 제목·썸네일, 닫기 확인창
  src/ui/           팝업(찾은 영상, 다운로드, 대기열, 설정)
  src/shared/       공용 타입, 매니페스트 파서, 메시지 형식
  companion/        Node.js 컴패니언: yt-dlp 실행, 저장 창, 파일 쓰기, 녹화기, MCP 서버
  test/             e2e(Playwright), 단위 시험, 시험 서버
  scripts/          서명(AMO), 배포 묶음, 아이콘
  installer/        배포용 사용법 문서
```

### 2.1 파일별 역할 요약

| 파일 | 역할 |
|------|------|
| `src/background/jobs/lifecycle.ts` | 작업 큐(pump)와 작업 상태 전이(시작·완료·실패·취소·재시도·삭제). 실행기(`JobRunner`)와 후처리기(`PostProcessor`)를 등록받아 쓰고, 구체 실행기는 모른다 |
| `src/background/jobs/runner.ts` | `JobRunner`, `PostProcessor` 인터페이스 |
| `src/background/jobs/engine-runner.ts` | 다운로드 엔진(HLS/DASH/단일 파일) 실행기, 엔진 이벤트 처리, 브라우저 녹화 복구 요청 |
| `src/background/jobs/ytdlp-runner.ts` | yt-dlp 실행기(개인용): 다운로드·녹화, 재접속, 실패 시 브라우저 녹화 전환 |
| `src/background/jobs/browser-download.ts` | 브라우저 다운로드 API로 받기·이어받기·진행 감시 |
| `src/background/jobs/mp3-postprocessor.ts` | MP3 변환 후처리기(개인용) |
| `src/background/jobs/plan.ts` | 고른 화질에서 받을 트랙(재생 목록) 정하기 |
| `src/background/jobs/naming.ts`, `progress.ts`, `notify.ts` | 파일 이름, 속도 계산, 완료 알림 |
| `src/background/jobs/index.ts` | 바깥에 보이는 작업 API와 `installJobs()`(실행기 등록 순서) |
| `src/background/site-rules.ts` | 사이트별 받기 막음 규칙 표 (지금은 Suno) |
| `src/background/engine-client.ts` | 엔진 호출. Chrome은 offscreen 문서(`offscreenCall`), Firefox는 백그라운드 페이지 안 호스트 |
| `src/background/store.ts` | 상태 보관, 디스크 저장·복원(끝나지 않은 작업 포함) |
| `src/background/detector.ts` | 네트워크·페이지 메시지로 영상 감지, 페이지 메타(제목·썸네일) |
| `src/background/youtube.ts` | yt-dlp 대상 사이트 항목, 목록 밖 사이트 자동 확인(autoProbe) |
| `src/background/close-guard.ts` | 브라우저 녹화 중인 탭에 닫기 확인창 켜기 |
| `src/background/save-target.ts` | 엔진 결과를 컴패니언으로 고른 위치에 쓰기 |
| `src/engine/worker.ts` | 조각 받기, 트랙 파일 기록, 합치기(mergeSinks), 녹화 복구(recoverJob) |
| `src/engine/opfs.ts` | OPFS 파일 쓰기·읽기(없으면 메모리) |
| `src/engine/track-sink.ts` | 컨테이너 판별, TS→fMP4 변환(mux.js), 타임라인 보정 |
| `src/engine/host.ts` | 워커 띄우기, 결과 blob URL, 임시 파일 정리 |
| `src/background/tab-audio.ts` | 탭 소리 녹음(개인용 Chrome): 녹음 상태, offscreen 녹음기 호출, WAV 저장 |
| `src/offscreen/tab-audio.ts` | 탭 소리 녹음기: tabCapture 스트림을 MediaStreamTrackProcessor로 받아 float32 WAV로 OPFS(`vka-<id>.wav`)에 기록 |
| `src/shared/wav.ts` | 32비트 float WAV 머리말, 채널 묶기 |
| `companion/host.mjs` | 네이티브 메시징 명령 처리(probe, download, recStart 등) |
| `companion/recorder.mjs` | 브라우저와 따로 도는 yt-dlp 생방송 녹화기 |
| `companion/targets.mjs` | 저장 창에서 고른 경로 기록 |
| `companion/mcp.mjs` | AI 에이전트용 MCP 서버 |

### 2.2 생방송 녹화

녹화 경로는 두 가지다.

| 경로 | 동작 | 브라우저를 닫으면 |
|------|------|-------------------|
| 브라우저 녹화 (HLS/DASH 항목) | 엔진이 재생 목록을 다시 읽으며 조각을 `vkl-<작업>-t<n>` OPFS 파일에 기록 | 녹화가 멈춘다. 다시 켜면 남은 파일로 복구해 저장 |
| yt-dlp 녹화 (추천 항목, 개인용) | 컴패니언이 WMI로 `recorder.mjs`를 브라우저 밖에서 띄움. `.ts`로 직접 기록 | 녹화가 계속된다. 다시 켜면 `recAttach`로 이어 본다 |

- 녹화 작업은 동시 다운로드 수에 세지 않는다.
- 같은 탭·같은 페이지의 방송은 한 번만 녹화한다(`recordingOf`). 같은 저장 위치를 쓰는 작업이 겹치면 모두 번호 붙이기로 바꾼다.
- 녹화기 상태 파일: `%LOCALAPPDATA%\VidKeep\rec\<id>.job.json / .status.json / .stop / .cancel`.
- 녹화기는 yt-dlp가 도중에 끝나면 방송이 끝났다는 문구가 나오거나 3분 동안 받지 못할 때까지 다시 접속하고, 파일들을 ffmpeg concat으로 이어 MP4로 만든다.

### 2.3 저장

- 개인용 빌드에서 "저장 위치 먼저 고르기"가 켜져 있으면, 다운로드를 누를 때 컴패니언이 Windows 저장 창을 띄운다. 컴패니언은 고른 경로에만 쓴다.
- 고른 경로는 `%LOCALAPPDATA%\VidKeep\companion.json`에 기록한다. 아직 파일이 없는 경로도 3일간 기억해, 브라우저를 다시 켠 뒤 복구·이어받기 결과를 그 위치에 쓸 수 있다.

### 2.4 작업 실행 구조와 확장 방법

작업 수명 관리(`lifecycle.ts`)는 `JobRunner` 인터페이스에만 의존한다. 실행기는 `installJobs()`가 등록하고, 앞에 등록한 실행기가 먼저 작업을 맡는다(`handles`). 실행기가 끝난 뒤 정리(엔진 파일 지우기, 헤더 규칙 지우기, 브라우저 다운로드 잊기)는 `onJobFinished`·`onJobRemoved` 갈고리로 각 실행기가 직접 등록한다.

- 새 받기 방식(예: 다른 외부 도구): `JobRunner`를 구현하고 `installJobs()`에 등록한다. `lifecycle.ts`는 고치지 않는다.
- 새 후처리(예: 탭 소리 WAV 압축): `PostProcessor`를 구현하고 `registerPostProcessor`로 등록한다.
- 새 사이트 막음 규칙: `site-rules.ts`의 `BLOCK_RULES`에 줄을 더한다.

```mermaid
classDiagram
  direction TB
  class Lifecycle["jobs/lifecycle"] {
    +enqueue(media, variant)
    +pump()
    +completeJob(job)
    +fail(job, error)
    +cancelJob(id)
    +registerRunner(r)
    +registerPostProcessor(p)
    +onJobFinished(fn)
    +onJobRemoved(fn)
  }
  class JobRunner {
    <<interface>>
    +handles(job) bool
    +start(job, variant)
    +cancel(job, prevState)
    +stopLive(job)
    +fallback(job, error) bool
    +runsOutsideBrowser(job) bool
  }
  class PostProcessor {
    <<interface>>
    +applies(job) bool
    +run(job)
  }
  class EngineRunner["engineRunner (HLS/DASH/파일)"]
  class YtdlpRunner["ytdlpRunner (개인용)"]
  class Mp3["mp3PostProcessor (개인용)"]
  class BrowserDownload["browser-download"]
  class EngineClient["engine-client"]
  class Companion["companion (네이티브 메시징)"]
  class Store["store (state)"]
  Lifecycle o--> "*" JobRunner
  Lifecycle o--> "*" PostProcessor
  Lifecycle --> Store
  EngineRunner ..|> JobRunner
  YtdlpRunner ..|> JobRunner
  Mp3 ..|> PostProcessor
  EngineRunner --> EngineClient
  EngineRunner --> BrowserDownload
  YtdlpRunner --> Companion
  Mp3 --> Companion
```

### 2.5 구성 요소 전체 그림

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

### 2.6 이름 규칙

| 대상 | 규칙 | 예 |
|------|------|----|
| 파일 | kebab-case. 실행기는 `-runner`, 후처리기는 `-postprocessor`, 화면 조각은 `-view` | `engine-runner.ts`, `mp3-postprocessor.ts`, `jobs-view.ts` |
| 상수 | UPPER_SNAKE_CASE. 수량에는 단위를 붙인다: 시간 `_MS`/`_SEC`, 크기 `_BYTES`. 한계값은 `<대상>_MAX`/`_MIN` | `POLL_INTERVAL_MS`, `PIECE_MAX_BYTES`, `TITLE_MAX` |
| 다른 문맥 호출 | `<대상>Call` | `engineCall`, `companionCall`, `offscreenCall` |
| 초기 등록 | `install<기능>` (한 번만 부른다) | `installJobs`, `installTabAudio` |
| 조회 | `<대상>Of`, `<대상>For` | `recordingOf`, `blockedReasonFor` |
| 공용 표시 값 | 문자열을 직접 쓰지 않고 `shared/types.ts`의 상수를 쓴다 | `CANCELED_ERROR`, `FINAL_STATES` |

모든 소스 파일은 첫 줄에 그 파일이 맡는 일을 한 줄 주석으로 적는다.

변경 배경, 측정 결과, 원인-결과-조치는 [docs/tab-audio-and-jobs-refactor.md](docs/tab-audio-and-jobs-refactor.md)에 있다.

## 3. 현재 상태

| 항목 | 상태 | 비고 |
|------|------|------|
| 브라우저 녹화 복구 | 구현 완료 | e2e-recover 통과. 실제 사이트 미검증 |
| yt-dlp 녹화 재접속·멈춤 감지 | 구현 완료 | test-rec 통과(yt-dlp 강제 종료로 재현). 실제 망 끊김 미검증 |
| yt-dlp 실패 시 브라우저 녹화 전환 | 구현 완료 | 시험 서버의 쿠키 필요 방송으로 검증 |
| 녹화 시간 표시 | 구현 완료 | |
| 같은 방송 중복 녹화 방지 | 구현 완료 | |
| 탭 소리 녹음 (개인용 Chrome) | 1단계 구현 | e2e-tabaudio 통과(헤드리스). 실제 PC·DRM 사이트 미검증. 브라우저가 꺼질 때 복구, 압축 저장(FLAC은 float를 담지 못하므로 WavPack 등 검토), Firefox(WASAPI) 미구현 |
| yt-dlp 자동 확인(목록 밖 사이트) | 완료 | 치지직 라이브, TED 실사이트 확인 |
| 치지직 yt-dlp 녹화 | 완료 | 480p 실녹화 확인 |
| 라이브 30분 나눠 저장 | 보류 | 사용자 요청으로 제거. 브라우저가 꺼질 때의 손실은 녹화 복구로 대신함 |
| Firefox 서명 | 구현 중 | 0.3.7까지 AMO 검토 대기, 0.3.8 미제출 |
