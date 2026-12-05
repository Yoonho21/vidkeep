// AI(MCP) 연결: 컴패니언이 로컬 통로로 받은 AI 요청({ev:"mcp"})을 처리하고 mcpReply로 답한다 (개인용 빌드).
// 설정의 "AI 연결 허용"(aiControl)이 켜져 있을 때만 컴패니언이 통로를 연다.
// AI가 시작한 다운로드는 저장 창을 띄우지 않고 기본 폴더(다운로드 폴더 아래 하위 폴더)에 받는다.
import type { AiStatus } from "../shared/messages";
import type { DetectedMedia, JobInfo, Settings, Variant } from "../shared/types";
import { api } from "../shared/util";
import { companionCall, onCompanionEvent } from "./companion";
import { cancelJob, clearFinished, enqueue, removeJob, retryJob, stopLive } from "./jobs";
import { findQueued, queueAdd, queueClear, queueMove, queueRemove, queueSetVariant, queueStart, queueView } from "./queue";
import { changed, clearTab, setSettings, state, tabMedia } from "./store";

export const aiStatus: AiStatus = { on: false, listening: false };

const ACTIVE = new Set(["queued", "preparing", "downloading", "muxing", "saving"]);
/** AI가 바꿀 수 있는 설정 (저장 위치 묻기·AI 연결 자체는 사용자만 바꾼다) */
const AI_SETTINGS: (keyof Settings)[] = ["subfolder", "container", "maxConcurrent", "segmentConcurrency", "preferredAudioLang", "minSizeKB", "notify"];

let refreshTimer: any;
let retryTimer: any;
let retryDelay = 5_000;

/** 설정에 맞춰 컴패니언의 통로를 열거나 닫고, 상태를 갱신한다 */
export async function syncAi() {
  if (!__PERSONAL__) return;
  const want = !!state.settings.aiControl;
  clearTimeout(refreshTimer);
  clearTimeout(retryTimer);
  if (!want && !aiStatus.on) return;
  try {
    const r = await companionCall<{ on: boolean; listening: boolean; error?: string; script?: string }>("mcpEnable", { on: want, browser: __BROWSER__ }, 15_000);
    Object.assign(aiStatus, { on: r.on, listening: r.listening, error: r.error, script: r.script });
    retryDelay = 5_000;
    // 통로가 열리는 데 잠깐 걸리고, 다른 브라우저가 쥐고 있던 통로를 넘겨받을 수도 있으므로 주기적으로 상태를 다시 본다
    if (want) refreshTimer = setTimeout(syncAi, aiStatus.listening ? 30_000 : 2_000);
  } catch (e: any) {
    Object.assign(aiStatus, { on: want, listening: false, error: String(e?.message ?? e) });
    if (want) {
      retryTimer = setTimeout(syncAi, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 60_000);
    }
  }
  changed();
}

export function installAiBridge(ready: Promise<unknown>) {
  if (!__PERSONAL__) return;
  onCompanionEvent((e) => {
    if (e?.ev === "disconnected") {
      // 컴패니언이 끝났다. 허용 상태면 다시 띄운다
      if (aiStatus.on || state.settings.aiControl) {
        aiStatus.listening = false;
        aiStatus.error = e.error;
        clearTimeout(retryTimer);
        retryTimer = setTimeout(syncAi, retryDelay);
        changed();
      }
      return;
    }
    if (e?.ev !== "mcp") return;
    (async () => {
      await ready;
      if (!state.settings.aiControl) throw new Error("VidKeep 설정에서 AI 연결이 꺼져 있습니다.");
      return runOp(String(e.op), e.args && typeof e.args === "object" ? e.args : {});
    })().then(
      (result) => companionCall("mcpReply", { rid: e.rid, ok: true, result: result ?? null }).catch(() => {}),
      (err) => companionCall("mcpReply", { rid: e.rid, ok: false, error: String(err?.message ?? err) }).catch(() => {}),
    );
  });
  ready.then(syncAi);
}

