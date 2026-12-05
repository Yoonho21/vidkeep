// 백그라운드, 엔진, UI가 함께 쓰는 자료형

declare global {
  const __BROWSER__: "chrome" | "firefox";
  const __VERSION__: string;
  /** 개인용 빌드(유튜브 + 컴패니언) */
  const __PERSONAL__: boolean;
}

export type MediaKind = "hls" | "dash" | "http" | "youtube";
export type HeaderList = [string, string][];

/** 사용자가 고를 수 있는 화질/트랙 조합 */
export interface Variant {
  id: string;
  label: string;
  width?: number;
  height?: number;
  bandwidth?: number;
  codecs?: string;
  /** HLS: 미디어 플레이리스트 URL, DASH: Representation 식별자 */
  video?: string;
  audio?: string;
  audioLang?: string;
  audioOnly?: boolean;
}

export interface DetectedMedia {
  id: string;
  tabId: number;
  kind: MediaKind;
  url: string;
  pageUrl?: string;
  title?: string;
  thumbnail?: string;
  mime?: string;
  ext?: string;
  size?: number;
  /** 초 단위 길이. 라이브면 -1 */
  duration?: number;
  drm: boolean;
  drmReason?: string;
  variants: Variant[];
  headers: HeaderList;
  detectedAt: number;
  source: "network" | "dom" | "sniff";
  live?: boolean;
  /** 감지했지만 받을 수 없는 이유 (예: 지원하지 않는 사이트) */
  blockedReason?: string;
}

export interface ByteRange {
  offset: number;
  length: number;
}

export interface SegmentRef {
  url: string;
  range?: ByteRange;
  /** HLS AES-128 (identity) */
  key?: { uri: string; iv?: number[] };
  init?: { url: string; range?: ByteRange; key?: { uri: string; iv?: number[] } };
  seq: number;
  duration?: number;
  /** HLS #EXT-X-DISCONTINUITY: 이 세그먼트부터 시각·인코딩이 새로 시작될 수 있음 */
  disc?: boolean;
  /** 조각 정보 없이 완성된 파일 하나 (DASH BaseURL만 있는 경우 등) */
  wholeFile?: boolean;
}

export interface TrackPlan {
  role: "muxed" | "video" | "audio";
  segments: SegmentRef[];
  /** 라이브 HLS: 주기적으로 다시 읽을 플레이리스트 */
  livePlaylist?: string;
  targetDuration?: number;
}

export interface JobPlan {
  jobId: string;
  kind: MediaKind;
  tracks: TrackPlan[];
  /** 최종 확장자 */
  ext: string;
  audioOnly: boolean;
  /** fetch에 직접 넣을 수 있는 헤더 (Authorization 등) */
  fetchHeaders: HeaderList;
  segmentConcurrency: number;
  duration?: number;
  live: boolean;
}

export type JobState = "queued" | "preparing" | "downloading" | "muxing" | "saving" | "done" | "error" | "canceled";

export interface JobInfo {
  jobId: string;
  mediaId: string;
  tabId: number;
  title: string;
  filename: string;
  kind: MediaKind;
  variantLabel: string;
  state: JobState;
  percent?: number;
  bytes: number;
  /** 바이트/초 */
  speed?: number;
  segmentsDone?: number;
  segmentsTotal?: number;
  live?: boolean;
  error?: string;
  downloadId?: number;
  /** 컴패니언이 직접 저장한 파일 경로 (유튜브) */
  localPath?: string;
  /** 다운로드를 누를 때 저장 창에서 미리 고른 위치 (개인용 빌드, 컴패니언) */
  targetPath?: string;
  createdAt: number;
  finishedAt?: number;
  warnings?: string[];
  /** 썸네일 주소 (찾은 영상 카드와 같은 것) */
  thumbnail?: string;
  /** AI(MCP)가 시작한 작업 */
  byAi?: boolean;
}

/** 대기열 항목 (UI에 보내는 모양) */
export interface QueueItem {
  qid: string;
  tabId: number;
  mediaId: string;
  variantId: string;
  variantLabel: string;
  audioOnly: boolean;
  title: string;
  kind: MediaKind;
  thumbnail?: string;
  pageUrl?: string;
  duration?: number;
  size?: number;
  live?: boolean;
  /** 화질 바꾸기용 */
  variants: { id: string; label: string; audioOnly?: boolean }[];
  addedAt: number;
  /** 브라우저를 다시 켠 뒤 복원됨 (쿠키 등 일부 헤더 없음) */
  restored?: boolean;
}

export interface Settings {
  maxConcurrent: number;
  segmentConcurrency: number;
  container: "mp4" | "mkv";
  subfolder: string;
  saveAs: boolean;
  minSizeKB: number;
  sniffPages: boolean;
  notify: boolean;
  preferredAudioLang: string;
  /** 개인용 빌드에서 저장 위치 묻기를 기본으로 켰는가 (한 번만) */
  askFirstDefaulted?: boolean;
  /** 동시 조각 수 기본값을 4→6으로 올리는 일을 했는가 (한 번만) */
  speedDefaulted?: boolean;
  /** AI(MCP)가 컴패니언을 거쳐 VidKeep을 쓰도록 허용 (개인용 빌드) */
  aiControl: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  maxConcurrent: 3,
  segmentConcurrency: 6,
  container: "mp4",
  subfolder: "VidKeep",
  saveAs: false,
  minSizeKB: 300,
  sniffPages: true,
  notify: true,
  preferredAudioLang: "ko",
  aiControl: false,
};

/** 엔진(워커)이 보내는 진행 상황 */
export interface EngineProgress {
  jobId: string;
  state: JobState;
  bytes: number;
  segmentsDone: number;
  segmentsTotal: number;
  percent?: number;
  warnings?: string[];
}

export interface EngineResult {
  jobId: string;
  /** OPFS 안 결과 파일 이름 */
  opfsName: string;
  ext: string;
  size: number;
  warnings: string[];
  /** OPFS를 쓸 수 없을 때 워커 → 호스트로만 전달 (runtime 메시지로는 보내지 않음) */
  blob?: Blob;
}
