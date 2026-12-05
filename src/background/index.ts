// VidKeep 백그라운드 진입점 (Chrome: 서비스 워커, Firefox: 상시 백그라운드 페이지)
import type { ContentMessage, UiRequest, UiState } from "../shared/messages";
import type { DetectedMedia } from "../shared/types";
import { api } from "../shared/util";
import { handleContentMessage, installNetworkDetector } from "./detector";
import { restoreHeaderRules } from "./headers";
import {
  cancelJob,
  clearFinished,
  enqueue,
  suggestSave,
  installDownloadWatcher,
  installEngineBridge,
  markInterrupted,
  pump,
  removeJob,
  retryJob,
  stopLive,
} from "./jobs";
import { changed, clearTab, onChange, removeTab, restore, setSettings, state, tabMedia } from "./store";
import { detectYouTube, scanOpenYouTubeTabs } from "./youtube";
import { COMPANION_MISSING, companionCall } from "./companion";
import { queueAdd, queueAddAll, queueClear, queueMove, queueRemove, queueSetVariant, queueStart, queueView } from "./queue";
import { aiStatus, installAiBridge, syncAi } from "./mcp";

// 리스너는 서비스 워커가 깨어날 때마다 최상위에서 동기적으로 등록해야 한다
installNetworkDetector();
installDownloadWatcher();
installEngineBridge();

const ready = (async () => {
  await restore();
  const activeKeys = new Set([...state.jobs.values()].filter((j) => !["done", "error", "canceled"].includes(j.state)).map((j) => j.jobId));
  await restoreHeaderRules(activeKeys).catch(() => {});
  refreshAllBadges();
  if (__PERSONAL__) scanOpenYouTubeTabs(api);
})();

// AI(MCP) 연결: 설정이 켜져 있으면 컴패니언에 로컬 통로를 열게 한다 (개인용 빌드)
installAiBridge(ready);

api.runtime.onStartup?.addListener(async () => {
  await ready;
  markInterrupted();
});
api.runtime.onInstalled.addListener(async () => {
  await ready;
  if (!(__BROWSER__ === "firefox")) chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {});
});

// ---------- 탭 수명 ----------
api.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === "loading" && info.url) clearTab(tabId);
  if (info.title && tabMedia(tabId).size) changed(tabId);
  // 유튜브는 영상을 넘겨도 페이지를 새로 읽지 않으므로 주소 변화로 감지한다
  if (__PERSONAL__ && (info.url || info.status === "complete")) ready.then(() => detectYouTube(tabId, info.url ?? tab.url, tab.title));
});
api.tabs.onRemoved.addListener((tabId) => removeTab(tabId));

// ---------- 배지 ----------
function countFor(tabId: number) {
  let n = 0;
  for (const m of tabMedia(tabId).values()) if (!m.drm && !m.blockedReason) n++;
  return n;
}
const action: typeof chrome.action = (api as any).action ?? (api as any).browserAction;
function setBadge(tabId: number) {
  const n = countFor(tabId);
  action.setBadgeText({ tabId, text: n ? String(n) : "" }).catch(() => {});
  action.setBadgeBackgroundColor?.({ tabId, color: "#0d9488" })?.catch?.(() => {});
}
async function refreshAllBadges() {
  for (const t of await api.tabs.query({})) if (t.id != null && t.id >= 0) setBadge(t.id);
}
onChange((tabId) => {
  if (tabId != null && tabId >= 0) setBadge(tabId);
  scheduleUiPush(tabId);
});

// ---------- UI 연결 (팝업, 사이드 패널) ----------
const ports = new Map<chrome.runtime.Port, number>();
function uiState(tabId: number): UiState {
  const media = [...tabMedia(tabId).values()].sort((a, b) => Number(a.drm) - Number(b.drm) || b.detectedAt - a.detectedAt);
  const jobs = [...state.jobs.values()]
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(({ src, blobUrl, opfsName, lastBytes, lastTick, ...j }) => j);
  return {
    tabId,
    media: media.map(({ headers, ...m }) => ({ ...m, headers: [] })),
    jobs,
    queue: queueView(),
    settings: state.settings,
    pageUsesEme: !!state.meta.get(tabId)?.eme,
    browser: __BROWSER__,
    version: __VERSION__,
    ai: __PERSONAL__ ? { ...aiStatus } : undefined,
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
  }, 120);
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
        snapshot = s.snapshot;
        try {
          const r = await companionCall<{ path?: string; canceled?: boolean }>("pickSave", { name: s.filename, ext: s.ext }, 30 * 60_000);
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
      return clearFinished();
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
      return queueClear();
    case "ui.queueStart":
      return queueStart();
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
