// 다운로드 대기열과 작업 실행
//  queued → preparing(플레이리스트 해석, 헤더 규칙) → downloading → muxing → saving(브라우저 저장) → done
import type { EngineEvent } from "../shared/messages";
import type { DetectedMedia, JobPlan, SegmentRef, TrackPlan, Variant } from "../shared/types";
import { FINAL_STATES, RUNNING_STATES } from "../shared/types";
import { dashPlan, parseDash, parseHls } from "../shared/manifest";
import { api, extFromUrl, hashString, joinPath, safeUrl, sanitizeFilename, splitHeaders } from "../shared/util";
import { fetchText } from "./detector";
import { engine, onEngineEvent } from "./engine-client";
import { addHeaderRules, hostsOf, removeHeaderRules } from "./headers";
import { changed, isPrivateTab, JobInternal, sameSpace, state, tabMedia } from "./store";
import { companionCall, onCompanionEvent, type CompanionEvent } from "./companion";
import { moveToTarget, writeToTarget } from "./save-target";
import { resolveChoice } from "../shared/choices";

const ACTIVE = RUNNING_STATES;
const FINAL = FINAL_STATES;

function newJobId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function buildFilename(m: DetectedMedia, v: Variant, audioOnly: boolean): string {
  let base = sanitizeFilename(m.title || "video", 100);
  if (v.audioFormat) base += " [음성]";
  else if (m.variants.length > 1 && v.label && v.label !== "기본") base += ` [${sanitizeFilename(v.label.replace(/ · /g, " "), 40)}]`;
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
  const v = resolveChoice(src, j.variantId);
  if (v) j.filename = buildFilename(src, v, j.audioOnly);
}

export const ALREADY_RECORDING = "이미 녹화 중인 방송입니다. 다운로드 탭에서 진행 상황을 볼 수 있습니다.";

/**
 * 이 탭에서 이 방송을 이미 녹화하고 있으면 그 작업.
 * 같은 방송은 브라우저가 찾은 항목과 yt-dlp 항목처럼 여러 개로 보일 수 있어, 같은 페이지의 생방송이면 같은 방송으로 본다.
 */
export function recordingOf(tabId: number, m: DetectedMedia): JobInternal | undefined {
  if (!m.live) return undefined;
  for (const j of state.jobs.values()) {
    if (!j.live || j.tabId !== tabId || FINAL.has(j.state)) continue;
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
    if (FINAL.has(j.state) || j.targetPath?.toLowerCase() !== t) continue;
    j.uniqueTarget = true;
    taken = true;
  }
  return taken;
}

