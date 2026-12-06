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
  | { type: "ui.queueStart"; incognito?: boolean };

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
}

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
