// 다운로드 대기열과 작업 실행
//  queued → preparing(플레이리스트 해석, 헤더 규칙) → downloading → muxing → saving(브라우저 저장) → done
import type { EngineEvent } from "../shared/messages";
import type { DetectedMedia, JobPlan, SegmentRef, TrackPlan, Variant } from "../shared/types";
import { dashPlan, parseDash, parseHls } from "../shared/manifest";
import { api, extFromUrl, hashString, joinPath, safeUrl, sanitizeFilename, splitHeaders } from "../shared/util";
import { fetchText } from "./detector";
import { engine, onEngineEvent } from "./engine-client";
import { addHeaderRules, hostsOf, removeHeaderRules } from "./headers";
import { changed, JobInternal, state } from "./store";
import { companionCall, onCompanionEvent } from "./companion";

const ACTIVE = new Set(["preparing", "downloading", "muxing", "saving"]);
const FINAL = new Set(["done", "error", "canceled"]);

function newJobId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function buildFilename(m: DetectedMedia, v: Variant, audioOnly: boolean): string {
  let base = sanitizeFilename(m.title || "video", 100);
  if (m.variants.length > 1 && v.label && v.label !== "기본") base += ` [${sanitizeFilename(v.label.replace(/ · /g, " "), 40)}]`;
  else if (audioOnly) base += " [음성]";
  return base;
}

/** 작업을 만들 때 페이지 제목이 아직 없었다면 저장 직전에 최신 제목으로 파일명을 다시 만든다. */
function refreshTitle(j: JobInternal) {
  const src = j.src;
  if (!src || (src.title && !j.titleFromPage)) return;
  const meta = state.meta.get(j.tabId);
  const t = meta?.title;
  // 다운로드 중에 탭이 다른 페이지로 이동했으면 그 제목을 쓰지 않는다
  if (!t || t === src.title || (src.pageUrl && meta?.pageUrl && meta.pageUrl !== src.pageUrl)) return;
  src.title = t;
  j.title = t;
  const v = src.variants.find((x) => x.id === j.variantId) ?? src.variants[0];
  if (v) j.filename = buildFilename(src, v, j.audioOnly);
}

export function pickMedia(tabId: number, mediaId: string, variantId: string, snapshot?: DetectedMedia) {
  const m = state.media.get(tabId)?.get(mediaId) ?? snapshot;
  if (!m) throw new Error("감지된 영상을 찾을 수 없습니다. 페이지를 새로고침해 보세요.");
  if (m.drm) throw new Error(m.drmReason ?? "DRM으로 보호된 영상은 받을 수 없습니다.");
  if (m.blockedReason) throw new Error(m.blockedReason);
  const v = m.variants.find((x) => x.id === variantId) ?? m.variants[0];
  if (!v) throw new Error("받을 수 있는 화질이 없습니다.");
  return { m, v };
}

/** 저장 창에 미리 보여 줄 파일 이름과 확장자 */
export function suggestSave(tabId: number, mediaId: string, variantId: string, audioOnly = false, fallback?: DetectedMedia) {
  const { m, v } = pickMedia(tabId, mediaId, variantId, fallback);
  const ao = audioOnly || !!v.audioOnly;
  const src = { ...m, title: m.title || state.meta.get(tabId)?.title };
  const ext = m.kind === "http" ? m.ext || "mp4" : ao ? "m4a" : state.settings.container;
  // 저장 창이 떠 있는 동안 페이지가 바뀌어 감지 목록이 지워져도 받을 수 있게 정보를 잡아 둔다
  return { filename: buildFilename(src, v, ao), ext, snapshot: structuredClone(m) };
}

export interface EnqueueOptions {
  /** 저장 창에서 고른 경로 (개인용 빌드) */
  targetPath?: string;
  /** 감지 목록에서 사라졌을 때 쓸 미디어 정보 */
  snapshot?: DetectedMedia;
  /** 같은 이름이 있으면 번호를 붙여 따로 저장 (폴더만 고른 경우) */
  uniqueTarget?: boolean;
  /** AI(MCP)가 시작한 작업: 저장 창을 띄우지 않고 기본 폴더에 받는다 */
  byAi?: boolean;
}

export function enqueue(tabId: number, mediaId: string, variantId: string, audioOnly = false, opts: EnqueueOptions = {}): JobInternal {
  const { targetPath, snapshot, uniqueTarget, byAi } = opts;
  const { m, v } = pickMedia(tabId, mediaId, variantId, snapshot);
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
    uniqueTarget,
    byAi,
  };
  state.jobs.set(job.jobId, job);
  changed();
  pump();
  return job;
}

