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
  /** 음성만 받을 때 저장 형식 (shared/choices.ts의 음성 선택지) */
  audioFormat?: "m4a" | "mp3";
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
  /** kind가 youtube(yt-dlp로 받음)일 때 사이트 이름 (YouTube, Vimeo 등) */
  site?: string;
  /** yt-dlp 쪽을 추천: 목록 맨 위에 두고 "추천" 표시 */
  preferred?: boolean;
  /** 사이트 목록(sites.mjs)에 없지만 yt-dlp가 받을 수 있다고 자동 확인한 페이지 */
  ytdlpAuto?: boolean;
  /** 팝업에 보낼 때만: 이 방송을 지금 녹화하고 있다 (같은 방송을 두 번 녹화하지 않게) */
  recording?: boolean;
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
  /** 시크릿 창의 작업: 일반 프로필의 쿠키를 붙이지도, 받은 쿠키를 저장하지도 않는다 (credentials: "omit") */
  incognito?: boolean;
  /** 단일 파일: 결과(받는 중) 파일 이름. 이어받기용은 "vkr-"로 시작해 엔진이 시작할 때 지우지 않는다 */
  outName?: string;
  /** 단일 파일 이어받기: 지난번에 받아 둔 위치 (없으면 처음부터) */
  resume?: HttpCheckpoint;
}

/**
 * 단일 파일을 어디까지 받았는지 (브라우저를 다시 켠 뒤 이어받기용).
 * parallel: 앞부분(확인용)을 받은 뒤 piece 크기로 나눈 조각 중 끝난 번호들. seq: 앞에서부터 size바이트까지
 */
export type HttpCheckpoint =
  | { mode: "parallel"; total: number; start: number; piece: number; done: number[] }
  | { mode: "seq"; size: number; total?: number };

export type JobState = "queued" | "preparing" | "downloading" | "muxing" | "saving" | "done" | "error" | "canceled";

/** 실제로 일을 하는 중인 상태 (동시 다운로드 수를 셀 때) */
export const RUNNING_STATES: ReadonlySet<JobState> = new Set(["preparing", "downloading", "muxing", "saving"]);
/** 아직 끝나지 않은 상태 (순서를 기다리는 queued 포함) */
export const ACTIVE_STATES: ReadonlySet<JobState> = new Set(["queued", ...RUNNING_STATES]);
/** 끝난 상태 */
/** 작업이 사용자 취소로 끝났음을 알리는 오류 값 (엔진·실행기·작업 관리가 함께 쓴다) */
export const CANCELED_ERROR = "canceled";

export const FINAL_STATES: ReadonlySet<JobState> = new Set(["done", "error", "canceled"]);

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
  /** 생방송 녹화를 시작한 시각 (녹화 시간 표시) */
  startedAt?: number;
  /** 브라우저가 갑자기 꺼져 끊긴 녹화를 다시 켠 뒤 복구하는 중 */
  recovering?: boolean;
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
  /** 시크릿(사생활 보호) 창에서 시작한 작업: 일반 창 목록과 섞지 않고 디스크에 남기지 않는다 */
  incognito?: boolean;
  /** 브라우저를 다시 켜서 멈춘 작업. "resume": 받던 곳부터 이어받을 수 있음, "restart": 처음부터 다시 받아야 함 */
  interrupted?: "resume" | "restart";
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
  /** 시크릿 창에서 담은 항목 */
  incognito?: boolean;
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
  /** 개인용: 영상을 찾은 페이지가 yt-dlp로 받을 수 있는 사이트인지 자동으로 확인 */
  autoYtdlp: boolean;
}

/**
 * 정보가 없는 화질(해상도·비트레이트를 모르는 것, 목록 파일이 하나뿐인 것)의 이름.
 * 화면에 보이는 글자이면서, 파일 이름·목록에 화질 표시를 붙일지 판단하는 데도 쓴다.
 * 작업·대기열 기록에 저장되므로 바꾸면 예전 기록과 다르게 보인다.
 */
export const DEFAULT_VARIANT_LABEL = "기본";
/** 화질 이름이 알려 주는 것이 없는가 (붙여 보여 줄 필요가 없는가) */
export const isDefaultVariantLabel = (label: string | undefined) => !label || label === DEFAULT_VARIANT_LABEL;

/**
 * 숫자 설정의 허용 범위 [최소, 최대]. 저장할 때 이 범위로 자르고, 설정 화면 입력 칸도 이 범위를 쓴다.
 * 컴패니언(companion/lib.mjs의 SETTING_LIMITS)의 MCP 도구 설명과 같아야 한다 (단위 시험이 확인).
 */
export const SETTING_LIMITS = {
  maxConcurrent: [1, 8],
  segmentConcurrency: [1, 12],
  minSizeKB: [0, 100_000],
} as const satisfies Partial<Record<keyof Settings, readonly [number, number]>>;
/** 하위 폴더 이름의 최대 길이 (AI가 바꿀 때) */
export const SUBFOLDER_MAX_LENGTH = 100;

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
  autoYtdlp: true,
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
  /** 단일 파일: 디스크에 확실히 써 둔 지점 (이어받기용) */
  checkpoint?: HttpCheckpoint;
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
