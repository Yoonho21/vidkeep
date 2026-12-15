// VidKeep 백그라운드 진입점 (Chrome: 서비스 워커, Firefox: 상시 백그라운드 페이지)
import { installCloseGuard } from "./close-guard";
import type { ContentMessage, UiRequest, UiState } from "../shared/messages";
import type { DetectedMedia } from "../shared/types";
import { FINAL_STATES } from "../shared/types";
import { api } from "../shared/util";
import { handleContentMessage, installNetworkDetector, pageMoved } from "./detector";
import { restoreHeaderRules } from "./headers";
import {
  ALREADY_RECORDING,
  cancelJob,
  clearFinished,
  enqueue,
  installJobs,
  markInterrupted,
  pump,
  purgePrivate,
  reattachRecordings,
  recordingOf,
  recoverRecordings,
  removeJob,
  retryJob,
  stopLive,
  suggestSave,
} from "./jobs";
import { changed, clearTab, isPrivateTab, notePrivateTab, onChange, removeTab, restore, sameSpace, setSettings, state, tabMedia } from "./store";
import { autoProbe, detectYouTube, scanOpenYouTubeTabs } from "./youtube";
import { COMPANION_LONG_TIMEOUT_MS, COMPANION_MISSING, companionCall } from "./companion";
import { queueAdd, queueAddAll, queueClear, queueMove, queueRemove, queueSetVariant, queueStart, queueView } from "./queue";
import { aiStatus, installAiBridge, syncAi } from "./mcp";
import { installTabAudio, startTabAudio, stopTabAudio, tabAudioOf } from "./tab-audio";

// 리스너는 서비스 워커가 깨어날 때마다 최상위에서 동기적으로 등록해야 한다
installNetworkDetector();
installJobs();
installCloseGuard();
// 탭 소리 녹음: Chrome 개인용 빌드에서만 (Firefox에는 tabCapture가 없다). 빌드 상수를 그대로 써야 다른 빌드에서 코드가 빠진다
if (__PERSONAL__ && __BROWSER__ !== "firefox") installTabAudio((tabId) => changed(tabId));
const ready = (async () => {
  await restore();
  // 서비스 워커가 다시 깨어나면 탭별 시크릿 여부부터 다시 모은다
  for (const t of await api.tabs.query({}).catch(() => [] as chrome.tabs.Tab[])) notePrivateTab(t.id, t.incognito);
  // 꺼져 있는 사이 시크릿 창이 모두 닫혔으면 남은 시크릿 항목을 지운다
  await purgeIfNoPrivateWindow();
  const activeKeys = new Set([...state.jobs.values()].filter((j) => !FINAL_STATES.has(j.state)).map((j) => j.jobId));
  await restoreHeaderRules(activeKeys).catch(() => {});
  refreshAllBadges();
  if (__PERSONAL__) scanOpenYouTubeTabs(api);
  // 브라우저를 닫은 동안에도 이어진 yt-dlp 녹화를 다시 이어 본다
  if (__PERSONAL__) reattachRecordings();
  // 브라우저가 갑자기 꺼져 끊긴 브라우저 녹화는 그때까지 녹화한 부분을 복구해 저장한다
  recoverRecordings();
})();
// 개인용: 영상을 찾은 목록 밖 사이트를 yt-dlp로 받을 수 있는지 자동으로 확인한다
if (__PERSONAL__) onChange((tabId) => tabId != null && ready.then(() => autoProbe(tabId)));

// AI(MCP) 연결: 설정이 켜져 있으면 컴패니언에 로컬 통로를 열게 한다 (개인용 빌드)
installAiBridge(ready);

api.runtime.onStartup?.addListener(async () => {
  await ready;
  markInterrupted();
});
api.runtime.onInstalled.addListener(async () => {
  await ready;
  if (__BROWSER__ !== "firefox") chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {});
});

// ---------- 탭 수명 ----------
api.tabs.onCreated.addListener((tab) => notePrivateTab(tab.id, tab.incognito));
api.tabs.onUpdated.addListener((tabId, info, tab) => {
  notePrivateTab(tabId, tab.incognito);
  if (info.status === "loading" && info.url) clearTab(tabId);
  if (info.url) pageMoved(tabId, info.url);
  if (info.title && tabMedia(tabId).size) changed(tabId);
  // 유튜브는 영상을 넘겨도 페이지를 새로 읽지 않으므로 주소 변화로 감지한다
  if (__PERSONAL__ && (info.url || info.status === "complete")) ready.then(() => detectYouTube(tabId, info.url ?? tab.url, tab.title));
});
api.tabs.onRemoved.addListener((tabId) => removeTab(tabId));

