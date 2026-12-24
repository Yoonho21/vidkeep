// 작업 관리: 작업 만들기, 차례대로 시작(pump), 끝내기(완료·실패·취소), 다시 시도, 목록에서 지우기.
//  queued → preparing → downloading → muxing → saving → done / error / canceled
// 실제로 받는 일은 등록된 실행기(JobRunner)가 한다. 이 모듈은 실행기의 종류를 모른다 (runner.ts).
// 끝날 때 할 정리(엔진 임시 파일, 헤더 규칙, 다운로드 기록)는 그 일을 맡은 모듈이 onJobFinished로 등록한다.
import type { DetectedMedia } from "../../shared/types";
import { CANCELED_ERROR, FINAL_STATES, RUNNING_STATES } from "../../shared/types";
import { resolveChoice } from "../../shared/choices";
import { changed, isPrivateTab, JobInternal, sameSpace, state } from "../store";
import { buildFilename } from "./naming";
import { notifyFinished } from "./notify";
import type { JobRunner, PostProcessor } from "./runner";

export const ALREADY_RECORDING = "이미 녹화 중인 방송입니다. 다운로드 탭에서 진행 상황을 볼 수 있습니다.";

// ---------- 등록 ----------
const runners: JobRunner[] = [];
const postProcessors: PostProcessor[] = [];
type JobHook = (j: JobInternal) => void | Promise<void>;
const finishedHooks: JobHook[] = [];
const removedHooks: JobHook[] = [];

/** 실행기 등록. 먼저 등록한 것이 먼저 작업을 고른다 */
export function registerRunner(r: JobRunner) {
  runners.push(r);
}
export function registerPostProcessor(p: PostProcessor) {
  postProcessors.push(p);
}
/** 작업이 완료·실패·취소로 끝날 때 (정리용) */
export function onJobFinished(h: JobHook) {
  finishedHooks.push(h);
}
/** 끝난 작업을 목록에서 지울 때 */
export function onJobRemoved(h: JobHook) {
  removedHooks.push(h);
}

function runnerFor(j: JobInternal): JobRunner | undefined {
  return runners.find((r) => r.handles(j));
}
function runFinishedHooks(j: JobInternal) {
  for (const h of finishedHooks) Promise.resolve(h(j)).catch((e) => console.error("[VidKeep] 작업 정리 실패", e));
}
async function runRemovedHooks(j: JobInternal) {
  await Promise.all(removedHooks.map((h) => Promise.resolve(h(j)).catch(() => {})));
}

// ---------- 조회 ----------
function newJobId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * 이 탭에서 이 방송을 이미 녹화하고 있으면 그 작업.
 * 같은 방송은 브라우저가 찾은 항목과 yt-dlp 항목처럼 여러 개로 보일 수 있어, 같은 페이지의 생방송이면 같은 방송으로 본다.
 */
export function recordingOf(tabId: number, m: DetectedMedia): JobInternal | undefined {
  if (!m.live) return undefined;
  for (const j of state.jobs.values()) {
    if (!j.live || j.tabId !== tabId || FINAL_STATES.has(j.state)) continue;
    if (j.mediaId === m.id || (m.pageUrl && j.src?.pageUrl === m.pageUrl)) return j;
  }
  return undefined;
}

/**
 * 아직 끝나지 않은 다른 작업이 같은 파일에 저장하려고 하는가.
 * 겹치면 그 작업들도 번호 붙이기로 바꾼다: 어느 쪽이 먼저 끝나든 나중 것이 앞 것을 덮어쓰지 않게.
 */
function targetTaken(targetPath: string) {
  const t = targetPath.toLowerCase();
  let taken = false;
  for (const j of state.jobs.values()) {
    if (FINAL_STATES.has(j.state) || j.targetPath?.toLowerCase() !== t) continue;
    j.uniqueTarget = true;
    taken = true;
  }
  return taken;
}

/** 받을 수 없는 영상(DRM, 막힌 사이트 등)이면 그 이유로 예외를 던진다 */
export function assertDownloadable(m: DetectedMedia) {
  if (m.drm) throw new Error(m.drmReason ?? "DRM으로 보호된 영상은 받을 수 없습니다.");
  if (m.blockedReason) throw new Error(m.blockedReason);
}

