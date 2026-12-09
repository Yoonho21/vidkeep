// 팝업과 옆 패널(사이드 패널 / Firefox 사이드바)이 함께 쓰는 화면
// 탭 3개: 찾은 영상(media-view) · 다운로드(jobs-view) · 대기열(queue-view). 여기서는 상태 연결과 그리기만 한다
import { ACTIVE_STATES } from "../shared/types";
import { api } from "../shared/util";
import { ui } from "./ctx";
import { $, call, toast } from "./dom";
import { formatDuration } from "../shared/util";
import { filteredJobs, jobItem, pruneJobThumbs, tickRecordingTimes } from "./jobs-view";
import { mediaCard } from "./media-view";
import { queueRow, queueSummary, startQueue } from "./queue-view";
import { aiCommand, aiCopiedMessage, fillSettings, renderAi } from "./settings-view";

/** 백그라운드와 연결이 끊긴 뒤 다시 잇기까지 */
const RECONNECT_DELAY_MS = 500;
/** '모두 비우기'를 한 번 더 눌러 확인할 수 있는 시간 */
const CONFIRM_WINDOW_MS = 3000;
const isPanel = location.pathname.endsWith("panel.html");
document.body.classList.toggle("panel", isPanel);

type Tab = "media" | "queue" | "jobs";
let currentTab: Tab = "media";
let tabPicked = false;

// ---------- 탭 ----------
function setTab(t: Tab, byUser = false) {
  currentTab = t;
  if (byUser) {
    tabPicked = true;
    try {
      sessionStorage.setItem("vk.tab", t);
    } catch {}
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>("[data-tab]")) {
    const on = b.dataset.tab === t;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  }
  $("panel-media").hidden = t !== "media";
  $("panel-queue").hidden = t !== "queue";
  $("panel-jobs").hidden = t !== "jobs";
  $("eme-warning").hidden = !ui.state?.pageUsesEme || t !== "media";
  updateQbar();
}

function updateQbar() {
  const state = ui.state;
  const n = state?.queue.length ?? 0;
  // 대기열 탭에서는 아래쪽에 같은 버튼이 있으므로 막대를 숨긴다
  $("qbar").hidden = !n || currentTab === "queue";
  $("qbar-n").textContent = String(n);
  $("qbar-hint").textContent = state ? queueSummary(state.queue) : "";
}

// ---------- 그리기 ----------
let lastMediaKey = "";
let lastQueueKey = "";

function render() {
  const { state, tabId } = ui;
  if (!state) return;
  const media = state.media;
  const queue = state.queue;
  const jobs = state.jobs;

  // 목록이 실제로 바뀌었을 때만 다시 그린다 (열어 둔 화질 선택 상자가 닫히지 않게)
  const qSig = queue.map((q) => `${q.qid}:${q.variantId}:${q.tabId}:${q.mediaId}`).join("|");
  const mediaKey = JSON.stringify([tabId, media.map((m) => [m.id, m.title, m.variants.length, m.blockedReason, m.drm, m.duration, m.size, m.thumbnail, m.live, m.recording]), qSig]);
  if (mediaKey !== lastMediaKey) {
    lastMediaKey = mediaKey;
    $("media").replaceChildren(...media.map(mediaCard));
  }
  $("media-empty").hidden = media.length > 0;
  const avail = media.filter((m) => !m.drm && !m.blockedReason && !m.live && !queue.some((q) => q.tabId === tabId && q.mediaId === m.id)).length;
  $("btn-queue-all").hidden = avail < 1 || media.length < 2;
  $("media-count").textContent = media.length ? String(media.length) : "";
  $("eme-warning").hidden = !state.pageUsesEme || currentTab !== "media";

  const queueKey = JSON.stringify([tabId, queue.map((q) => [q.qid, q.variantId, q.restored])]);
  if (queueKey !== lastQueueKey) {
    lastQueueKey = queueKey;
    $("queue").replaceChildren(...queue.map((q, i) => queueRow(q, i, queue.length)));
  }
  $("queue-empty").hidden = queue.length > 0;
  $("queue-footer").hidden = !queue.length;
  $("btn-queue-clear").hidden = !queue.length;
  $("queue-count").textContent = queue.length ? String(queue.length) : "";
  $("queue-size").textContent = queue.length ? `(${queue.length})` : "";
  $("queue-hint").textContent = [queueSummary(queue), `동시에 ${state.settings.maxConcurrent}개씩 받습니다.`].filter(Boolean).join(" · ");

  const shown = filteredJobs(jobs);
  // 대기 중인 작업의 순서 (먼저 넣은 것부터 시작한다)
  const waitPos = new Map(
    jobs
      .filter((j) => j.state === "queued")
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((j, i) => [j.jobId, i + 1] as const),
  );
  pruneJobThumbs(jobs);
  $("jobs").replaceChildren(...shown.map((j) => jobItem(j, waitPos.get(j.jobId))));
  const activeN = jobs.filter((j) => ACTIVE_STATES.has(j.state)).length;
  $("job-count").textContent = activeN ? `${activeN}↓` : jobs.length ? String(jobs.length) : "";
  const je = $("jobs-empty");
  je.hidden = shown.length > 0;
  je.textContent = jobs.length ? "조건에 맞는 기록이 없습니다." : "다운로드 기록이 없습니다.";
  $("jobs-summary").textContent = jobs.length ? `${shown.length}개${shown.length !== jobs.length ? ` / 전체 ${jobs.length}개` : ""}${activeN ? ` · 진행 중 ${activeN}` : ""}` : "";

  renderTabAudio();

  $("version").textContent = `VidKeep ${state.version} · ${state.browser === "firefox" ? "Firefox" : "Chrome"}${state.incognito ? " · 시크릿 창: 목록 따로, 기록 안 남김" : ""}`;
  renderAi();
  fillSettings(state.settings);

  // 처음 열 때: 이전에 보던 탭, 아니면 찾은 영상이 없고 받는 중이면 다운로드 탭부터
  if (!tabPicked) {
    tabPicked = true;
    let saved: string | null = null;
    try {
      saved = sessionStorage.getItem("vk.tab");
    } catch {}
    if (saved === "media" || saved === "queue" || saved === "jobs") setTab(saved);
    else if (!media.length && activeN) setTab("jobs");
    else if (!media.length && queue.length) setTab("queue");
    else setTab("media");
  }
  updateQbar();
}