// ---------- 도구 ----------
async function runOp(op: string, a: Record<string, any>): Promise<unknown> {
  switch (op) {
    case "status":
      return {
        version: __VERSION__,
        browser: __BROWSER__,
        activeJobs: [...state.jobs.values()].filter((j) => ACTIVE.has(j.state)).length,
        queue: state.queue.length,
        saveFolder: `다운로드 폴더\\${state.settings.subfolder || ""}`,
      };
    case "list_tabs":
      return listTabs();
    case "list_media": {
      const tabId = await resolveTab(a.tabId);
      return { tabId, media: [...tabMedia(tabId).values()].map((m) => mediaView(tabId, m)) };
    }
    case "download_media": {
      const tabId = await resolveTab(a.tabId);
      const m = findMedia(tabId, a.mediaId);
      const { v, audioOnly } = chooseVariant(m, a);
      const j = enqueue(tabId, m.id, v.id, audioOnly, { byAi: true });
      return { jobId: j.jobId, filename: j.filename, variant: v.label, audioOnly, live: !!m.live };
    }
    case "stop_recording":
      await stopLive(str(a.jobId, "jobId"));
      return true;
    case "queue_list":
      return queueView().map((q, i) => ({ position: i + 1, qid: q.qid, title: q.title, tabId: q.tabId, mediaId: q.mediaId, variant: q.variantLabel, variantId: q.variantId, audioOnly: q.audioOnly, variants: q.variants, restored: !!q.restored }));
    case "queue_add": {
      const tabId = await resolveTab(a.tabId);
      const m = findMedia(tabId, a.mediaId);
      const ex = findQueued(tabId, m.id);
      if (ex) return { added: false, alreadyQueued: true, position: state.queue.indexOf(ex) + 1, qid: ex.qid };
      const { v, audioOnly } = chooseVariant(m, a);
      const r = queueAdd(tabId, m.id, v.id, audioOnly);
      return { ...r, qid: state.queue[state.queue.length - 1]?.qid, variant: v.label };
    }
    case "queue_remove":
      queueRemove(str(a.qid, "qid"));
      return true;
    case "queue_move":
      queueMove(str(a.qid, "qid"), Math.trunc(Number(a.delta)) || 0);
      return true;
    case "queue_set_variant":
      queueSetVariant(str(a.qid, "qid"), str(a.variantId, "variantId"));
      return true;
    case "queue_clear":
      queueClear();
      return true;
    case "queue_start":
      return queueStart({ byAi: true });
    case "list_jobs": {
      const f = String(a.state || "all");
      const limit = Math.min(200, Math.max(1, Number(a.limit) || 20));
      const list = [...state.jobs.values()]
        .filter((j) => (f === "active" ? ACTIVE.has(j.state) : f === "done" ? j.state === "done" : f === "failed" ? j.state === "error" || j.state === "canceled" : true))
        .sort((x, y) => y.createdAt - x.createdAt)
        .slice(0, limit);
      return Promise.all(list.map(jobView));
    }
    case "get_job": {
      const j = state.jobs.get(str(a.jobId, "jobId"));
      if (!j) throw new Error("그 작업을 찾을 수 없습니다. list_jobs로 jobId를 확인하세요.");
      return jobView(j);
    }
    case "cancel_job":
      await cancelJob(str(a.jobId, "jobId"));
      return true;
    case "retry_job":
      return { jobId: retryJob(str(a.jobId, "jobId")) };
    case "remove_job":
      removeJob(str(a.jobId, "jobId"));
      return true;
    case "clear_finished":
      clearFinished();
      return true;
    case "rescan_tab": {
      const tabId = await resolveTab(a.tabId);
      clearTab(tabId);
      await api.tabs.reload(tabId);
      return { tabId, note: "페이지를 새로고침했습니다. 영상이 재생되어야 감지되는 사이트가 많으니, 몇 초 뒤 list_media로 다시 확인하세요." };
    }
    case "get_settings":
      return settingsView();
    case "set_settings": {
      const patch: Partial<Settings> = {};
      for (const [k, v] of Object.entries(a)) {
        if (!AI_SETTINGS.includes(k as keyof Settings)) throw new Error(`AI가 바꿀 수 없는 설정입니다: ${k} (바꿀 수 있는 것: ${AI_SETTINGS.join(", ")})`);
        (patch as any)[k] = v;
      }
      if (patch.container && patch.container !== "mp4" && patch.container !== "mkv") throw new Error("container는 mp4 또는 mkv여야 합니다.");
      await setSettings(patch);
      return settingsView();
    }
    default:
      throw new Error(`알 수 없는 도구: ${op}`);
  }
}

function str(v: unknown, name: string): string {
  if (typeof v !== "string" || !v) throw new Error(`${name}가 필요합니다.`);
  return v;
}

function settingsView() {
  const s = state.settings;
  return Object.fromEntries(AI_SETTINGS.map((k) => [k, s[k]]));
}

async function listTabs() {
  const [focused] = await api.tabs.query({ active: true, lastFocusedWindow: true });
  const tabs = await api.tabs.query({});
  return tabs
    .filter((t) => t.id != null && t.id >= 0 && /^https?:/i.test(t.url || ""))
    .map((t) => {
      const media = [...tabMedia(t.id!).values()];
      return {
        tabId: t.id,
        title: t.title,
        url: t.url,
        focused: t.id === focused?.id,
        media: media.length,
        downloadable: media.filter((m) => !m.drm && !m.blockedReason).length,
      };
    });
}