// ---------- 시크릿 창 ----------
// 시크릿 창을 모두 닫으면 시크릿 작업·대기열을 목록에서 지운다 (브라우저가 시크릿 기록을 지우는 것과 같게)
async function purgeIfNoPrivateWindow() {
  if (![...state.jobs.values()].some((j) => j.incognito) && !state.queue.some((q) => q.incognito)) return;
  const wins = await api.windows.getAll().catch(() => undefined);
  if (wins && !wins.some((w) => w.incognito)) await purgePrivate();
}
api.windows.onRemoved.addListener(() => {
  ready.then(purgeIfNoPrivateWindow);
});

// ---------- 배지 ----------
function countFor(tabId: number) {
  let n = 0;
  for (const m of tabMedia(tabId).values()) if (!m.drm && !m.blockedReason) n++;
  return n;
}
const action: typeof chrome.action = (api as any).action ?? (api as any).browserAction;
/** 배지 배경색 (화면의 강조색과 같은 청록) */
const BADGE_COLOR = "#0d9488";
function setBadge(tabId: number) {
  const n = countFor(tabId);
  action.setBadgeText({ tabId, text: n ? String(n) : "" }).catch(() => {});
  action.setBadgeBackgroundColor?.({ tabId, color: BADGE_COLOR })?.catch?.(() => {});
}
async function refreshAllBadges() {
  for (const t of await api.tabs.query({})) if (t.id != null && t.id >= 0) setBadge(t.id);
}
onChange((tabId) => {
  if (tabId != null && tabId >= 0) setBadge(tabId);
  scheduleUiPush(tabId);
});

// ---------- UI 연결 (팝업, 사이드 패널) ----------
const TAB_AUDIO_UNAVAILABLE = "이 빌드에서는 탭 소리 녹음을 쓸 수 없습니다.";
/** 상태 변화를 묶어 화면에 보내는 간격 */
const UI_PUSH_DEBOUNCE_MS = 120;
const ports = new Map<chrome.runtime.Port, number>();
function uiState(tabId: number): UiState {
  const incognito = isPrivateTab(tabId);
  // 순서: yt-dlp 추천 → 브라우저가 찾은 영상 → 추천하지 않는 yt-dlp 항목(로그인이 자주 필요한 사이트 등). 같은 무리에서는 DRM 아닌 것, 새것 먼저
  const rank = (m: DetectedMedia) => (m.preferred ? 0 : m.kind === "youtube" && m.site && m.site !== "YouTube" ? 2 : 1);
  const media = [...tabMedia(tabId).values()].sort((a, b) => rank(a) - rank(b) || Number(a.drm) - Number(b.drm) || b.detectedAt - a.detectedAt);
  // 일반 창과 시크릿 창은 서로의 작업·대기열을 보지 않는다
  const jobs = [...state.jobs.values()]
    .filter((j) => sameSpace(j, incognito))
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(({ src, blobUrl, opfsName, lastBytes, lastTick, ...j }) => j);
  return {
    tabId,
    media: media.map((m) => ({ ...m, headers: [], recording: !!recordingOf(tabId, m) || undefined })),
    jobs,
    queue: queueView(incognito),
    settings: state.settings,
    pageUsesEme: !!state.meta.get(tabId)?.eme,
    incognito,
    browser: __BROWSER__,
    version: __VERSION__,
    ai: __PERSONAL__ ? { ...aiStatus } : undefined,
    tabAudio: (__PERSONAL__ && __BROWSER__ !== "firefox") || undefined,
    audioRec: __PERSONAL__ && __BROWSER__ !== "firefox" ? tabAudioOf(tabId) : undefined,
  };
}
let pushTimer: any;
function scheduleUiPush(_tabId?: number) {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = undefined;
    for (const [port, tabId] of ports) {
      try {
        port.postMessage({ type: "state", state: uiState(tabId) });
      } catch {
        ports.delete(port);
      }
    }
  }, UI_PUSH_DEBOUNCE_MS);
}
/** 확장 자체 페이지(팝업·사이드 패널)에서 온 것인가. 콘텐츠 스크립트는 웹 페이지 주소를 가진다 */
const fromExtensionPage = (url: string | undefined) => !!url && url.startsWith(api.runtime.getURL(""));

api.runtime.onConnect.addListener((port) => {
  if (port.name !== "ui" || !fromExtensionPage(port.sender?.url)) return;
  ports.set(port, -1);
  port.onMessage.addListener(async (msg: any) => {
    if (msg?.type === "subscribe") {
      await ready;
      ports.set(port, msg.tabId);
      port.postMessage({ type: "state", state: uiState(msg.tabId) });
    }
  });
  port.onDisconnect.addListener(() => ports.delete(port));
});