export function pump() {
  const active = [...state.jobs.values()].filter((j) => ACTIVE.has(j.state)).length;
  let free = state.settings.maxConcurrent - active;
  for (const j of [...state.jobs.values()].sort((a, b) => a.createdAt - b.createdAt)) {
    if (free <= 0) break;
    if (j.state !== "queued") continue;
    free--;
    start(j).catch((e) => fail(j, e));
  }
}

function fail(j: JobInternal, e: unknown) {
  if (FINAL.has(j.state)) return;
  const msg = String((e as any)?.message ?? e);
  j.state = msg === "canceled" ? "canceled" : "error";
  if (j.state === "error") j.error = msg;
  j.finishedAt = Date.now();
  removeHeaderRules(j.jobId);
  notify(j);
  changed();
  pump();
}

async function mediaPlaylist(url: string, m: DetectedMedia, role: TrackPlan["role"]): Promise<TrackPlan> {
  const text = await fetchText(url, m.headers);
  const r = parseHls(text, url, state.settings.preferredAudioLang);
  if (r.type !== "media") throw new Error("미디어 플레이리스트를 해석할 수 없습니다.");
  if (r.drm) throw new Error(r.drmReason ?? "DRM으로 보호된 영상입니다.");
  if (!r.segments.length) throw new Error("플레이리스트에 세그먼트가 없습니다.");
  const t: TrackPlan = { role, segments: r.segments };
  if (r.live) {
    t.livePlaylist = url;
    t.targetDuration = r.targetDuration;
    // 라이브는 최근 몇 개 조각부터 녹화를 시작한다
    t.segments = r.segments.slice(-3);
  }
  return t;
}

function allUrls(tracks: TrackPlan[]): string[] {
  const out: string[] = [];
  const add = (s: SegmentRef) => {
    out.push(s.url);
    if (s.key) out.push(s.key.uri);
    if (s.init) {
      out.push(s.init.url);
      if (s.init.key) out.push(s.init.key.uri);
    }
  };
  for (const t of tracks) {
    t.segments.forEach(add);
    if (t.livePlaylist) out.push(t.livePlaylist);
  }
  return out;
}

async function start(j: JobInternal) {
  const m = j.src!;
  const v = m.variants.find((x) => x.id === j.variantId) ?? m.variants[0];
  j.state = "preparing";
  j.error = undefined;
  changed();
  if (__PERSONAL__ && m.kind === "youtube") return startYouTube(j, v);
  const { rule, fetch: fetchHeaders } = splitHeaders(m.headers);

  // 단일 파일을 엔진이 직접 받는다 (헤더 재현, 이어받기, 메모리에 통째로 올리지 않음)
  const engineHttp = async (url: string, ext: string) => {
    await addHeaderRules(j.jobId, hostsOf([m.url, url]), rule);
    const plan: JobPlan = {
      jobId: j.jobId,
      kind: "http",
      tracks: [{ role: "muxed", segments: [{ url, seq: 0 }] }],
      ext,
      audioOnly: false,
      fetchHeaders,
      // 서버가 Range를 지원하면 이 수만큼 연결을 열어 나눠 받는다
      segmentConcurrency: state.settings.segmentConcurrency,
      live: false,
    };
    j.state = "downloading";
    j.lastTick = Date.now();
    j.lastBytes = 0;
    changed();
    await engine({ cmd: "start", plan });
  };

  if (m.kind === "http") {
    // 기본은 엔진이 직접 받는다: 여러 연결로 나눠 받아 연결당 속도 제한을 피하고, Referer·Cookie도 재현된다.
    // 동시 조각 수를 1로 두면 예전처럼 브라우저 다운로드를 쓴다 (헤더 규칙이 필요 없고 위치를 미리 고르지 않은 경우만).
    // 저장 위치를 미리 골랐으면(개인용) 브라우저 다운로드를 쓰지 않는다: 브라우저의 "저장 위치 확인" 설정이
    // 켜져 있으면 saveAs:false여도 저장 창이 한 번 더 뜨기 때문. 엔진이 받은 뒤 컴패니언이 고른 위치에 쓴다.
    if (state.settings.segmentConcurrency <= 1 && !rule.length && !(__PERSONAL__ && j.targetPath)) return startHttp(j, m, rule);
    return engineHttp(m.url, m.ext || "mp4");
  }

  let tracks: TrackPlan[] = [];
  if (m.kind === "hls") {
    if (j.audioOnly) {
      if (v.audio) tracks.push(await mediaPlaylist(v.audio, m, "audio"));
      else if (v.video) tracks.push(await mediaPlaylist(v.video, m, "muxed"));
    } else {
      if (v.video) tracks.push(await mediaPlaylist(v.video, m, v.audio ? "video" : "muxed"));
      if (v.audio) tracks.push(await mediaPlaylist(v.audio, m, v.video ? "audio" : "audio"));
    }
  } else {
    const info = parseDash(await fetchText(m.url, m.headers), m.url, state.settings.preferredAudioLang);
    if (info.drm) throw new Error(info.drmReason ?? "DRM으로 보호된 영상입니다.");
    tracks = dashPlan(info, v, j.audioOnly);
    // 영상+음성이 들어 있는 완성된 MP4 하나뿐이면 변환 없이 그대로 받는다
    const only = tracks.length === 1 && tracks[0].role === "muxed" && tracks[0].segments.length === 1 ? tracks[0].segments[0] : undefined;
    if (only?.wholeFile && !only.range) {
      const u = safeUrl(only.url);
      const ext = (u && extFromUrl(u)) || "mp4";
      return engineHttp(only.url, ext);
    }
  }
  if (!tracks.length) throw new Error("받을 트랙이 없습니다.");
  if ((j.state as string) === "canceled") return;

  await addHeaderRules(j.jobId, hostsOf([m.url, ...allUrls(tracks)]), rule);
  const live = tracks.some((t) => !!t.livePlaylist);
  const plan: JobPlan = {
    jobId: j.jobId,
    kind: m.kind,
    tracks,
    ext: j.audioOnly ? "m4a" : state.settings.container,
    audioOnly: j.audioOnly,
    fetchHeaders,
    segmentConcurrency: state.settings.segmentConcurrency,
    duration: m.duration,
    live,
  };
  j.live = live;
  j.segmentsTotal = tracks.reduce((n, t) => n + t.segments.length, 0);
  j.state = "downloading";
  j.lastTick = Date.now();
  changed();
  await engine({ cmd: "start", plan });
}

