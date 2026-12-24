// 백그라운드 상태: 탭별 감지 미디어, 작업 목록, 설정
// Chrome 서비스 워커는 언제든 꺼질 수 있으므로 storage.session(메모리 전용)에 저장해 둔다.
// 쿠키가 들어 있을 수 있는 헤더는 storage.local(디스크)에 절대 쓰지 않는다.
// 시크릿 창의 작업·대기열은 일반 창 목록과 나누고, 디스크에 쓰지 않으며, 시크릿 창을 모두 닫으면 지운다.
import type { DetectedMedia, HttpCheckpoint, JobInfo, QueueItem, Settings } from "../shared/types";
import { ACTIVE_STATES, DEFAULT_SETTINGS, SETTING_LIMITS } from "../shared/types";
import { api } from "../shared/util";
import { createSaveScheduler } from "./save-scheduler";

export interface TabMeta {
  title?: string;
  thumbnail?: string;
  pageUrl?: string;
  eme?: boolean;
}

export interface JobInternal extends JobInfo {
  /** 요청 당시 미디어 정보(헤더 포함). 디스크에는 저장하지 않는다 */
  src?: DetectedMedia;
  variantId: string;
  audioOnly: boolean;
  /** 파일 이름이 페이지 제목에서 왔는가 (저장 직전에 최신 제목으로 갱신) */
  titleFromPage?: boolean;
  opfsName?: string;
  blobUrl?: string;
  ext?: string;
  lastBytes?: number;
  lastTick?: number;
  /** 고른 위치로 옮기는 중 */
  moving?: boolean;
  /** 폴더만 고른 경우(대기열 모두 받기): 같은 이름이 있으면 번호를 붙인다 */
  uniqueTarget?: boolean;
  // ---------- 브라우저를 다시 켠 뒤 이어받기 ----------
  /** 단일 파일: 엔진이 받는 중인 파일 이름 ("vkr-", 엔진이 시작할 때 지우지 않음) */
  resumeName?: string;
  /** 단일 파일: 디스크에 써 둔 지점 */
  checkpoint?: HttpCheckpoint;
  /** 유튜브: 컴패니언이 정한 저장 이름 (같은 이름으로 다시 받으면 yt-dlp가 .part에 이어 붙인다) */
  ytBase?: string;
  /** 유튜브: 받기 시작할 때의 하위 폴더 (설정을 바꿔도 같은 곳에서 이어받게) */
  ytSubfolder?: string;
  /** 이번 시작이 이어받기인가 */
  resuming?: boolean;
  // ---------- 브라우저가 갑자기 꺼진 생방송 녹화 복구 ----------
  /** 브라우저 녹화: 엔진이 남긴 트랙 파일("vkl-")을 다시 합칠 때 필요한 정보 */
  recoverPlan?: { roles: ("muxed" | "video" | "audio")[]; ext: string; audioOnly: boolean };
}

// ---------- 작업을 밖으로 내보내는 모양 ----------
/** 화면(UI)에 보내는 작업 필드. JobInfo의 필드를 빠짐없이 적는다 (빠지면 아래 타입 검사가 실패한다) */
const PUBLIC_JOB_KEYS = [
  "jobId", "mediaId", "tabId", "title", "filename", "kind", "variantLabel", "state", "percent", "bytes", "speed",
  "segmentsDone", "segmentsTotal", "live", "startedAt", "recovering", "error", "downloadId", "localPath", "targetPath",
  "createdAt", "finishedAt", "warnings", "thumbnail", "byAi", "incognito", "interrupted",
] as const satisfies readonly (keyof JobInfo)[];
type MissingPublicKey = Exclude<keyof JobInfo, (typeof PUBLIC_JOB_KEYS)[number]>;
const allPublicKeysListed: [MissingPublicKey] extends [never] ? true : MissingPublicKey = true;
void allPublicKeysListed;

/** 화면에 보내는 모양: JobInfo 필드만 (이어받기 정보·헤더 같은 내부 필드는 보내지 않는다) */
export function toPublicJob(j: JobInternal): JobInfo {
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_JOB_KEYS) if (j[k] !== undefined) out[k] = j[k];
  return out as unknown as JobInfo;
}