// ---------- 메시지 ----------
async function handleUi(msg: UiRequest): Promise<any> {
  await ready;
  switch (msg.type) {
    case "ui.getState":
      return uiState(msg.tabId);
    case "ui.download": {
      let targetPath: string | undefined;
      let snapshot: DetectedMedia | undefined;
      if (__PERSONAL__ && state.settings.saveAs) {
        // 다운로드를 시작하기 전에 저장 위치부터 고른다 (컴패니언이 Windows 저장 창을 띄움)
        const s = suggestSave(msg.tabId, msg.mediaId, msg.variantId, msg.audioOnly);
        // 이미 녹화 중인 방송이면 저장 창을 띄우기 전에 알린다
        if (recordingOf(msg.tabId, s.snapshot)) throw new Error(ALREADY_RECORDING);
        snapshot = s.snapshot;
        try {
          const r = await companionCall<{ path?: string; canceled?: boolean }>("pickSave", { name: s.filename, ext: s.ext, private: isPrivateTab(msg.tabId) }, COMPANION_LONG_TIMEOUT_MS);
          if (!r?.path) return { canceled: true };
          targetPath = r.path;
        } catch (e: any) {
          // 컴패니언이 없으면 예전처럼 다 받은 뒤 브라우저 저장 창을 띄운다
          if (String(e?.message) !== COMPANION_MISSING) throw e;
        }
      }
      return { jobId: enqueue(msg.tabId, msg.mediaId, msg.variantId, msg.audioOnly, { targetPath, snapshot }).jobId };
    }
    case "ui.cancel":
      return cancelJob(msg.jobId);
    case "ui.stopLive":
      return stopLive(msg.jobId);
    case "ui.retry":
      return retryJob(msg.jobId);
    case "ui.removeJob":
      return removeJob(msg.jobId);
    case "ui.clearFinished":
      return clearFinished(!!msg.incognito);
    case "ui.dismissMedia":
      tabMedia(msg.tabId).delete(msg.mediaId);
      changed(msg.tabId);
      return true;
    case "ui.rescan":
      clearTab(msg.tabId);
      await api.tabs.reload(msg.tabId).catch(() => {});
      return true;
    case "ui.openFile":
      return api.downloads.open(msg.downloadId);
    case "ui.showFile":
      return api.downloads.show(msg.downloadId);
    case "ui.openLocal":
    case "ui.showLocal": {
      if (__PERSONAL__) {
        const p = state.jobs.get(msg.jobId)?.localPath;
        if (p) return companionCall(msg.type === "ui.openLocal" ? "open" : "reveal", { path: p });
      }
      throw new Error("파일 경로가 없습니다.");
    }
    case "ui.queueAdd":
      return queueAdd(msg.tabId, msg.mediaId, msg.variantId, msg.audioOnly);
    case "ui.queueAddAll":
      return queueAddAll(msg.tabId);
    case "ui.queueRemove":
      return queueRemove(msg.qid);
    case "ui.queueMove":
      return queueMove(msg.qid, msg.delta);
    case "ui.queueSetVariant":
      return queueSetVariant(msg.qid, msg.variantId);
    case "ui.queueClear":
      return queueClear(!!msg.incognito);
    case "ui.queueStart":
      return queueStart({ incognito: !!msg.incognito });
    // 조건 안에서 불러야 빌드 상수가 거짓인 빌드에서 녹음 코드가 통째로 빠진다 (throw 뒤 코드는 esbuild가 지우지 않는다)
    case "ui.audioStart":
      if (__PERSONAL__ && __BROWSER__ !== "firefox") {
        // 시크릿 창의 녹음은 일반 다운로드 기록과 섞이므로 아직 막는다
        if (isPrivateTab(msg.tabId)) throw new Error("시크릿 창에서는 탭 소리 녹음을 쓸 수 없습니다.");
        return startTabAudio(msg.tabId, msg.streamId);
      }
      throw new Error(TAB_AUDIO_UNAVAILABLE);
    case "ui.audioStop":
      if (__PERSONAL__ && __BROWSER__ !== "firefox") return stopTabAudio(msg.tabId);
      throw new Error(TAB_AUDIO_UNAVAILABLE);
    case "ui.setSettings":
      await setSettings(msg.patch);
      pump();
      if ("aiControl" in msg.patch) syncAi();
      return state.settings;
    default:
      return undefined;
  }
}

api.runtime.onMessage.addListener((msg: any, sender, reply) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.target) return; // 엔진 ↔ 백그라운드 메시지는 다른 곳에서 처리
  if (typeof msg.type === "string" && msg.type.startsWith("page.")) {
    const tabId = sender.tab?.id ?? -1;
    ready.then(() => handleContentMessage(msg as ContentMessage, tabId));
    return;
  }
  if (typeof msg.type === "string" && msg.type.startsWith("ui.")) {
    // 다운로드·파일 열기 같은 요청은 확장 페이지에서만 받는다 (웹 페이지 쪽 스크립트가 보내면 거부)
    if (!fromExtensionPage(sender.url)) {
      reply({ ok: false, error: "허용되지 않은 요청입니다." });
      return;
    }
    handleUi(msg as UiRequest).then(
      (r) => reply({ ok: true, result: r }),
      (e) => reply({ ok: false, error: String(e?.message ?? e) }),
    );
    return true;
  }
});