export function pickMedia(tabId: number, mediaId: string, variantId: string, snapshot?: DetectedMedia) {
  const m = state.media.get(tabId)?.get(mediaId) ?? snapshot;
  if (!m) throw new Error("감지된 영상을 찾을 수 없습니다. 페이지를 새로고침해 보세요.");
  assertDownloadable(m);
  const v = resolveChoice(m, variantId);
  if (!v) throw new Error("받을 수 있는 화질이 없습니다.");
  return { m, v };
}

/** 저장 창에 미리 보여 줄 파일 이름과 확장자 */
export function suggestSave(tabId: number, mediaId: string, variantId: string, audioOnly = false, fallback?: DetectedMedia) {
  const { m, v } = pickMedia(tabId, mediaId, variantId, fallback);
  const ao = audioOnly || !!v.audioOnly;
  const src = { ...m, title: m.title || state.meta.get(tabId)?.title };
  const ext = m.kind === "http" ? m.ext || "mp4" : ao ? (v.audioFormat === "mp3" ? "mp3" : "m4a") : state.settings.container;
  // 저장 창이 떠 있는 동안 페이지가 바뀌어 감지 목록이 지워져도 받을 수 있게 정보를 잡아 둔다
  return { filename: buildFilename(src, v, ao), ext, snapshot: structuredClone(m) };
}

// ---------- 만들기·시작 ----------
export interface EnqueueOptions {
  /** 저장 창에서 고른 경로 (개인용 빌드) */
  targetPath?: string;
  /** 감지 목록에서 사라졌을 때 쓸 미디어 정보 */
  snapshot?: DetectedMedia;
  /** 같은 이름이 있으면 번호를 붙여 따로 저장 (폴더만 고른 경우) */
  uniqueTarget?: boolean;
  /** AI(MCP)가 시작한 작업: 저장 창을 띄우지 않고 기본 폴더에 받는다 */
  byAi?: boolean;
  /** 시크릿 창의 작업 (없으면 탭으로 판단. 대기열처럼 탭이 닫혔을 수 있으면 넘겨 준다) */
  incognito?: boolean;
}

export function enqueue(tabId: number, mediaId: string, variantId: string, audioOnly = false, opts: EnqueueOptions = {}): JobInternal {
  const { targetPath, snapshot, uniqueTarget, byAi } = opts;
  const incognito = opts.incognito ?? isPrivateTab(tabId);
  const { m, v } = pickMedia(tabId, mediaId, variantId, snapshot);
  if (recordingOf(tabId, m)) throw new Error(ALREADY_RECORDING);
  // 네트워크 감지가 페이지 제목보다 먼저 올 수 있으므로 저장 직전에 탭의 최신 제목으로 채운다.
  const pageTitle = state.meta.get(tabId)?.title;
  const titleFromPage = !m.title || m.title === pageTitle;
  if (!m.title) m.title = pageTitle;
  const job: JobInternal = {
    jobId: newJobId(),
    mediaId,
    tabId,
    title: m.title || "video",
    filename: buildFilename(m, v, audioOnly || !!v.audioOnly),
    kind: m.kind,
    variantLabel: v.label,
    state: "queued",
    bytes: 0,
    live: m.live,
    thumbnail: m.thumbnail ?? state.meta.get(tabId)?.thumbnail,
    createdAt: Date.now(),
    variantId: v.id,
    audioOnly: audioOnly || !!v.audioOnly,
    titleFromPage,
    src: structuredClone(m),
    targetPath,
    // 같은 영상을 두 번 받아 저장 위치가 겹치면 덮어쓰지 않고 이름에 번호를 붙인다
    uniqueTarget: uniqueTarget || (!!targetPath && targetTaken(targetPath)) || undefined,
    byAi,
    incognito: incognito || undefined,
  };
  state.jobs.set(job.jobId, job);
  changed();
  pump();
  return job;
}

/** 기다리는 작업을 동시 다운로드 수만큼 시작한다 */
export function pump() {
  // 생방송 녹화는 몇 시간씩 걸리므로 동시 다운로드 수에 세지 않고 바로 시작한다 (녹화 때문에 다른 다운로드가 밀리지 않게)
  const active = [...state.jobs.values()].filter((j) => RUNNING_STATES.has(j.state) && !j.live).length;
  let free = state.settings.maxConcurrent - active;
  for (const j of [...state.jobs.values()].sort((a, b) => a.createdAt - b.createdAt)) {
    if (j.state !== "queued") continue;
    if (!j.live) {
      if (free <= 0) continue;
      free--;
    }
    start(j);
  }
}