// ---------- 단일 파일: 브라우저 다운로드로 바로 받는다 (이어받기·쿠키 처리를 브라우저가 맡음) ----------
async function startHttp(j: JobInternal, m: DetectedMedia, rule: [string, string][]) {
  await addHeaderRules(j.jobId, hostsOf([m.url]), rule);
  refreshTitle(j);
  const filename = joinPath(state.settings.subfolder, `${j.filename}.${m.ext || "mp4"}`);
  const id = await api.downloads.download({ url: m.url, filename, conflictAction: "uniquify", saveAs: noPrompt(j) ? false : state.settings.saveAs });
  j.downloadId = id;
  j.state = "downloading";
  j.lastTick = Date.now();
  j.lastBytes = 0;
  changed();
  ensurePolling();
}

/** 위치를 이미 골랐거나(저장 창), 대기열로 한꺼번에 받거나, AI가 시작한 작업은 브라우저 저장 창을 띄우지 않는다 */
function noPrompt(j: JobInternal) {
  return !!(j.targetPath || j.uniqueTarget || j.byAi);
}

let pollTimer: any;
function ensurePolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    const list = [...state.jobs.values()].filter((j) => j.downloadId != null && (j.state === "downloading" || j.state === "saving"));
    if (!list.length) {
      clearInterval(pollTimer);
      pollTimer = undefined;
      return;
    }
    for (const j of list) {
      const [d] = await api.downloads.search({ id: j.downloadId! }).catch(() => [] as chrome.downloads.DownloadItem[]);
      if (!d) continue;
      if (j.kind === "http" && j.state === "downloading") {
        const now = Date.now();
        const dt = (now - (j.lastTick ?? now)) / 1000;
        if (dt > 0) {
          const inst = (d.bytesReceived - (j.lastBytes ?? 0)) / dt;
          j.speed = j.speed ? j.speed * 0.7 + inst * 0.3 : inst;
        }
        j.lastTick = now;
        j.lastBytes = d.bytesReceived;
        j.bytes = d.bytesReceived;
        j.percent = d.totalBytes > 0 ? (d.bytesReceived / d.totalBytes) * 100 : undefined;
      }
      onDownloadState(j, d.state, d.error);
    }
    changed();
  }, 1000);
}

