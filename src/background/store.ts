// 백그라운드 상태: 탭별 감지 미디어, 작업 목록, 설정
// Chrome 서비스 워커는 언제든 꺼질 수 있으므로 storage.session(메모리 전용)에 저장해 둔다.
// 쿠키가 들어 있을 수 있는 헤더는 storage.local(디스크)에 절대 쓰지 않는다.
import type { DetectedMedia, JobInfo, QueueItem, Settings } from "../shared/types";
import { DEFAULT_SETTINGS } from "../shared/types";
import { api } from "../shared/util";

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
}

export interface QueueInternal extends QueueItem {
  /** 담을 당시의 미디어 정보 (탭을 닫거나 옮겨도 받을 수 있게) */
  src: DetectedMedia;
}

/** 디스크(storage.local)에 써도 되는 헤더만 남긴다. 쿠키·인증 토큰은 메모리 저장소에만 둔다 */
const SAFE_HEADERS = new Set(["referer", "origin", "user-agent", "accept", "accept-language"]);
function diskSafe(q: QueueInternal): QueueInternal {
  return { ...q, src: { ...q.src, headers: q.src.headers.filter(([k]) => SAFE_HEADERS.has(k.toLowerCase())) } };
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

type ChangeListener = (tabId?: number) => void;
const listeners = new Set<ChangeListener>();
export function onChange(l: ChangeListener) {
  listeners.add(l);
  return () => listeners.delete(l);
}

let saveTimer: any;
export function changed(tabId?: number) {
  for (const l of listeners) l(tabId);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 300);
}

async function save() {
  const media: Record<string, DetectedMedia[]> = {};
  for (const [t, m] of state.media) media[t] = [...m.values()];
  const child: Record<string, string[]> = {};
  for (const [t, s] of state.childUrls) child[t] = [...s];
  const meta = Object.fromEntries(state.meta);
  const jobs = [...state.jobs.values()];
  try {
    await api.storage.session.set({ media, child, meta, jobs, queue: state.queue });
    // 대기열은 브라우저를 다시 켜도 남도록 로컬에도 (안전한 헤더만)
    await api.storage.local.set({ queue: state.queue.map(diskSafe) });
    // 끝난 작업 기록은 다음 실행에도 보이도록 (헤더 없이) 로컬에 최대 50개
    const history = jobs
      .filter((j) => j.state === "done")
      .slice(-50)
      .map(({ blobUrl, opfsName, src, ...rest }) => rest);
    await api.storage.local.set({ history });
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
    const { history } = (await api.storage.local.get("history")) as any;
    for (const j of (history ?? []) as JobInternal[]) state.jobs.set(j.jobId, j);
  }
}

export async function setSettings(patch: Partial<Settings>) {
  const s = { ...state.settings, ...patch };
  s.maxConcurrent = clampInt(s.maxConcurrent, 1, 8, 3);
  s.segmentConcurrency = clampInt(s.segmentConcurrency, 1, 12, 6);
  s.minSizeKB = clampInt(s.minSizeKB, 0, 100000, 300);
  s.aiControl = !!s.aiControl;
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
  state.media.delete(tabId);
  state.childUrls.delete(tabId);
  state.meta.delete(tabId);
  changed(tabId);
}