function start(j: JobInternal) {
  const runner = runnerFor(j);
  j.state = "preparing";
  j.error = undefined;
  changed();
  (async () => {
    if (!runner) throw new Error(`이 작업을 받을 방법이 없습니다 (${j.kind}).`);
    await runner.start(j, resolveChoice(j.src!, j.variantId)!);
  })().catch((e) => {
    const msg = String(e?.message ?? e);
    if (msg !== CANCELED_ERROR && runner?.fallback?.(j, msg)) return;
    fail(j, e);
  });
}

// ---------- 필드 초기화 ----------
/** 이어받기·복구 정보를 버린다 (끝난 작업은 이어받거나 복구하지 않는다) */
function clearResumeInfo(j: JobInternal) {
  j.resumeName = j.checkpoint = j.resuming = undefined;
  j.recovering = j.recoverPlan = undefined;
}

/**
 * 처음부터 다시 받을 때 비우는 필드: 진행 상황, 결과, 이어받기 정보, 이번 실행의 임시 값.
 * JobInternal에 받기 중에 바뀌는 필드를 더하면 여기에도 더한다.
 */
const RETRY_RESET = {
  state: "queued",
  bytes: 0,
  percent: undefined,
  speed: undefined,
  segmentsDone: 0,
  segmentsTotal: undefined,
  error: undefined,
  warnings: undefined,
  downloadId: undefined,
  localPath: undefined,
  startedAt: undefined,
  finishedAt: undefined,
  interrupted: undefined,
  // 이어받기·복구
  resumeName: undefined,
  checkpoint: undefined,
  resuming: undefined,
  recovering: undefined,
  recoverPlan: undefined,
  ytBase: undefined,
  ytSubfolder: undefined,
  // 이번 실행의 임시 값
  opfsName: undefined,
  blobUrl: undefined,
  ext: undefined,
  lastBytes: 0,
  lastTick: undefined,
  moving: undefined,
} as const satisfies Partial<JobInternal>;

// ---------- 끝내기 ----------
export function fail(j: JobInternal, e: unknown) {
  if (FINAL_STATES.has(j.state)) return;
  const msg = String((e as any)?.message ?? e);
  j.state = msg === CANCELED_ERROR ? "canceled" : "error";
  if (j.state === "error") j.error = msg;
  j.finishedAt = Date.now();
  // 이어받기 정보도 버린다 (다시 시도하면 처음부터)
  clearResumeInfo(j);
  runFinishedHooks(j);
  notifyFinished(j);
  changed();
  pump();
}

/** 후처리 중인 작업 (같은 작업에 두 번 돌지 않게) */
const postProcessing = new Set<string>();

/** 받기가 끝났다: 후처리를 한 뒤 완료로 표시한다 */
export function completeJob(j: JobInternal) {
  if (FINAL_STATES.has(j.state) || postProcessing.has(j.jobId)) return;
  const steps = postProcessors.filter((p) => p.applies(j));
  if (!steps.length) return markDone(j);
  postProcessing.add(j.jobId);
  j.state = "saving";
  changed();
  (async () => {
    for (const p of steps) {
      try {
        await p.run(j);
      } catch (e: any) {
        j.warnings = [...(j.warnings ?? []), `${p.name}: ${String(e?.message ?? e)}`];
      }
    }
  })().finally(() => {
    postProcessing.delete(j.jobId);
    markDone(j);
  });
}

function markDone(j: JobInternal) {
  if (FINAL_STATES.has(j.state)) return;
  j.state = "done";
  j.percent = 100;
  j.finishedAt = Date.now();
  clearResumeInfo(j);
  runFinishedHooks(j);
  notifyFinished(j);
  changed();
  pump();
}

// ---------- 사용자 명령 ----------
export async function cancelJob(jobId: string) {
  const j = state.jobs.get(jobId);
  if (!j || FINAL_STATES.has(j.state)) return;
  const prev = j.state;
  j.state = "canceled";
  j.finishedAt = Date.now();
  changed();
  await runnerFor(j)
    ?.cancel(j, prev)
    .catch(() => {});
  runFinishedHooks(j);
  pump();
}