function onDownloadState(j: JobInternal, st?: string, err?: string) {
  if (st === "complete") finishDownload(j);
  else if (st === "interrupted") {
    if (err === "USER_CANCELED") j.state = "canceled";
    else {
      j.state = "error";
      j.error = `브라우저 다운로드 중단: ${err ?? "알 수 없음"}`;
    }
    j.finishedAt = Date.now();
    releaseEngine(j);
    removeHeaderRules(j.jobId);
    notify(j);
    changed();
    pump();
  }
}

function finishDownload(j: JobInternal) {
  if (FINAL.has(j.state)) return;
  if (__PERSONAL__ && j.targetPath && j.downloadId != null) {
    // 다운로드 폴더에 받은 파일을 사용자가 미리 고른 위치로 옮긴 뒤 끝낸다
    if (j.moving) return;
    j.moving = true;
    j.state = "saving";
    changed();
    moveToTarget(j).finally(() => {
      j.moving = false;
      completeJob(j);
    });
    return;
  }
  completeJob(j);
}

async function moveToTarget(j: JobInternal) {
  const id = j.downloadId!;
  try {
    const [d] = await api.downloads.search({ id });
    if (!d?.filename) throw new Error("받은 파일 경로를 알 수 없습니다.");
    const r = await companionCall<{ path: string }>("move", { from: d.filename, to: j.targetPath, unique: !!j.uniqueTarget });
    j.localPath = r.path;
    j.downloadId = undefined;
    // 파일은 옮겼으므로 브라우저 다운로드 기록만 지운다 (파일은 지우지 않음)
    await api.downloads.erase({ id }).catch(() => {});
  } catch (e: any) {
    j.warnings = [...(j.warnings ?? []), `고른 위치로 옮기지 못해 다운로드 폴더에 두었습니다: ${String(e?.message ?? e)}`];
  }
}

function completeJob(j: JobInternal) {
  if (FINAL.has(j.state)) return;
  j.state = "done";
  j.percent = 100;
  j.finishedAt = Date.now();
  releaseEngine(j);
  removeHeaderRules(j.jobId);
  notify(j);
  changed();
  pump();
}

function releaseEngine(j: JobInternal) {
  if (j.opfsName) {
    engine({ cmd: "release", jobId: j.jobId, opfsName: j.opfsName, blobUrl: j.blobUrl }).catch(() => {});
    j.opfsName = undefined;
    j.blobUrl = undefined;
  }
}

export function installDownloadWatcher() {
  api.downloads.onChanged.addListener((delta) => {
    const j = [...state.jobs.values()].find((x) => x.downloadId === delta.id);
    if (!j || FINAL.has(j.state)) return;
    if (delta.state?.current) onDownloadState(j, delta.state.current, delta.error?.current);
  });
}

// ---------- 엔진 이벤트 ----------
async function onEngine(e: EngineEvent) {
  if (e.ev === "progress") {
    const j = state.jobs.get(e.p.jobId);
    if (!j || FINAL.has(j.state)) return;
    const now = Date.now();
    const dt = (now - (j.lastTick ?? now)) / 1000;
    if (dt >= 0.5) {
      const inst = (e.p.bytes - (j.lastBytes ?? 0)) / dt;
      j.speed = j.speed ? j.speed * 0.7 + inst * 0.3 : inst;
      j.lastTick = now;
      j.lastBytes = e.p.bytes;
    }
    j.bytes = e.p.bytes;
    j.segmentsDone = e.p.segmentsDone;
    j.segmentsTotal = e.p.segmentsTotal;
    j.percent = e.p.percent;
    if (e.p.state === "muxing") j.state = "muxing";
    if (e.p.warnings) j.warnings = [...new Set(e.p.warnings)];
    changed();
    return;
  }
  if (e.ev === "failed") {
    const j = state.jobs.get(e.jobId);
    if (j) fail(j, e.error);
    return;
  }
  const j = state.jobs.get(e.r.jobId);
  if (!j) {
    engine({ cmd: "release", jobId: e.r.jobId, opfsName: e.r.opfsName, blobUrl: e.blobUrl }).catch(() => {});
    return;
  }
  removeHeaderRules(j.jobId);
  j.state = "saving";
  j.opfsName = e.r.opfsName;
  j.blobUrl = e.blobUrl;
  j.ext = e.r.ext;
  j.bytes = e.r.size;
  if (e.r.warnings.length) j.warnings = [...new Set(e.r.warnings)];
  changed();
  if (__PERSONAL__ && j.targetPath) {
    // 고른 위치에 컴패니언이 직접 쓴다 (브라우저 저장 창이 다시 뜨지 않음)
    const r = await writeToTarget(j, e.r.opfsName, e.blobUrl, e.r.ext, e.r.size);
    if (r === "done" || r === "canceled") return;
    // 컴패니언이 이 명령을 모르는 옛 버전이면 예전 방식(브라우저 다운로드 → 옮기기)으로 저장
  }
  try {
    refreshTitle(j);
    const filename = joinPath(state.settings.subfolder, `${j.filename}.${e.r.ext}`);
    j.downloadId = await api.downloads.download({ url: e.blobUrl, filename, conflictAction: "uniquify", saveAs: noPrompt(j) ? false : state.settings.saveAs });
    changed();
    ensurePolling();
  } catch (err) {
    releaseEngine(j);
    fail(j, `파일 저장 실패: ${String((err as any)?.message ?? err)}`);
  }
}