export function pickMedia(tabId: number, mediaId: string, variantId: string, snapshot?: DetectedMedia) {
  const m = state.media.get(tabId)?.get(mediaId) ?? snapshot;
  if (!m) throw new Error("감지된 영상을 찾을 수 없습니다. 페이지를 새로고침해 보세요.");
  if (m.drm) throw new Error(m.drmReason ?? "DRM으로 보호된 영상은 받을 수 없습니다.");
  if (m.blockedReason) throw new Error(m.blockedReason);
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

export function pump() {
  // 생방송 녹화는 몇 시간씩 걸리므로 동시 다운로드 수에 세지 않고 바로 시작한다 (녹화 때문에 다른 다운로드가 밀리지 않게)
  const active = [...state.jobs.values()].filter((j) => ACTIVE.has(j.state) && !j.live).length;
  let free = state.settings.maxConcurrent - active;
  for (const j of [...state.jobs.values()].sort((a, b) => a.createdAt - b.createdAt)) {
    if (j.state !== "queued") continue;
    if (!j.live) {
      if (free <= 0) continue;
      free--;
    }
    start(j).catch((e) => {
      // yt-dlp 녹화를 시작하지 못하면 브라우저 녹화로 바꿔 본다
      const msg = String(e?.message ?? e);
      if (j.live && j.kind === "youtube" && msg !== "canceled" && switchToBrowserRecording(j, msg)) return;
      fail(j, e);
    });
  }
}

function fail(j: JobInternal, e: unknown) {
  if (FINAL.has(j.state)) return;
  const msg = String((e as any)?.message ?? e);
  j.state = msg === "canceled" ? "canceled" : "error";
  if (j.state === "error") j.error = msg;
  j.finishedAt = Date.now();
  // 엔진은 실패한 파일을 지운다. 이어받기 정보도 버린다 (다시 시도하면 처음부터)
  j.resumeName = j.checkpoint = j.resuming = undefined;
  j.recovering = j.recoverPlan = undefined;
  removeHeaderRules(j.jobId);
  notify(j);
  changed();
  pump();
}

async function mediaPlaylist(url: string, m: DetectedMedia, role: TrackPlan["role"], priv?: boolean): Promise<TrackPlan> {
  const text = await fetchText(url, m.headers, m.url, !!priv);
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
  const v = resolveChoice(m, j.variantId)!;
  j.state = "preparing";
  j.error = undefined;
  changed();
  if (__PERSONAL__ && m.kind === "youtube") return startYouTube(j, v);
  const { rule, fetch: fetchHeaders } = splitHeaders(m.headers);
  // 브라우저 다운로드로 받던 단일 파일: 브라우저의 이어받기를 먼저 시도한다 (안 되면 아래에서 새로 받음)
  if (j.resuming && !j.resumeName && j.downloadId != null && m.kind === "http") {
    j.resuming = undefined;
    const id = j.downloadId;
    const ok = await api.downloads.resume(id).then(
      () => true,
      () => false,
    );
    if (ok) {
      j.state = "downloading";
      j.lastTick = Date.now();
      j.lastBytes = j.bytes;
      changed();
      ensurePolling();
      return;
    }
    j.downloadId = undefined;
    await api.downloads.erase({ id }).catch(() => {});
  }

  // 단일 파일을 엔진이 직접 받는다 (헤더 재현, 이어받기, 메모리에 통째로 올리지 않음)
  const engineHttp = async (url: string, ext: string) => {
    await addHeaderRules(j.jobId, hostsOf([m.url, url]), rule, m.url);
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
      incognito: j.incognito,
      // 시크릿이 아니면 이어받기용 이름(vkr-)으로 받아, 브라우저를 다시 켜도 받은 부분을 남긴다
      outName: j.incognito ? undefined : (j.resumeName ??= `vkr-${j.jobId}-out.${ext}`),
      resume: j.resuming ? j.checkpoint : undefined,
    };
    if (!plan.resume) j.checkpoint = undefined;
    j.resuming = undefined;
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
    // 시크릿 작업도 브라우저 다운로드를 쓰지 않는다: 브라우저 다운로드는 일반 프로필 쿠키를 붙이고, 받은 파일에 원본 주소를 기록한다
    // 화질별로 주소가 다른 파일(네이버 영상 등)은 고른 화질의 주소를 받는다
    const fileUrl = v?.video && /^https?:/i.test(v.video) ? v.video : m.url;
    if (state.settings.segmentConcurrency <= 1 && !rule.length && !(__PERSONAL__ && j.targetPath) && !j.incognito) return startHttp(j, m, rule, fileUrl);
    return engineHttp(fileUrl, m.ext || "mp4");
  }

  let tracks: TrackPlan[] = [];
  if (m.kind === "hls") {
    if (j.audioOnly) {
      if (v.audio) tracks.push(await mediaPlaylist(v.audio, m, "audio", j.incognito));
      else if (v.video) tracks.push(await mediaPlaylist(v.video, m, "muxed", j.incognito));
    } else {
      if (v.video) tracks.push(await mediaPlaylist(v.video, m, v.audio ? "video" : "muxed", j.incognito));
      if (v.audio) tracks.push(await mediaPlaylist(v.audio, m, "audio", j.incognito));
    }
  } else {
    const info = parseDash(await fetchText(m.url, m.headers, m.url, !!j.incognito), m.url, state.settings.preferredAudioLang);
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

  await addHeaderRules(j.jobId, hostsOf([m.url, ...allUrls(tracks)]), rule, m.url);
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
    incognito: j.incognito,
  };
  j.live = live;
  if (live) {
    j.startedAt = Date.now();
    // 녹화 중에 브라우저가 갑자기 꺼지면 다시 켤 때 이 정보로 복구한다 (시크릿 창은 디스크에 남기지 않음)
    if (!j.incognito) j.recoverPlan = { roles: tracks.map((t) => t.role), ext: plan.ext, audioOnly: plan.audioOnly };
  }
  j.segmentsTotal = tracks.reduce((n, t) => n + t.segments.length, 0);
  j.state = "downloading";
  j.lastTick = Date.now();
  changed();
  await engine({ cmd: "start", plan });
}