export async function stopLive(jobId: string) {
  const j = state.jobs.get(jobId);
  if (!j || j.state !== "downloading") return;
  await runnerFor(j)?.stopLive(j);
}

/** 브라우저를 다시 켜서 멈춘 작업을 받던 곳부터 이어받는다 (같은 작업 번호·같은 임시 파일) */
function resumeJob(j: JobInternal) {
  // 같은 영상이 지금 열린 탭에서 다시 감지되어 있으면 그 헤더(쿠키 포함)를 쓴다. 디스크에는 쿠키를 남기지 않았기 때문
  for (const map of state.media.values()) {
    const fresh = [...map.values()].find((m) => m.url === j.src!.url && !m.drm);
    if (fresh) {
      j.src = { ...j.src!, headers: fresh.headers };
      break;
    }
  }
  Object.assign(j, { state: "queued", error: undefined, interrupted: undefined, resuming: true, finishedAt: undefined, speed: undefined });
  changed();
  pump();
  return j.jobId;
}

/** 브라우저를 다시 켜서 멈춘 작업이 남긴 받다 만 파일을 지운다 (목록에서 지우거나 처음부터 다시 받을 때) */
function discardPartial(j: JobInternal) {
  runnerFor(j)?.discardPartial?.(j);
}

export function retryJob(jobId: string) {
  const j = state.jobs.get(jobId);
  if (!j || !j.src) throw new Error("다시 시도할 정보가 없습니다 (브라우저를 다시 시작한 경우 페이지에서 새로 감지해 주세요).");
  if (j.interrupted === "resume") return resumeJob(j);
  if (j.interrupted) discardPartial(j);
  const copy: JobInternal = { ...j, ...RETRY_RESET, jobId: newJobId(), createdAt: Date.now() };
  state.jobs.delete(jobId);
  state.jobs.set(copy.jobId, copy);
  changed();
  pump();
  return copy.jobId;
}

export function removeJob(jobId: string) {
  const j = state.jobs.get(jobId);
  if (j && !FINAL_STATES.has(j.state)) return;
  if (j) {
    runRemovedHooks(j);
    if (j.interrupted) discardPartial(j);
  }
  state.jobs.delete(jobId);
  changed();
}

/** 끝난 작업 지우기. 일반 창과 시크릿 창은 각자 자기 목록만 지운다 */
export function clearFinished(incognito = false) {
  for (const [id, j] of state.jobs) {
    // 이어받을 수 있는 멈춘 작업은 "끝난 항목"이 아니므로 남긴다 (지우려면 X)
    if (!FINAL_STATES.has(j.state) || !sameSpace(j, incognito) || j.interrupted === "resume") continue;
    if (j.interrupted) discardPartial(j);
    runRemovedHooks(j);
    state.jobs.delete(id);
  }
  changed();
}

/** 시크릿 창을 모두 닫았을 때: 시크릿 작업은 멈추고 목록과 브라우저 다운로드 기록에서 지운다 (받은 파일은 남긴다) */
export async function purgePrivate() {
  const list = [...state.jobs.values()].filter((j) => j.incognito);
  for (const j of list) if (!FINAL_STATES.has(j.state)) await cancelJob(j.jobId).catch(() => {});
  for (const j of list) {
    await runRemovedHooks(j);
    state.jobs.delete(j.jobId);
  }
  const before = state.queue.length;
  state.queue = state.queue.filter((q) => !q.incognito);
  if (list.length || before !== state.queue.length) changed();
}

/** 브라우저를 새로 켰을 때 끝나지 않은 작업은 이어갈 수 없다 (브라우저와 따로 도는 녹화, 복구 중인 녹화는 제외) */
export function markInterrupted() {
  for (const j of state.jobs.values()) {
    if (j.recovering || runnerFor(j)?.runsOutsideBrowser?.(j)) continue;
    if (!FINAL_STATES.has(j.state)) {
      j.state = "error";
      j.error = "브라우저가 다시 시작되어 작업이 중단되었습니다.";
      j.finishedAt = Date.now();
    }
  }
  changed();
}