const WRITE_CHUNK = 4 * 1024 * 1024;

function toBase64(u8: Uint8Array): string {
  const native = (u8 as any).toBase64;
  if (typeof native === "function") return native.call(u8);
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000) as unknown as number[]);
  return btoa(s);
}

/** 엔진 결과 파일(OPFS, 없으면 blob: URL)을 연다 */
async function openResult(opfsName: string, blobUrl: string, size: number): Promise<Blob> {
  try {
    const dir = await navigator.storage.getDirectory();
    const f = await (await dir.getFileHandle(opfsName)).getFile();
    if (f.size === size) return f;
  } catch {
    /* OPFS가 아니면 blob: URL로 */
  }
  return (await fetch(blobUrl)).blob();
}

/**
 * 엔진 결과를 컴패니언에 조각으로 보내 고른 위치에 쓴다.
 * "fallback": 컴패니언이 이 기능을 모름(옛 버전) → 브라우저 다운로드로 저장
 */
async function writeToTarget(j: JobInternal, opfsName: string, blobUrl: string, ext: string, size: number): Promise<"done" | "canceled" | "fallback"> {
  let handle: string | undefined;
  try {
    refreshTitle(j);
    const blob = await openResult(opfsName, blobUrl, size);
    try {
      handle = (await companionCall<{ handle: string }>("writeOpen", { target: j.targetPath, unique: !!j.uniqueTarget, ext })).handle;
    } catch (err: any) {
      if (/알 수 없는 명령/.test(String(err?.message))) return "fallback";
      throw err;
    }
    j.bytes = 0;
    for (let off = 0; off < blob.size; off += WRITE_CHUNK) {
      if ((j.state as string) === "canceled") {
        await companionCall("writeClose", { handle, abort: true }).catch(() => {});
        releaseEngine(j);
        return "canceled";
      }
      const part = new Uint8Array(await blob.slice(off, off + WRITE_CHUNK).arrayBuffer());
      await companionCall("writeChunk", { handle, data: toBase64(part) }, 5 * 60_000);
      j.bytes = Math.min(blob.size, off + part.length);
      j.percent = blob.size ? (j.bytes / blob.size) * 100 : 100;
      changed();
    }
    const r = await companionCall<{ path: string }>("writeClose", { handle });
    handle = undefined;
    j.localPath = r.path;
    j.bytes = blob.size;
    completeJob(j);
    return "done";
  } catch (err: any) {
    if (handle) await companionCall("writeClose", { handle, abort: true }).catch(() => {});
    if ((j.state as string) === "canceled") {
      releaseEngine(j);
      return "canceled";
    }
    // 받은 결과를 버리지 않도록 브라우저 다운로드로라도 저장한다
    j.bytes = size;
    j.warnings = [...(j.warnings ?? []), `고른 위치에 바로 쓰지 못해 브라우저 다운로드로 저장합니다: ${String(err?.message ?? err)}`];
    changed();
    return "fallback";
  }
}

export function installEngineBridge() {
  onEngineEvent((e) => {
    onEngine(e).catch((err) => console.error("[VidKeep] 엔진 이벤트 처리 실패", err));
  });
  if (__PERSONAL__) onCompanionEvent(onCompanion);
}

// ---------- 유튜브: 컴패니언(yt-dlp)이 받아 다운로드 폴더에 바로 저장 ----------
async function startYouTube(j: JobInternal, v: Variant) {
  refreshTitle(j);
  j.state = "downloading";
  j.lastTick = Date.now();
  j.lastBytes = 0;
  changed();
  await companionCall("download", {
    jobId: j.jobId,
    url: j.src!.url,
    height: v.height,
    audioOnly: j.audioOnly || !!v.audioOnly,
    container: state.settings.container,
    subfolder: state.settings.subfolder,
    filename: j.filename,
    target: j.targetPath,
    unique: !!j.uniqueTarget,
  });
}