/** tabId가 없으면 지금 보고 있는 탭 */
async function resolveTab(tabId: unknown): Promise<number> {
  if (tabId != null && tabId !== "") {
    const id = Number(tabId);
    const t = await api.tabs.get(id).catch(() => undefined);
    if (!t) throw new Error(`탭 ${tabId}을(를) 찾을 수 없습니다. list_tabs로 확인하세요.`);
    return id;
  }
  const [t] = await api.tabs.query({ active: true, lastFocusedWindow: true });
  if (t?.id == null) throw new Error("지금 보고 있는 탭을 알 수 없습니다. tabId를 지정하세요.");
  return t.id;
}

function findMedia(tabId: number, mediaId: unknown): DetectedMedia {
  const list = [...tabMedia(tabId).values()];
  if (!list.length) throw new Error("이 탭에서 찾은 영상이 없습니다. 페이지에서 영상을 재생하거나 rescan_tab을 쓴 뒤 다시 확인하세요.");
  const m = mediaId ? tabMedia(tabId).get(String(mediaId)) : list.find((x) => !x.drm && !x.blockedReason);
  if (!m) throw new Error(mediaId ? "그 영상을 찾을 수 없습니다. list_media로 mediaId를 확인하세요." : "받을 수 있는 영상이 없습니다 (DRM 등).");
  if (m.drm) throw new Error(m.drmReason ?? "DRM으로 보호된 영상은 받을 수 없습니다.");
  if (m.blockedReason) throw new Error(m.blockedReason);
  return m;
}

/** variantId > maxHeight(이하 중 가장 큰 것) > 기본(목록 첫 화질) 순으로 고른다 */
function chooseVariant(m: DetectedMedia, a: Record<string, any>): { v: Variant; audioOnly: boolean } {
  const audioOnly = !!a.audioOnly;
  if (a.variantId) {
    const v = m.variants.find((x) => x.id === a.variantId);
    if (!v) throw new Error("그 화질(variantId)이 없습니다. list_media로 확인하세요.");
    return { v, audioOnly: audioOnly || !!v.audioOnly };
  }
  if (audioOnly) {
    const ao = m.variants.find((x) => x.audioOnly);
    return { v: ao ?? m.variants[0], audioOnly: true };
  }
  const video = m.variants.filter((x) => !x.audioOnly);
  const max = Number(a.maxHeight) || 0;
  if (max > 0) {
    const fit = video.filter((x) => (x.height ?? 0) > 0 && x.height! <= max).sort((x, y) => y.height! - x.height! || (y.bandwidth ?? 0) - (x.bandwidth ?? 0));
    if (fit[0]) return { v: fit[0], audioOnly: false };
    const low = video.filter((x) => (x.height ?? 0) > 0).sort((x, y) => x.height! - y.height!);
    if (low[0]) return { v: low[0], audioOnly: false };
  }
  return { v: video[0] ?? m.variants[0], audioOnly: false };
}

function mediaView(tabId: number, m: DetectedMedia) {
  const q = findQueued(tabId, m.id);
  return {
    mediaId: m.id,
    title: m.title || state.meta.get(tabId)?.title,
    kind: m.kind,
    duration: m.duration != null && m.duration >= 0 ? Math.round(m.duration) : undefined,
    size: m.size,
    live: !!m.live,
    downloadable: !m.drm && !m.blockedReason,
    reason: m.drm ? m.drmReason ?? "DRM" : m.blockedReason,
    variants: m.variants.map((v) => ({ variantId: v.id, label: v.label, height: v.height, audioOnly: !!v.audioOnly })),
    queuedPosition: q ? state.queue.indexOf(q) + 1 : undefined,
  };
}

async function jobView(j: JobInfo) {
  let path = j.localPath;
  // 브라우저 다운로드로 저장한 파일은 경로를 브라우저에 묻는다
  if (!path && j.state === "done" && j.downloadId != null) {
    const [d] = await api.downloads.search({ id: j.downloadId }).catch(() => [] as chrome.downloads.DownloadItem[]);
    path = d?.filename || undefined;
  }
  const pct = j.percent != null ? Math.round(j.percent * 10) / 10 : undefined;
  let etaSec: number | undefined;
  if (j.state === "downloading" && pct && pct > 0.5 && pct < 100 && j.speed && j.bytes && !j.live) etaSec = Math.round((j.bytes / (pct / 100) - j.bytes) / j.speed);
  return {
    jobId: j.jobId,
    title: j.title,
    filename: j.filename,
    state: j.state,
    percent: pct,
    bytes: j.bytes || undefined,
    speedBytesPerSec: j.state === "downloading" && j.speed ? Math.round(j.speed) : undefined,
    etaSec,
    variant: j.variantLabel,
    path: path ?? j.targetPath,
    error: j.error,
    warnings: j.warnings,
    byAi: !!j.byAi,
    live: !!j.live,
    createdAt: new Date(j.createdAt).toISOString(),
    finishedAt: j.finishedAt ? new Date(j.finishedAt).toISOString() : undefined,
  };
}