/** 이번 실행 안에서만 뜻이 있는 필드 (엔진 임시 파일, 속도 계산 기준, 옮기는 중 표시). 디스크에 쓰지 않는다 */
type RuntimeOnlyKey = "blobUrl" | "opfsName" | "lastBytes" | "lastTick" | "moving";
function withoutRuntime(j: JobInternal): Omit<JobInternal, RuntimeOnlyKey> {
  const { blobUrl, opfsName, lastBytes, lastTick, moving, ...rest } = j;
  return rest;
}

/** 끝난 작업 기록으로 디스크에 남기는 모양 (요청 헤더가 든 src는 뺀다) */
export function toHistoryJob(j: JobInternal) {
  const { src, ...rest } = withoutRuntime(j);
  return rest;
}

/** 끝나지 않은 작업으로 디스크에 남기는 모양 (src의 헤더는 디스크에 써도 되는 것만) */
function toUnfinishedJob(j: JobInternal) {
  const rest = withoutRuntime(j);
  return { ...rest, src: rest.src && safeMedia(rest.src) };
}

export interface QueueInternal extends QueueItem {
  /** 담을 당시의 미디어 정보 (탭을 닫거나 옮겨도 받을 수 있게) */
  src: DetectedMedia;
}

/** 디스크(storage.local)에 써도 되는 헤더만 남긴다. 쿠키·인증 토큰은 메모리 저장소에만 둔다 */
const SAFE_HEADERS = new Set(["referer", "origin", "user-agent", "accept", "accept-language"]);
const safeMedia = (m: DetectedMedia): DetectedMedia => ({ ...m, headers: m.headers.filter(([k]) => SAFE_HEADERS.has(k.toLowerCase())) });
function diskSafe(q: QueueInternal): QueueInternal {
  return { ...q, src: safeMedia(q.src) };
}

/**
 * 브라우저를 다시 켜도 남길 끝나지 않은 작업 (시크릿·생방송 녹화 제외).
 * 쿠키 같은 헤더는 빼고 디스크에 쓴다. 다시 켜면 "멈춤"으로 보이고 이어받기(유튜브·단일 파일) 또는 다시 받기를 할 수 있다.
 */
function unfinishedToKeep(jobs: JobInternal[]) {
  return jobs
    // yt-dlp 녹화(kind youtube)는 브라우저와 따로 이어지므로 남겨 두었다가 다시 켜면 이어 본다
    // 브라우저 녹화도 남겨 두었다가 다시 켜면 그때까지 녹화한 부분을 복구한다 (recoverPlan)
    .filter((j) => !j.incognito && (!j.live || j.kind === "youtube" || !!j.recoverPlan) && j.src && (ACTIVE_STATES.has(j.state) || (j.state === "error" && j.interrupted)))
    .map(toUnfinishedJob);
}

/** 다시 켠 뒤 이 작업을 받던 곳부터 이어받을 수 있는가 */
function canResume(j: JobInternal) {
  if (j.interrupted) return j.interrupted === "resume";
  if (__PERSONAL__ && j.kind === "youtube") return true;
  if (j.resumeName && j.checkpoint) return true;
  // 브라우저 다운로드로 받던 단일 파일은 브라우저의 이어받기를 쓴다
  return j.kind === "http" && j.downloadId != null;
}

export const state = {
  media: new Map<number, Map<string, DetectedMedia>>(),
  /** 마스터 플레이리스트에 속한 하위 플레이리스트 URL (중복 표시 방지) */
  childUrls: new Map<number, Set<string>>(),
  meta: new Map<number, TabMeta>(),
  jobs: new Map<string, JobInternal>(),
  /** 대기열 (순서대로) */
  queue: [] as QueueInternal[],
  settings: { ...DEFAULT_SETTINGS } as Settings,
};

// ---------- 시크릿 창 구분 ----------
// 확장은 일반 창과 시크릿 창을 함께 맡으므로(spanning) 탭마다 시크릿인지 기억해 둔다
const privateTabs = new Set<number>();
export function notePrivateTab(tabId: number | undefined, incognito: boolean | undefined) {
  if (tabId == null || tabId < 0) return;
  if (incognito) privateTabs.add(tabId);
  else privateTabs.delete(tabId);
}
export function forgetPrivateTab(tabId: number) {
  privateTabs.delete(tabId);
}
export function isPrivateTab(tabId: number) {
  return privateTabs.has(tabId);
}
/** 같은 쪽(일반/시크릿) 항목인가 */
export const sameSpace = (x: { incognito?: boolean }, incognito: boolean) => !!x.incognito === incognito;