// ---------- 탭 소리 녹음 (Chrome 개인용) ----------
function renderTabAudio() {
  const s = ui.state;
  const box = $("tabaudio");
  box.hidden = !s?.tabAudio || s.incognito;
  if (box.hidden || !s) return;
  const rec = s.audioRec;
  box.classList.toggle("on", !!rec);
  const btn = $<HTMLButtonElement>("btn-tabaudio");
  if (!btn.dataset.busy) btn.textContent = rec ? "녹음 끝내기" : "녹음";
  $("ta-status").textContent = rec
    ? `녹음 중 ${formatDuration((Date.now() - rec.startedAt) / 1000)}${rec.sampleRate ? ` · ${(rec.sampleRate / 1000).toFixed(rec.sampleRate % 1000 ? 1 : 0)} kHz ${rec.channels}채널 float` : ""}`
    : "받을 수 없는 음원을 재생되는 소리 그대로 녹음합니다 (32비트 float WAV).";
}

/** 스트림 ID는 확장을 연 탭(팝업)에서만 받을 수 있다. 옆 패널에서는 Chrome이 거절할 수 있다 */
function tabStreamId(tabId: number): Promise<string> {
  return new Promise((res, rej) =>
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
      const err = chrome.runtime.lastError;
      if (err || !id) rej(new Error(`탭 소리를 받을 수 없습니다: ${err?.message ?? "권한 없음"}. 녹음할 탭에서 툴바 아이콘을 눌러 팝업으로 다시 시도하세요.`));
      else res(id);
    }),
  );
}

async function toggleTabAudio() {
  const btn = $<HTMLButtonElement>("btn-tabaudio");
  if (btn.dataset.busy) return;
  btn.dataset.busy = "1";
  btn.disabled = true;
  try {
    if (ui.state?.audioRec) {
      btn.textContent = "저장 중…";
      const r = await call<{ seconds: number; sampleRate: number; gaps: number; peak: number }>({ type: "ui.audioStop", tabId: ui.tabId });
      const notes = [`${formatDuration(r.seconds)} · ${(r.sampleRate / 1000).toFixed(r.sampleRate % 1000 ? 1 : 0)} kHz`];
      if (r.gaps) notes.push(`소리가 끊겼을 수 있는 곳 ${r.gaps}군데`);
      if (r.peak > 1) notes.push("1을 넘는 소리도 잘리지 않고 담김");
      toast(`녹음을 저장합니다 (${notes.join(", ")}).`);
    } else {
      btn.textContent = "시작 중…";
      const streamId = await tabStreamId(ui.tabId);
      await call({ type: "ui.audioStart", tabId: ui.tabId, streamId });
      toast("녹음을 시작했습니다. 음원을 처음부터 재생하세요. 녹음하는 동안 탭 볼륨은 100%로 두세요.");
    }
  } catch (e: any) {
    toast(e.message);
  } finally {
    delete btn.dataset.busy;
    btn.disabled = false;
    renderTabAudio();
  }
}

// ---------- 연결 ----------
let port: chrome.runtime.Port | undefined;
function connect() {
  port = api.runtime.connect({ name: "ui" });
  port.onMessage.addListener((msg: any) => {
    if (msg?.type === "state") {
      ui.state = msg.state;
      render();
    }
  });
  port.onDisconnect.addListener(() => setTimeout(connect, RECONNECT_DELAY_MS));
  port.postMessage({ type: "subscribe", tabId: ui.tabId });
}

