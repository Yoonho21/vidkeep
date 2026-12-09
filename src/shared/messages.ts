// 확장 안 문맥(UI, 백그라운드, 콘텐츠 스크립트, offscreen) 사이에 오가는 메시지 형식
import type { DetectedMedia, EngineProgress, EngineResult, JobInfo, JobPlan, QueueItem, Settings } from "./types";

/** UI → 백그라운드 */
export type UiRequest =
  | { type: "ui.getState"; tabId: number }
  | { type: "ui.download"; tabId: number; mediaId: string; variantId: string; audioOnly?: boolean }
  | { type: "ui.cancel"; jobId: string }
  | { type: "ui.stopLive"; jobId: string }
  | { type: "ui.retry"; jobId: string }
  | { type: "ui.removeJob"; jobId: string }
  | { type: "ui.clearFinished"; incognito?: boolean }
  | { type: "ui.dismissMedia"; tabId: number; mediaId: string }
  | { type: "ui.rescan"; tabId: number }
  | { type: "ui.openFile"; downloadId: number }
  | { type: "ui.showFile"; downloadId: number }
  | { type: "ui.openLocal"; jobId: string }
  | { type: "ui.showLocal"; jobId: string }
  | { type: "ui.setSettings"; patch: Partial<Settings> }
  | { type: "ui.openSidePanel"; windowId?: number }
  | { type: "ui.queueAdd"; tabId: number; mediaId: string; variantId: string; audioOnly?: boolean }
  | { type: "ui.queueAddAll"; tabId: number }
  | { type: "ui.queueRemove"; qid: string }
  | { type: "ui.queueMove"; qid: string; delta: number }
  | { type: "ui.queueSetVariant"; qid: string; variantId: string }
  | { type: "ui.queueClear"; incognito?: boolean }
  | { type: "ui.queueStart"; incognito?: boolean }
  /** 탭 소리 녹음 (Chrome 개인용). streamId는 팝업이 chrome.tabCapture.getMediaStreamId로 받는다 */
  | { type: "ui.audioStart"; tabId: number; streamId: string }
  | { type: "ui.audioStop"; tabId: number };

export interface UiState {
  tabId: number;
  media: DetectedMedia[];
  jobs: JobInfo[];
  queue: QueueItem[];
  settings: Settings;
  pageUsesEme: boolean;
  /** 이 화면이 시크릿 창의 것인가 (목록은 그 창 종류의 것만 담긴다) */
  incognito: boolean;
  browser: "chrome" | "firefox";
  version: string;
  /** AI(MCP) 연결 상태 (개인용 빌드) */
  ai?: AiStatus;
  /** 탭 소리 녹음을 쓸 수 있는 빌드인가 (Chrome 개인용) */
  tabAudio?: boolean;
  /** 이 탭에서 진행 중인 소리 녹음 */
  audioRec?: TabAudioInfo;
}

export interface TabAudioInfo {
  recId: string;
  startedAt: number;
  /** 브라우저가 넘겨준 실제 샘플링 레이트 (첫 소리 조각을 받은 뒤 채워짐) */
  sampleRate?: number;
  channels?: number;
}

/** 백그라운드 ↔ offscreen 문서의 탭 소리 녹음기 (Chrome) */
export type TabAudioCommand =
  | { cmd: "start"; recId: string; streamId: string }
  | { cmd: "stop"; recId: string }
  | { cmd: "release"; recId: string }
  | { cmd: "list" };

export interface TabAudioResult {
  recId: string;
  /** 결과 파일 (blob: URL). 녹음된 소리가 없으면 비어 있다 */
  blobUrl?: string;
  sampleRate: number;
  channels: number;
  frames: number;
  /** 소리 조각의 시각이 건너뛴 횟수 (확인용. 무음을 채우지 않는다) */
  gaps: number;
  /** 가장 큰 샘플 절댓값. 1을 넘으면 float라 잘리지 않고 그대로 담겼다는 뜻 */
  peak: number;
  /** 스스로 끝난 이유 (탭 닫힘, 크기 한도 등) */
  reason?: string;
  error?: string;
}

export type TabAudioEvent =
  | { ev: "format"; recId: string; sampleRate: number; channels: number }
  | { ev: "ended"; result: TabAudioResult };

export interface AiStatus {
  on: boolean;
  /** 컴패니언이 로컬 통로를 열었는가 */
  listening: boolean;
  error?: string;
  /** MCP 서버 스크립트 경로 (등록 명령 안내용) */
  script?: string;
}

/** 콘텐츠 스크립트 → 백그라운드 */
export interface DomMediaItem {
  url: string;
  tag: "video" | "audio" | "source";
  poster?: string;
}
export type ContentMessage =
  | { type: "page.media"; items: DomMediaItem[]; title: string; thumbnail?: string; pageUrl: string }
  | { type: "page.sniff"; url: string; kind: "hls" | "dash"; pageUrl: string }
  /** 네이버 영상 플레이어(치지직 클립 등)의 화질별 MP4 */
  | { type: "page.nvod"; title?: string; mp4s: { url: string; height?: number }[]; pageUrl: string }
  | { type: "page.eme"; keySystem: string; pageUrl: string }
  | { type: "page.meta"; title: string; thumbnail?: string; pageUrl: string };

/** 백그라운드 ↔ 엔진 호스트 (Chrome: offscreen 문서, Firefox: 같은 백그라운드 페이지) */
export type EngineCommand =
  | { cmd: "start"; plan: JobPlan }
  | { cmd: "cancel"; jobId: string }
  | { cmd: "stopLive"; jobId: string }
  | { cmd: "recover"; jobId: string; roles: ("muxed" | "video" | "audio")[]; ext: string; audioOnly: boolean }
  | { cmd: "release"; jobId: string; opfsName: string; blobUrl?: string }
  | { cmd: "makeBlobUrl"; opfsName: string; ext: string }
  | { cmd: "ping" };

export type EngineEvent =
  | { ev: "progress"; p: EngineProgress }
  | { ev: "done"; r: EngineResult; blobUrl: string }
  | { ev: "failed"; jobId: string; error: string };

/** 워커 내부 메시지 */
export type WorkerIn =
  | { cmd: "start"; plan: JobPlan }
  | { cmd: "cancel"; jobId: string }
  | { cmd: "stopLive"; jobId: string }
  | { cmd: "recover"; jobId: string; roles: ("muxed" | "video" | "audio")[]; ext: string; audioOnly: boolean };
export type WorkerOut =
  | { ev: "progress"; p: EngineProgress }
  | { ev: "done"; r: EngineResult }
  | { ev: "failed"; jobId: string; error: string };
