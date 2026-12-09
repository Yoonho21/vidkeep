// 탭 소리 녹음 (Chrome 개인용): 받을 수 없는 음원을 위한 보조 수단.
// 팝업이 받은 tabCapture 스트림 ID를 offscreen 문서의 녹음기에 넘기고, 끝나면 WAV를 브라우저 다운로드로 저장한다.
// 서비스 워커는 녹음 중에도 꺼질 수 있으므로 진행 상태를 storage.session에 둔다 (녹음기 자체는 offscreen 문서에서 계속 돈다).
import type { TabAudioCommand, TabAudioEvent, TabAudioInfo, TabAudioResult } from "../shared/messages";
import { api, joinPath, sanitizeFilename } from "../shared/util";
import { ensureOffscreen } from "./engine-client";
import { state } from "./store";

const KEY = "tabAudio";
const recs = new Map<number, TabAudioInfo>();
/** 다운로드 ID → 녹음 ID (다 받으면 임시 파일을 지운다) */
const saving = new Map<number, string>();
let onChange: (tabId: number) => void = () => {};

// 처음 쓸 때 읽는다 (불러오기만 해서는 아무 일도 하지 않아, 녹음이 없는 빌드에서는 통째로 빠진다)
let loading: Promise<void> | undefined;
function loaded() {
  loading ??= (async () => {
    try {
      const s = (await chrome.storage.session.get(KEY)) as any;
      for (const [t, r] of Object.entries<TabAudioInfo>(s?.[KEY]?.recs ?? {})) recs.set(Number(t), r);
      for (const [d, id] of Object.entries<string>(s?.[KEY]?.saving ?? {})) saving.set(Number(d), id);
    } catch {
      /* storage.session 미지원 */
    }
  })();
  return loading;
}

function persist() {
  chrome.storage.session.set({ [KEY]: { recs: Object.fromEntries(recs), saving: Object.fromEntries(saving) } }).catch(() => {});
}

async function recorder(audio: TabAudioCommand): Promise<any> {
  await ensureOffscreen();
  let last: unknown;
  for (let i = 0; i < 20; i++) {
    try {
      const r = await chrome.runtime.sendMessage({ target: "tabaudio", audio });
      if (r?.ok) return r.result;
      if (r && !r.ok) throw new Error(r.error);
    } catch (e: any) {
      // offscreen 문서가 아직 준비 중이면 응답이 없다. 녹음기가 거절한 것은 바로 알린다
      if (!String(e?.message ?? e).includes("Receiving end does not exist")) throw e;
      last = e;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`녹음기(offscreen 문서)에 연결할 수 없습니다. ${last ?? ""}`.trim());
}

export function tabAudioOf(tabId: number): TabAudioInfo | undefined {
  return recs.get(tabId);
}

export async function startTabAudio(tabId: number, streamId: string) {
  await loaded();
  if (recs.has(tabId)) throw new Error("이 탭은 이미 소리를 녹음하고 있습니다.");
  if (!streamId) throw new Error("탭 소리를 받을 권한이 없습니다. 녹음할 탭에서 팝업을 열어 다시 시도하세요.");
  const recId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  await recorder({ cmd: "start", recId, streamId });
  const info: TabAudioInfo = { recId, startedAt: Date.now() };
  recs.set(tabId, info);
  persist();
  onChange(tabId);
  return info;
}

export async function stopTabAudio(tabId: number) {
  await loaded();
  const info = recs.get(tabId);
  if (!info) throw new Error("이 탭에서 진행 중인 소리 녹음이 없습니다.");
  let result: TabAudioResult;
  try {
    result = await recorder({ cmd: "stop", recId: info.recId });
  } finally {
    recs.delete(tabId);
    persist();
    onChange(tabId);
  }
  return save(tabId, result);
}

async function save(tabId: number, r: TabAudioResult) {
  if (r.error || !r.blobUrl) {
    await recorder({ cmd: "release", recId: r.recId }).catch(() => {});
    throw new Error(r.error ?? "녹음된 소리가 없습니다.");
  }
  const tab = await api.tabs.get(tabId).catch(() => undefined);
  const title = state.meta.get(tabId)?.title || tab?.title || "탭 소리";
  const khz = `${(r.sampleRate / 1000).toFixed(r.sampleRate % 1000 ? 1 : 0)}kHz`;
  const filename = joinPath(state.settings.subfolder, `${sanitizeFilename(title, 100)} (탭 소리 ${khz} float).wav`);
  const id = await api.downloads.download({ url: r.blobUrl, filename, conflictAction: "uniquify", saveAs: state.settings.saveAs });
  saving.set(id, r.recId);
  persist();
  return { downloadId: id, sampleRate: r.sampleRate, channels: r.channels, seconds: r.frames / r.sampleRate, gaps: r.gaps, peak: r.peak, reason: r.reason };
}

/** 녹음기가 스스로 끝낸 경우(탭 닫힘 등): 그때까지 녹음한 것을 저장한다 */
async function onRecorderEvent(e: TabAudioEvent) {
  await loaded();
  const entry = [...recs.entries()].find(([, r]) => r.recId === (e.ev === "format" ? e.recId : e.result.recId));
  if (e.ev === "format") {
    if (entry) {
      entry[1].sampleRate = e.sampleRate;
      entry[1].channels = e.channels;
      persist();
      onChange(entry[0]);
    }
    return;
  }
  const tabId = entry?.[0] ?? -1;
  if (entry) {
    recs.delete(tabId);
    persist();
    onChange(tabId);
  }
  try {
    await save(tabId, e.result);
    notify("탭 소리 녹음을 저장했습니다", e.result.reason ?? "");
  } catch (err: any) {
    notify("탭 소리 녹음을 저장하지 못했습니다", String(err?.message ?? err));
  }
}

function notify(title: string, message: string) {
  try {
    api.notifications?.create({ type: "basic", iconUrl: api.runtime.getURL("icons/128.png"), title, message: message || title });
  } catch {
    /* 알림 권한 없음 */
  }
}

export function installTabAudio(changed: (tabId: number) => void) {
  onChange = changed;
  // 서비스 워커가 다시 깨어났을 때 UI가 녹음 중 표시를 바로 보도록 미리 읽는다
  loaded().then(() => recs.forEach((_, t) => changed(t)));
  chrome.runtime.onMessage.addListener((msg: any, sender) => {
    // offscreen 문서(확장 자체 문서)에서 온 것만 받는다
    if (sender.tab || !sender.url?.startsWith(chrome.runtime.getURL(""))) return;
    if (msg?.target === "bg" && msg.tabAudio) onRecorderEvent(msg.tabAudio as TabAudioEvent);
  });
  chrome.downloads.onChanged.addListener(async (d) => {
    await loaded();
    const recId = saving.get(d.id);
    const st = d.state?.current;
    if (!recId || (st !== "complete" && st !== "interrupted")) return;
    saving.delete(d.id);
    persist();
    // 다 받았거나 실패했으면 임시 파일을 지운다
    recorder({ cmd: "release", recId }).catch(() => {});
  });
  // 확장을 다시 켰는데(업데이트 등) 녹음기가 사라졌으면 기록만 남은 것이므로 지운다
  loaded().then(async () => {
    if (!recs.size) return;
    const alive = new Set<string>(await recorder({ cmd: "list" }).catch(() => []));
    for (const [t, r] of recs) if (!alive.has(r.recId)) recs.delete(t);
    persist();
  });
}