function onCompanion(e: any) {
  if (e.ev === "disconnected") {
    for (const j of state.jobs.values()) if (j.kind === "youtube" && ACTIVE.has(j.state)) fail(j, e.error);
    return;
  }
  const j = state.jobs.get(e.jobId);
  if (!j || FINAL.has(j.state)) return;
  if (e.ev === "progress") {
    j.bytes = e.bytes ?? j.bytes;
    j.percent = e.total ? (j.bytes / e.total) * 100 : undefined;
    if (typeof e.speed === "number") j.speed = e.speed;
    changed();
  } else if (e.ev === "done") {
    j.localPath = e.path;
    j.bytes = e.size ?? j.bytes;
    j.state = "done";
    j.percent = 100;
    j.finishedAt = Date.now();
    notify(j);
    changed();
    pump();
  } else if (e.ev === "failed") {
    fail(j, e.error);
  }
}

// ---------- 사용자 명령 ----------
export async function cancelJob(jobId: string) {
  const j = state.jobs.get(jobId);
  if (!j || FINAL.has(j.state)) return;
  const prev = j.state;
  j.state = "canceled";
  j.finishedAt = Date.now();
  changed();
  if (__PERSONAL__ && j.kind === "youtube") {
    await companionCall("cancel", { jobId }).catch(() => {});
  } else if (j.downloadId != null && (prev === "saving" || prev === "downloading")) {
    // 브라우저가 직접 받는 중이거나, 결과를 저장하는 중
    await api.downloads.cancel(j.downloadId).catch(() => {});
  } else if (prev === "downloading" || prev === "muxing") {
    await engine({ cmd: "cancel", jobId }).catch(() => {});
  }
  releaseEngine(j);
  removeHeaderRules(jobId);
  pump();
}

export async function stopLive(jobId: string) {
  const j = state.jobs.get(jobId);
  if (!j || j.state !== "downloading") return;
  await engine({ cmd: "stopLive", jobId });
}

export function retryJob(jobId: string) {
  const j = state.jobs.get(jobId);
  if (!j || !j.src) throw new Error("다시 시도할 정보가 없습니다 (브라우저를 다시 시작한 경우 페이지에서 새로 감지해 주세요).");
  const copy: JobInternal = {
    ...j,
    jobId: newJobId(),
    state: "queued",
    bytes: 0,
    percent: undefined,
    speed: undefined,
    error: undefined,
    warnings: undefined,
    downloadId: undefined,
    localPath: undefined,
    moving: undefined,
    finishedAt: undefined,
    createdAt: Date.now(),
    segmentsDone: 0,
    lastBytes: 0,
  };
  state.jobs.delete(jobId);
  state.jobs.set(copy.jobId, copy);
  changed();
  pump();
  return copy.jobId;
}

export function removeJob(jobId: string) {
  const j = state.jobs.get(jobId);
  if (j && !FINAL.has(j.state)) return;
  state.jobs.delete(jobId);
  changed();
}

export function clearFinished() {
  for (const [id, j] of state.jobs) if (FINAL.has(j.state)) state.jobs.delete(id);
  changed();
}

/** 브라우저를 새로 켰을 때 끝나지 않은 작업은 이어갈 수 없다 */
export function markInterrupted() {
  for (const j of state.jobs.values()) {
    if (!FINAL.has(j.state)) {
      j.state = "error";
      j.error = "브라우저가 다시 시작되어 작업이 중단되었습니다.";
      j.finishedAt = Date.now();
    }
  }
  changed();
}

function notify(j: JobInternal) {
  if (!state.settings.notify || j.state === "canceled") return;
  const ok = j.state === "done";
  try {
    const p: any = api.notifications?.create(`vk-${j.jobId}`, {
      type: "basic",
      iconUrl: api.runtime.getURL("icons/128.png"),
      title: ok ? "다운로드 완료" : "다운로드 실패",
      message: ok ? j.filename : `${j.filename}\n${j.error ?? ""}`,
    });
    p?.catch?.(() => {});
  } catch {
    /* 알림 권한 없음 */
  }
}

export function jobKey(m: DetectedMedia) {
  return hashString(m.url);
}
