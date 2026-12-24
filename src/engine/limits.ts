// 다운로드 엔진의 시간·크기 기준. 값을 바꿀 때는 이 파일만 고친다.

/** 응답이 이 시간 동안 한 바이트도 오지 않으면 끊고 다시 시도한다 */
export const STALL_MS = 30_000;

/** HLS/DASH 조각: 다시 시도 전 기다림 (500ms에서 두 배씩, 최대 8초) */
export const SEGMENT_RETRY_BASE_MS = 500;
export const SEGMENT_RETRY_MAX_MS = 8_000;
/** 단일 파일(한 연결로 받기): 다시 시도 전 기다림 (1초에서 두 배씩, 최대 10초) */
export const FILE_RETRY_BASE_MS = 1_000;
export const FILE_RETRY_MAX_MS = 10_000;
/** 단일 파일(나눠 받기): 받은 크기가 맞지 않을 때 다시 요청하기 전 기다림 */
export const PIECE_RETRY_WAIT_MS = 500;

/** 다시 시도 n번째(0부터)의 기다림: base에서 두 배씩 늘리되 max를 넘지 않는다 */
export const backoffMs = (attempt: number, base: number, max: number) => Math.min(base * 2 ** attempt, max);

/**
 * 다시 요청해도 소용없는 HTTP 상태인가: 4xx 중 408(요청 시간 초과)과 429(요청이 너무 많음)를 뺀 것.
 * 5xx와 408·429는 잠시 뒤 다시 시도한다.
 */
export const isPermanentHttpError = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;

/** 진행 상황을 백그라운드에 보내는 최소 간격 */
export const PROGRESS_INTERVAL_MS = 400;

/** 생방송 녹화: 받은 조각을 디스크에 확실히 써 두는 간격 (브라우저가 갑자기 꺼져도 복구할 수 있게) */
export const LIVE_FLUSH_MS = 5_000;
/** 생방송 재생 목록을 다시 읽는 간격: 조각 길이(targetDuration)의 절반, 최소 1초 */
export const LIVE_POLL_MIN_MS = 1_000;
export const LIVE_POLL_FRACTION = 0.5;
/** 재생 목록에 조각 길이가 없을 때 쓰는 값(초) */
export const LIVE_DEFAULT_TARGET_SEC = 6;

/** 조각을 미리 받아 두는 최대 수 (조각이 1~10MB 정도라 메모리를 제한한다), 연결 하나당 미리 받는 수 */
export const LOOKAHEAD_MAX = 32;
export const LOOKAHEAD_PER_CONNECTION = 3;

/** 맨 앞 조각을 한 번 더 요청하는 기준: 기록이 없으면 15초, 있으면 중앙값의 3배(최소 4초) */
export const HEDGE_FIRST_MS = 15_000;
export const HEDGE_MIN_MS = 4_000;
export const HEDGE_MEDIAN_FACTOR = 3;

/** 이전 실행이 남긴 OPFS 파일을 지우는 기준 (마지막으로 바뀐 뒤) */
const DAY_MS = 24 * 3600e3;
/** "vkr-"(이어받기용 단일 파일) */
export const KEEP_RESUME_FILES_MS = 14 * DAY_MS;
/** "vkl-"(생방송 녹화 트랙), "vka-"(탭 소리 녹음) */
export const KEEP_RECORDING_FILES_MS = 3 * DAY_MS;