async function findCurrentTab() {
  // ?tab=번호 : 테스트·디버그에서 특정 탭 기준으로 열기
  const forced = Number(new URLSearchParams(location.search).get("tab"));
  if (forced > 0) {
    ui.tabId = forced;
    return;
  }
  const [t] = await api.tabs.query({ active: true, currentWindow: true });
  ui.tabId = t?.id ?? -1;
  ui.windowId = t?.windowId;
}

async function init() {
  await findCurrentTab();
  // ?view=queue 등 : 테스트·캡처에서 특정 화면으로 열기
  const view = new URLSearchParams(location.search).get("view");
  if (view === "media" || view === "queue" || view === "jobs") {
    tabPicked = true;
    setTab(view);
  }
  connect();
  $("btn-settings").onclick = () => {
    const s = $("settings");
    s.hidden = !s.hidden;
    $("btn-settings").setAttribute("aria-expanded", String(!s.hidden));
  };
  // 탭: 클릭과 좌우 화살표
  const tabs = [...document.querySelectorAll<HTMLButtonElement>("[data-tab]")];
  for (const b of tabs) {
    b.onclick = () => setTab(b.dataset.tab as Tab, true);
    b.onkeydown = (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      const i = tabs.indexOf(b) + (e.key === "ArrowRight" ? 1 : -1);
      const next = tabs[(i + tabs.length) % tabs.length];
      next.focus();
      setTab(next.dataset.tab as Tab, true);
    };
  }
  if (__PERSONAL__ && __BROWSER__ !== "firefox") $("btn-tabaudio").onclick = toggleTabAudio;
  $("btn-clear").onclick = () => call({ type: "ui.clearFinished", incognito: !!ui.state?.incognito }).catch((e) => toast(e.message));
  $("btn-ai-copy").onclick = () =>
    navigator.clipboard.writeText(aiCommand()).then(
      () => toast(aiCopiedMessage()),
      () => toast("복사하지 못했습니다. 내용을 직접 선택해 복사하세요."),
    );
  $("btn-rescan").onclick = () => call({ type: "ui.rescan", tabId: ui.tabId }).then(() => toast("페이지를 새로고침했습니다. 영상을 다시 재생해 보세요."), (e) => toast(e.message));
  $("btn-queue-all").onclick = () =>
    call<{ added: number }>({ type: "ui.queueAddAll", tabId: ui.tabId }).then((r) => toast(r.added ? `${r.added}개를 대기열에 담았습니다.` : "더 담을 영상이 없습니다."), (e) => toast(e.message));
  // Firefox 팝업은 confirm()을 쓸 수 없으므로 한 번 더 눌러 확인한다
  let clearArmed: any;
  $("btn-queue-clear").onclick = () => {
    const b = $("btn-queue-clear");
    if (!clearArmed) {
      b.textContent = "한 번 더 누르면 비웁니다";
      b.classList.add("danger");
      clearArmed = setTimeout(() => {
        clearArmed = undefined;
        b.textContent = "모두 비우기";
        b.classList.remove("danger");
      }, CONFIRM_WINDOW_MS);
      return;
    }
    clearTimeout(clearArmed);
    clearArmed = undefined;
    b.textContent = "모두 비우기";
    b.classList.remove("danger");
    call({ type: "ui.queueClear", incognito: !!ui.state?.incognito }).then(() => toast("대기열을 비웠습니다."), (e) => toast(e.message));
  };
  const toJobs = () => setTab("jobs", true);
  $("btn-queue-start").onclick = (e) => startQueue(e.currentTarget as HTMLButtonElement, toJobs);
  $("btn-queue-start2").onclick = (e) => startQueue(e.currentTarget as HTMLButtonElement, toJobs);
  $("btn-qbar-view").onclick = () => setTab("queue", true);
  for (const id of ["job-search", "job-filter", "job-sort"]) $(id).addEventListener("input", () => render());

  const panelBtn = $("btn-panel");
  if (isPanel) panelBtn.hidden = true;
  panelBtn.onclick = async () => {
    try {
      if (__BROWSER__ === "firefox") await (api as any).sidebarAction.open();
      else await chrome.sidePanel.open({ windowId: ui.windowId! });
      window.close();
    } catch (e: any) {
      toast(`옆 패널을 열 수 없습니다: ${e.message}`);
    }
  };
  if (isPanel) {
    // 옆 패널은 열린 채로 탭이 바뀌므로 따라간다
    const follow = async () => {
      await findCurrentTab();
      port?.postMessage({ type: "subscribe", tabId: ui.tabId });
    };
    api.tabs.onActivated.addListener(follow);
    api.windows?.onFocusChanged?.addListener(follow);
  }
}
init();

// 녹화 중인 항목의 녹화 시간을 1초마다 고친다 (진행 소식이 뜸해도 시간이 멈춰 보이지 않게)
setInterval(() => {
  tickRecordingTimes();
  if (ui.state?.audioRec) renderTabAudio();
}, 1000);