// ---------- 단일 파일: 브라우저 다운로드로 바로 받는다 (이어받기·쿠키 처리를 브라우저가 맡음) ----------
async function startHttp(j: JobInternal, m: DetectedMedia, rule: [string, string][], url = m.url) {
  await addHeaderRules(j.jobId, hostsOf([url]), rule, m.url);
  refreshTitle(j);
  const filename = joinPath(state.settings.subfolder, `${j.filename}.${m.ext || "mp4"}`);
  const id = await api.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: noPrompt(j) ? false : state.settings.saveAs, ...privateDownload(j) });
  j.downloadId = id;
  j.state = "downloading";
  j.lastTick = Date.now();
  j.lastBytes = 0;
  changed();
  ensurePolling();
}

/**
 * 시크릿 창 작업의 브라우저 다운로드.
 * Firefox: 사생활 보호 세션의 다운로드로 받는다 (일반 창 다운로드 목록에 남지 않음).
 * Chrome은 확장이 받는 파일이 늘 일반 프로필 다운로드 기록에 들어가므로, 끝나면 기록을 지운다 (forgetBrowserDownload).
 */
function privateDownload(j: JobInternal): object {
  return __BROWSER__ === "firefox" && j.incognito ? { incognito: true } : {};
}

/**
 * Chrome: 시크릿 작업의 브라우저 다운로드 기록만 지운다 (파일은 그대로).
 * 개인용 빌드는 열기·폴더 열기를 컴패니언이 맡으므로 끝나자마자 지우고, 아니면 목록에서 지울 때(now) 지운다.
 */