type ChangeListener = (tabId?: number) => void;
const listeners = new Set<ChangeListener>();
export function onChange(l: ChangeListener) {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** 상태 변화를 묶어 저장소에 쓰는 간격 */
const SAVE_DEBOUNCE_MS = 300;
/** 변화가 계속 와도(여러 작업의 진행 소식) 이 시간 안에는 한 번 저장한다. 이어받기 지점이 디스크에 남게 */
const SAVE_MAX_WAIT_MS = 2000;
const saveScheduler = createSaveScheduler(() => void save(), { debounceMs: SAVE_DEBOUNCE_MS, maxWaitMs: SAVE_MAX_WAIT_MS });
export function changed(tabId?: number) {
  for (const l of listeners) l(tabId);
  saveScheduler.request();
}

/** storage.local에 마지막으로 쓴 내용 (같으면 다시 쓰지 않는다) */
const lastLocal: Record<string, string> = {};
/** 지난번과 내용이 다른 항목만 storage.local에 쓴다 */
async function setLocalIfChanged(items: Record<string, unknown>) {
  const patch: Record<string, unknown> = {};
  const texts: Record<string, string> = {};
  for (const [k, v] of Object.entries(items)) {
    const text = JSON.stringify(v);
    if (lastLocal[k] === text) continue;
    patch[k] = v;
    texts[k] = text;
  }
  if (!Object.keys(patch).length) return;
  await api.storage.local.set(patch);
  Object.assign(lastLocal, texts);
}

/** 디스크에 남기는 끝난 작업 기록의 최대 수 */
const HISTORY_MAX = 50;

async function save() {
  const media: Record<string, DetectedMedia[]> = {};
  for (const [t, m] of state.media) media[t] = [...m.values()];
  const child: Record<string, string[]> = {};
  for (const [t, s] of state.childUrls) child[t] = [...s];
  const meta = Object.fromEntries(state.meta);
  const jobs = [...state.jobs.values()];
  try {
    await api.storage.session.set({ media, child, meta, jobs, queue: state.queue });
    // 끝난 작업 기록은 다음 실행에도 보이도록 (헤더 없이) 로컬에 최대 HISTORY_MAX개 (시크릿 창 것은 빼고)
    const history = jobs
      .filter((j) => j.state === "done" && !j.incognito)
      .slice(-HISTORY_MAX)
      .map(toHistoryJob);
    // 디스크에는 바뀐 항목만 쓴다 (진행률만 바뀐 동안 대기열·기록을 다시 쓰지 않게)
    await setLocalIfChanged({
      // 대기열은 브라우저를 다시 켜도 남도록 로컬에도 (안전한 헤더만, 시크릿 창 것은 빼고)
      queue: state.queue.filter((q) => !q.incognito).map(diskSafe),
      history,
      unfinished: unfinishedToKeep(jobs),
    });
  } catch (e) {
    console.warn("[VidKeep] 상태 저장 실패", e);
  }
}

export async function restore() {
  const { settings } = (await api.storage.local.get("settings")) as any;
  state.settings = { ...DEFAULT_SETTINGS, ...(settings ?? {}) };
  // 개인용 빌드: "다운로드 전에 저장 위치 묻기"를 기본으로 켠다. 이미 설치된 경우에도 한 번만 켜고, 그 뒤 사용자가 끄면 존중한다
  if (__PERSONAL__ && !state.settings.askFirstDefaulted) {
    state.settings.saveAs = true;
    state.settings.askFirstDefaulted = true;
    await api.storage.local.set({ settings: state.settings });
  }
  // 예전 기본값(4)을 그대로 쓰던 사용자는 새 기본값(6)으로 한 번만 올린다. 직접 바꾼 값은 그대로 둔다
  if (!state.settings.speedDefaulted) {
    if (state.settings.segmentConcurrency === 4) state.settings.segmentConcurrency = DEFAULT_SETTINGS.segmentConcurrency;
    state.settings.speedDefaulted = true;
    await api.storage.local.set({ settings: state.settings });
  }
  let restoredJobs = false;
  try {
    const s = (await api.storage.session.get(["media", "child", "meta", "jobs", "queue"])) as any;
    if (Array.isArray(s.queue)) state.queue = s.queue;
    for (const [t, list] of Object.entries<DetectedMedia[]>(s.media ?? {})) state.media.set(Number(t), new Map(list.map((m) => [m.id, m])));
    for (const [t, list] of Object.entries<string[]>(s.child ?? {})) state.childUrls.set(Number(t), new Set(list));
    for (const [t, m] of Object.entries<TabMeta>(s.meta ?? {})) state.meta.set(Number(t), m);
    for (const j of (s.jobs ?? []) as JobInternal[]) {
      state.jobs.set(j.jobId, j);
      restoredJobs = true;
    }
  } catch {
    /* storage.session 미지원 */
  }
  if (!state.queue.length) {
    const { queue } = (await api.storage.local.get("queue")) as any;
    if (Array.isArray(queue)) state.queue = queue.map((q: QueueInternal) => ({ ...q, restored: true }));
  }
  if (!restoredJobs) {
    const { history, unfinished } = (await api.storage.local.get(["history", "unfinished"])) as any;
    for (const j of (history ?? []) as JobInternal[]) state.jobs.set(j.jobId, j);
    // 브라우저가 꺼질 때 받던 작업: 멈춘 상태로 보여 주고 이어받기·다시 받기를 기다린다
    for (const j of (unfinished ?? []) as JobInternal[]) {
      if (__PERSONAL__ && j.kind === "youtube" && j.live && !j.interrupted) {
        // 브라우저를 닫은 동안에도 녹화기가 계속 녹화했다: 녹화 중으로 두고 reattachRecordings가 이어 본다
        state.jobs.set(j.jobId, { ...j, state: "downloading", speed: undefined });
        continue;
      }
      if (j.live && j.recoverPlan && j.kind !== "youtube") {
        // 브라우저 녹화가 갑자기 끊겼다: recoverRecordings가 엔진에 남은 녹화 파일을 합치게 한다
        state.jobs.set(j.jobId, { ...j, state: "muxing", recovering: true, speed: undefined, tabId: -1 });
        continue;
      }
      const resume = canResume(j);
      state.jobs.set(j.jobId, {
        ...j,
        state: "error",
        interrupted: resume ? "resume" : "restart",
        error: resume
          ? "브라우저를 다시 켜서 멈췄습니다. '이어받기'를 누르면 받던 곳부터 이어서 받습니다."
          : "브라우저를 다시 켜서 멈췄습니다. 이 형식(HLS/DASH)은 이어받을 수 없어 '다시 시도'하면 처음부터 받습니다.",
        speed: undefined,
        resuming: undefined,
        finishedAt: j.finishedAt ?? Date.now(),
      });
    }
  }
}

export async function setSettings(patch: Partial<Settings>) {
  const s = { ...state.settings, ...patch };
  for (const key of Object.keys(SETTING_LIMITS) as (keyof typeof SETTING_LIMITS)[]) {
    const [lo, hi] = SETTING_LIMITS[key];
    s[key] = clampInt(s[key], lo, hi, DEFAULT_SETTINGS[key]);
  }
  s.aiControl = !!s.aiControl;
  s.autoYtdlp = !!s.autoYtdlp;
  state.settings = s;
  await api.storage.local.set({ settings: s });
  changed();
}
function clampInt(v: any, lo: number, hi: number, d: number) {
  const n = Math.round(Number(v));
  return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
}

export function tabMedia(tabId: number): Map<string, DetectedMedia> {
  let m = state.media.get(tabId);
  if (!m) state.media.set(tabId, (m = new Map()));
  return m;
}
export function tabChildren(tabId: number): Set<string> {
  let s = state.childUrls.get(tabId);
  if (!s) state.childUrls.set(tabId, (s = new Set()));
  return s;
}

export function clearTab(tabId: number) {
  state.media.delete(tabId);
  state.childUrls.delete(tabId);
  const m = state.meta.get(tabId);
  if (m) state.meta.set(tabId, { ...m, eme: false });
  changed(tabId);
}

export function removeTab(tabId: number) {
  forgetPrivateTab(tabId);
  state.media.delete(tabId);
  state.childUrls.delete(tabId);
  state.meta.delete(tabId);
  changed(tabId);
}