async function forgetBrowserDownload(j: JobInternal, now = false) {
  if (__BROWSER__ === "firefox" || !j.incognito || j.downloadId == null) return;
  if (!now && !__PERSONAL__) return;
  const id = j.downloadId;
  if (__PERSONAL__ && !j.localPath) {
    const [d] = await api.downloads.search({ id }).catch(() => [] as chrome.downloads.DownloadItem[]);
    if (d?.filename) j.localPath = d.filename;
  }
  j.downloadId = undefined;
  await api.downloads.erase({ id }).catch(() => {});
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

/** "음성만 · MP3"로 고른 작업(브라우저가 받은 HLS/DASH 음성)은 끝나기 전에 컴패니언이 MP3로 바꾼다 */
const mp3Converting = new Set<string>();
function wantsMp3(j: JobInternal) {
  return __PERSONAL__ && j.kind !== "youtube" && !!j.src && resolveChoice(j.src, j.variantId)?.audioFormat === "mp3";
}
async function convertToMp3(j: JobInternal) {
  j.state = "saving";
  changed();
  try {
    const dlId = j.downloadId;
    let p = j.localPath;
    if (!p && dlId != null) p = (await api.downloads.search({ id: dlId }).catch(() => [] as chrome.downloads.DownloadItem[]))[0]?.filename;
    if (!p) throw new Error("받은 파일 경로를 알 수 없습니다.");
    const r = await companionCall<{ path: string; size: number }>("toMp3", { path: p, private: !!j.incognito }, 30 * 60_000);
    j.localPath = r.path;
    j.bytes = r.size;
    j.ext = "mp3";
    // 브라우저 다운로드 기록은 지워진 M4A를 가리키므로 지운다 (열기·폴더 열기는 컴패니언이 localPath로 한다)
    if (dlId != null) {
      j.downloadId = undefined;
      await api.downloads.erase({ id: dlId }).catch(() => {});
    }
  } catch (e: any) {
    j.warnings = [...(j.warnings ?? []), `MP3로 바꾸지 못해 M4A로 저장했습니다: ${String(e?.message ?? e)}`];
  }
}

function completeJob(j: JobInternal) {
  if (FINAL.has(j.state)) return;
  if (wantsMp3(j) && !mp3Converting.has(j.jobId)) {
    mp3Converting.add(j.jobId);
    convertToMp3(j).finally(() => {
      mp3Converting.delete(j.jobId);
      markDone(j);
    });
    return;
  }
  if (mp3Converting.has(j.jobId)) return;
  markDone(j);
}

function markDone(j: JobInternal) {
  if (FINAL.has(j.state)) return;
  j.state = "done";
  j.percent = 100;
  j.finishedAt = Date.now();
  j.resumeName = j.checkpoint = undefined;
  j.recovering = j.recoverPlan = undefined;
  releaseEngine(j);
  removeHeaderRules(j.jobId);
  notify(j);
  changed();
  pump();
  if (j.incognito) forgetBrowserDownload(j).then(() => changed());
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
    if (e.p.checkpoint) j.checkpoint = e.p.checkpoint;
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
    if (e.r.opfsName) engine({ cmd: "release", jobId: e.r.jobId, opfsName: e.r.opfsName, blobUrl: e.blobUrl }).catch(() => {});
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
    refreshTitle(j);
    const r = await writeToTarget(j, e.r.opfsName, e.blobUrl, e.r.ext, e.r.size);
    if (r === "done") return completeJob(j);
    if (r === "canceled") return releaseEngine(j);
    // 컴패니언이 이 명령을 모르는 옛 버전이면 예전 방식(브라우저 다운로드 → 옮기기)으로 저장
  }
  try {
    refreshTitle(j);
    const filename = joinPath(state.settings.subfolder, `${j.filename}.${e.r.ext}`);
    j.downloadId = await api.downloads.download({ url: e.blobUrl, filename, conflictAction: "uniquify", saveAs: noPrompt(j) ? false : state.settings.saveAs, ...privateDownload(j) });
    changed();
    ensurePolling();
  } catch (err) {
    releaseEngine(j);
    fail(j, `파일 저장 실패: ${String((err as any)?.message ?? err)}`);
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
  const resumeBase = j.resuming ? j.ytBase : undefined;
  j.resuming = undefined;
  j.ytSubfolder ??= state.settings.subfolder;
  // 생방송: 브라우저와 따로 도는 녹화기가 녹화한다 (브라우저를 닫아도 계속, 끝내면 MP4로 정리)
  if (j.src!.live) {
    const r = await companionCall<{ base?: string }>("recStart", {
      jobId: j.jobId,
      url: j.src!.url,
      auto: !!j.src!.ytdlpAuto,
      height: v.height,
      audioOnly: j.audioOnly || !!v.audioOnly,
      container: state.settings.container,
      subfolder: j.ytSubfolder,
      filename: j.filename,
      target: j.targetPath,
      unique: !!j.uniqueTarget,
      private: !!j.incognito,
    });
    j.live = true;
    j.startedAt ??= Date.now();
    if (r?.base) j.ytBase = r.base;
    return;
  }
  const r = await companionCall<{ base?: string }>("download", {
    auto: !!j.src!.ytdlpAuto,
    jobId: j.jobId,
    url: j.src!.url,
    height: v.height,
    audioOnly: j.audioOnly || !!v.audioOnly,
    audioFormat: v.audioFormat,
    container: state.settings.container,
    subfolder: j.ytSubfolder,
    filename: j.filename,
    target: j.targetPath,
    unique: !!j.uniqueTarget,
    private: !!j.incognito,
    // 이어받기: 지난번과 같은 이름으로 받아야 yt-dlp가 받다 만 .part 파일에 이어 붙인다
    resumeBase,
  });
  if (r?.base) j.ytBase = r.base;
}

function onCompanion(e: CompanionEvent) {
  if (e.ev === "mcp") return; // AI 요청은 mcp.ts가 처리
  if (e.ev === "disconnected") {
    for (const j of state.jobs.values()) {
      if (j.kind !== "youtube" || !ACTIVE.has(j.state)) continue;
      // 녹화기는 컴패니언과 따로 돌므로 녹화는 계속된다: 잠시 뒤 새 컴패니언으로 다시 이어 본다
      if (isRecording(j) && j.state !== "queued" && j.state !== "preparing") continue;
      fail(j, e.error);
    }
    if (state.jobs.size && [...state.jobs.values()].some(isRecording)) setTimeout(reattachRecordings, 3000);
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
    j.ytBase = undefined;
    if (e.warning) j.warnings = [...(j.warnings ?? []), e.warning];
    j.localPath = e.path;
    j.bytes = e.size ?? j.bytes;
    j.state = "done";
    j.percent = 100;
    j.finishedAt = Date.now();
    notify(j);
    changed();
    pump();
  } else if (e.ev === "failed") {
    // 생방송: 같은 페이지에서 브라우저가 찾은 방송이 있으면 브라우저 녹화로 바꿔 바로 이어서 녹화한다
    if (e.error !== "canceled" && j.live && switchToBrowserRecording(j, e.error)) return;
    // 유튜브가 아닌 사이트는 브라우저 방식으로 다시 받을 수 있다고 알려 준다
    const site = j.src?.site;
    const hint =
      e.error !== "canceled" && site && site !== "YouTube"
        ? needsLogin(e.error)
          ? ` (로그인이 필요해 yt-dlp로 받지 못했습니다. 브라우저 방식은 로그인 상태로 받으므로, 찾은 영상 목록에서 브라우저가 찾은 ${site} 영상으로 받아 보세요.)`
          : ` (yt-dlp로 받지 못했습니다. 찾은 영상 목록에서 브라우저가 찾은 ${site} 영상으로 다시 받아 보세요.)`
        : "";
    fail(j, `${e.error}${hint}`);
  }
}

/** 로그인(성인 인증·회원 전용 등)이 필요해서 실패했는가 */
const needsLogin = (err: string) => /log(ged)?[ -]?in|sign[ -]?in|cookies|authenticat|age[ -]?(restrict|verif|gate)|adult|members?[ -]only|subscriber|private|로그인|성인|인증/i.test(err);

/**
 * yt-dlp 녹화가 실패했을 때: 같은 탭·같은 페이지에서 브라우저가 찾은 생방송이 있으면 그것으로 녹화를 새로 시작한다.
 * 브라우저 녹화는 사용자의 로그인 상태로 받으므로 로그인이 필요한 방송도 된다. 바꿨으면 true
 */
function switchToBrowserRecording(j: JobInternal, err: string): boolean {
  const page = j.src?.pageUrl ?? j.src?.url;
  const alt = [...tabMedia(j.tabId).values()].find((m) => m.live && m.kind !== "youtube" && !m.drm && !m.blockedReason && (!m.pageUrl || m.pageUrl === page));
  if (!alt) return false;
  const why = needsLogin(err) ? "로그인이 필요한 방송이라 yt-dlp로 녹화할 수 없어" : `yt-dlp로 녹화하지 못해 (${err.slice(0, 120)})`;
  fail(j, `${why} 브라우저 녹화로 바꿨습니다. 새로 생긴 녹화 항목을 보세요.`);
  // 원래 고른 화질 이하에서 가장 좋은 것 (없으면 가장 낮은 화질)
  const want = resolveChoice(j.src!, j.variantId)?.height ?? Infinity;
  const vids = alt.variants.filter((v) => !v.audioOnly).sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
  const v = vids.find((x) => (x.height ?? 0) <= want) ?? vids[vids.length - 1] ?? alt.variants[0];
  if (!v) return false;
  try {
    // 고른 저장 위치를 그대로 쓰되, 덮어쓰지 않게 번호를 붙인다
    enqueue(j.tabId, alt.id, v.id, j.audioOnly, { targetPath: j.targetPath, uniqueTarget: j.targetPath ? true : j.uniqueTarget, incognito: j.incognito });
  } catch (e2: any) {
    j.error += ` (브라우저 녹화도 시작하지 못했습니다: ${String(e2?.message ?? e2)})`;
    changed();
  }
  return true;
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
  if (__PERSONAL__ && j.kind === "youtube") {
    await companionCall("recStop", { jobId });
    j.state = "muxing"; // 녹화기가 MP4로 정리하는 중
    changed();
    return;
  }
  await engine({ cmd: "stopLive", jobId });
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
  if (j.resumeName) {
    engine({ cmd: "release", jobId: j.jobId, opfsName: j.resumeName }).catch(() => {});
    j.resumeName = j.checkpoint = undefined;
  }
  if (__PERSONAL__ && j.kind === "youtube" && j.ytBase && j.state !== "done") {
    companionCall("discardPartial", { base: j.ytBase, target: j.targetPath, subfolder: j.ytSubfolder ?? state.settings.subfolder }).catch(() => {});
    j.ytBase = undefined;
  }
}

export function retryJob(jobId: string) {
  const j = state.jobs.get(jobId);
  if (!j || !j.src) throw new Error("다시 시도할 정보가 없습니다 (브라우저를 다시 시작한 경우 페이지에서 새로 감지해 주세요).");
  if (j.interrupted === "resume") return resumeJob(j);
  if (j.interrupted) discardPartial(j);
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
    interrupted: undefined,
    resumeName: undefined,
    checkpoint: undefined,
    resuming: undefined,
    ytBase: undefined,
    ytSubfolder: undefined,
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
  if (j) {
    forgetBrowserDownload(j, true);
    if (j.interrupted) discardPartial(j);
  }
  state.jobs.delete(jobId);
  changed();
}

/** 끝난 작업 지우기. 일반 창과 시크릿 창은 각자 자기 목록만 지운다 */
export function clearFinished(incognito = false) {
  for (const [id, j] of state.jobs) {
    // 이어받을 수 있는 멈춘 작업은 "끝난 항목"이 아니므로 남긴다 (지우려면 X)
    if (!FINAL.has(j.state) || !sameSpace(j, incognito) || j.interrupted === "resume") continue;
    if (j.interrupted) discardPartial(j);
    forgetBrowserDownload(j, true);
    state.jobs.delete(id);
  }
  changed();
}

/** 시크릿 창을 모두 닫았을 때: 시크릿 작업은 멈추고 목록과 브라우저 다운로드 기록에서 지운다 (받은 파일은 남긴다) */
export async function purgePrivate() {
  const list = [...state.jobs.values()].filter((j) => j.incognito);
  for (const j of list) if (!FINAL.has(j.state)) await cancelJob(j.jobId).catch(() => {});
  for (const j of list) {
    await forgetBrowserDownload(j, true);
    state.jobs.delete(j.jobId);
  }
  const before = state.queue.length;
  state.queue = state.queue.filter((q) => !q.incognito);
  if (list.length || before !== state.queue.length) changed();
}

/** 브라우저를 새로 켰을 때 끝나지 않은 작업은 이어갈 수 없다 */
export function markInterrupted() {
  for (const j of state.jobs.values()) {
    if (isRecording(j) || j.recovering) continue; // 브라우저와 따로 도는 yt-dlp 녹화, 복구 중인 녹화
    if (!FINAL.has(j.state)) {
      j.state = "error";
      j.error = "브라우저가 다시 시작되어 작업이 중단되었습니다.";
      j.finishedAt = Date.now();
    }
  }
  changed();
}

/** 브라우저와 따로 도는 yt-dlp 녹화인가 */
const isRecording = (j: JobInternal) => __PERSONAL__ && j.kind === "youtube" && !!j.live && !FINAL.has(j.state);

/** 브라우저가 갑자기 꺼져 끊긴 브라우저 녹화: 엔진에 남은 녹화 파일을 합쳐 저장하게 한다 (결과는 보통 완료처럼 온다) */
export function recoverRecordings() {
  for (const j of state.jobs.values()) {
    if (!j.recovering || !j.recoverPlan || FINAL.has(j.state)) continue;
    const { roles, ext, audioOnly } = j.recoverPlan;
    engine({ cmd: "recover", jobId: j.jobId, roles, ext, audioOnly }).catch((e) => fail(j, `녹화를 복구하지 못했습니다: ${String(e?.message ?? e)}`));
  }
}

/** 브라우저를 다시 켰을 때: 녹화기에 다시 이어 붙는다. 그사이 끝났으면 완료가, 녹화 기록이 없으면 실패가 온다 */
export function reattachRecordings() {
  for (const j of state.jobs.values()) {
    if (!isRecording(j)) continue;
    companionCall<{ state: string }>("recAttach", { jobId: j.jobId }).then(
      (r) => {
        if (r?.state === "finishing") j.state = "muxing";
        changed();
      },
      (e) => fail(j, `녹화를 이어 보지 못했습니다: ${String(e?.message ?? e)}`),
    );
  }
}

function notify(j: JobInternal) {
  if (!state.settings.notify || j.state === "canceled") return;
  const ok = j.state === "done";
  // 시크릿 작업은 파일 이름·오류 내용을 알림에 쓰지 않는다 (Windows 알림 센터에 기록이 남음)
  const message = j.incognito ? "시크릿 창의 다운로드" : ok ? j.filename : `${j.filename}\n${j.error ?? ""}`;
  try {
    const p: any = api.notifications?.create(`vk-${j.jobId}`, {
      type: "basic",
      iconUrl: api.runtime.getURL("icons/128.png"),
      title: ok ? "다운로드 완료" : "다운로드 실패",
      message,
    });
    p?.catch?.(() => {});
  } catch {
    /* 알림 권한 없음 */
  }
}

export function jobKey(m: DetectedMedia) {
  return hashString(m.url);
}
