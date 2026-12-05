// 팝업과 옆 패널(사이드 패널 / Firefox 사이드바)이 함께 쓰는 화면
// 탭 3개: 찾은 영상 · 다운로드 · 대기열
import type { UiRequest, UiState } from "../shared/messages";
import type { DetectedMedia, JobInfo, QueueItem, Settings } from "../shared/types";
import { api, formatBytes, formatDuration } from "../shared/util";

const isPanel = location.pathname.endsWith("panel.html");
document.body.classList.toggle("panel", isPanel);
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let state: UiState | undefined;
let tabId = -1;
let windowId: number | undefined;
/** 사용자가 고른 화질을 다시 그릴 때 유지 */
const chosen = new Map<string, string>();

type Tab = "media" | "queue" | "jobs";
let currentTab: Tab = "media";
let tabPicked = false;

async function call<T = unknown>(req: UiRequest): Promise<T> {
  const r: any = await api.runtime.sendMessage(req);
  if (!r?.ok) throw new Error(r?.error ?? "응답이 없습니다");
  return r.result as T;
}

let toastTimer: any;
function toast(msg: string) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3500);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, ...children: (Node | string | undefined | false)[]) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) (e as any)[k] = v;
    else if (k === "text") e.textContent = v;
    else e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c) e.append(c);
  return e;
}

const KIND_LABEL: Record<string, string> = { hls: "HLS", dash: "DASH", http: "파일", youtube: "YouTube" };

function thumb(m: { thumbnail?: string; kind: string; ext?: string }, cls = "thumb") {
  const box = el("div", { class: cls });
  const label = (m.ext || KIND_LABEL[m.kind] || "").toUpperCase();
  if (m.thumbnail) {
    const img = el("img", { src: m.thumbnail, alt: "", referrerpolicy: "no-referrer", loading: "lazy" });
    img.onerror = () => {
      img.remove();
      box.textContent = label;
    };
    box.append(img);
  } else box.textContent = label;
  return box;
}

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
  $("eme-warning").hidden = !state?.pageUsesEme || t !== "media";
  updateQbar();
}

// ---------- 찾은 영상 ----------
function queuedOf(m: DetectedMedia): { item: QueueItem; pos: number } | undefined {
  const q = state?.queue ?? [];
  const i = q.findIndex((x) => x.tabId === tabId && x.mediaId === m.id);
  return i >= 0 ? { item: q[i], pos: i + 1 } : undefined;
}

function mediaCard(m: DetectedMedia) {
  const blocked = m.drm || !!m.blockedReason;
  const queued = queuedOf(m);
  const meta = el(
    "div",
    { class: "meta" },
    el("span", { class: "badge", text: KIND_LABEL[m.kind] + (m.ext && m.kind === "http" ? ` · ${m.ext.toUpperCase()}` : "") }),
    m.live ? el("span", { class: "badge live", text: "LIVE" }) : undefined,
    m.drm ? el("span", { class: "badge drm", text: "DRM" }) : undefined,
    m.duration != null && m.duration >= 0 ? el("span", { text: formatDuration(m.duration) }) : undefined,
    m.size ? el("span", { text: formatBytes(m.size) }) : undefined,
    m.variants.length > 1 ? el("span", { text: `화질 ${m.variants.filter((v) => !v.audioOnly).length || m.variants.length}개` }) : undefined,
    queued ? el("span", { class: "badge queued", text: `대기열 ${queued.pos}번` }) : undefined,
  );

  const actions = el("div", { class: "actions" });
  if (!blocked) {
    let select: HTMLSelectElement | undefined;
    if (m.variants.length > 1) {
      select = el("select", { class: "variant", "aria-label": "화질 선택" });
      for (const v of m.variants) select.append(el("option", { value: v.id, text: v.label }));
      const keep = chosen.get(m.id) ?? queued?.item.variantId;
      if (keep && m.variants.some((v) => v.id === keep)) select.value = keep;
      select.onchange = () => {
        chosen.set(m.id, select!.value);
        // 이미 담긴 영상이면 대기열의 화질도 같이 바꾼다
        if (queued) call({ type: "ui.queueSetVariant", qid: queued.item.qid, variantId: select!.value }).catch((e) => toast(e.message));
      };
      actions.append(select);
    }
    const variantId = () => select?.value ?? m.variants[0]?.id;
    const dl = el("button", { class: "btn primary", text: m.live ? "녹화" : "다운로드" });
    dl.onclick = async () => {
      dl.disabled = true;
      try {
        const r = await call<{ canceled?: boolean }>({ type: "ui.download", tabId, mediaId: m.id, variantId: variantId() });
        toast(r?.canceled ? "저장 위치 선택을 취소했습니다." : "다운로드 목록에 추가했습니다.");
      } catch (e: any) {
        toast(e.message);
      } finally {
        setTimeout(() => (dl.disabled = false), 800);
      }
    };
    actions.append(dl);
    const hasAudioPath = m.kind !== "http" && m.variants.some((v) => v.audio || v.video);
    if (hasAudioPath && !m.variants.every((v) => v.audioOnly)) {
      const ao = el("button", { class: "btn", text: "음성만", title: "음성 트랙만 M4A로 저장" });
      ao.onclick = async () => {
        try {
          const r = await call<{ canceled?: boolean }>({ type: "ui.download", tabId, mediaId: m.id, variantId: variantId(), audioOnly: true });
          toast(r?.canceled ? "저장 위치 선택을 취소했습니다." : "음성만 받기를 목록에 추가했습니다.");
        } catch (e: any) {
          toast(e.message);
        }
      };
      actions.append(ao);
    }
    if (!m.live) {
      const q = el("button", {
        class: "btn queue" + (queued ? " on" : ""),
        text: queued ? "대기열 ✓" : "＋ 대기열",
        title: queued ? "대기열에서 빼기" : "대기열에 담아 두었다가 한 번에 받기",
        "aria-pressed": String(!!queued),
      });
      q.onclick = async () => {
        try {
          const r = await call<{ added: boolean; position?: number }>({ type: "ui.queueAdd", tabId, mediaId: m.id, variantId: variantId() });
          toast(r.added ? `대기열 ${r.position}번에 담았습니다.` : "대기열에서 뺐습니다.");
        } catch (e: any) {
          toast(e.message);
        }
      };
      actions.append(q);
    }
  }
  // 숨기기는 다운로드 항목의 ✕와 같은 자리(제목 줄 오른쪽)에 둔다
  const dismiss = el("button", {
    class: "icon-btn item-x",
    text: "✕",
    title: "목록에서 숨기기",
    "aria-label": "목록에서 숨기기",
    onclick: () => call({ type: "ui.dismissMedia", tabId, mediaId: m.id }).catch(() => {}),
  });
  const name = m.title || urlName(m.url);

  return el(
    "li",
    { class: "card" + (blocked ? " blocked" : "") + (queued ? " queued" : "") + (m.live ? " live" : "") },
    thumb(m),
    el("div", { class: "line" }, el("div", { class: "title", title: `${name}
${m.url}`, text: name }), dismiss),
    meta,
    blocked ? el("div", { class: "reason", text: m.drmReason ?? m.blockedReason ?? "받을 수 없습니다" }) : undefined,
    blocked ? undefined : actions,
  );
}

function urlName(u: string) {
  try {
    const x = new URL(u);
    return decodeURIComponent(x.pathname.split("/").pop() || x.hostname);
  } catch {
    return u;
  }
}

function hostOf(u?: string) {
  try {
    return u ? new URL(u).hostname.replace(/^www\./, "") : "";
  } catch {
    return "";
  }
}

// ---------- 대기열 ----------
function queueRow(q: QueueItem, i: number, n: number) {
  const where = q.tabId === tabId ? "이 탭" : hostOf(q.pageUrl) || "다른 탭";
  const info: string[] = [where];
  if (q.duration != null && q.duration > 0) info.push(formatDuration(q.duration));
  if (q.size) info.push(formatBytes(q.size));

  let control: HTMLElement;
  if (q.variants.length > 1) {
    const s = el("select", { class: "variant small", "aria-label": `${q.title} 화질` });
    for (const v of q.variants) s.append(el("option", { value: v.id, text: v.label }));
    s.value = q.variantId;
    s.onchange = () => call({ type: "ui.queueSetVariant", qid: q.qid, variantId: s.value }).catch((e) => toast(e.message));
    control = s;
  } else control = el("span", { class: "chip", text: q.variantLabel && q.variantLabel !== "기본" ? q.variantLabel : "원본" });

  const btn = (text: string, label: string, fn: () => Promise<unknown>, disabled = false, cls = "icon-btn") => {
    const b = el("button", { class: cls, text, title: label, "aria-label": label });
    b.disabled = disabled;
    b.onclick = () => fn().catch((e) => toast(e.message));
    return b;
  };
  // 찾은 영상·다운로드 항목과 같은 틀: 썸네일 | 제목 줄(순서 번호, 제목, ✕) / 정보 / 화질 + 순서 바꾸기
  return el(
    "li",
    { class: "qitem" + (q.restored ? " restored" : "") },
    thumb(q),
    el(
      "div",
      { class: "line" },
      el("span", { class: "qpos", text: String(i + 1), title: `${i + 1}번째로 받습니다` }),
      el("div", { class: "title", title: q.title, text: q.title }),
      btn("✕", "대기열에서 빼기", () => call({ type: "ui.queueRemove", qid: q.qid }), false, "icon-btn item-x"),
    ),
    el("div", { class: "meta" }, ...info.map((t) => el("span", { text: t }))),
    el(
      "div",
      { class: "actions" },
      control,
      el(
        "span",
        { class: "qmove" },
        btn("↑", "위로", () => call({ type: "ui.queueMove", qid: q.qid, delta: -1 }), i === 0),
        btn("↓", "아래로", () => call({ type: "ui.queueMove", qid: q.qid, delta: 1 }), i === n - 1),
      ),
    ),
    q.restored ? el("div", { class: "warn small", text: "브라우저를 다시 켜서 로그인 정보가 빠졌을 수 있습니다. 실패하면 페이지를 다시 열고 담아 주세요." }) : undefined,
  );
}

async function startQueue(btn: HTMLButtonElement) {
  btn.disabled = true;
  try {
    const r = await call<{ started: number; failed: string[]; canceled?: boolean }>({ type: "ui.queueStart" });
    if (r.canceled) toast("폴더 선택을 취소했습니다.");
    else {
      toast(r.failed.length ? `${r.started}개 시작, ${r.failed.length}개 실패: ${r.failed[0]}` : `${r.started}개를 받기 시작했습니다.`);
      setTab("jobs", true);
    }
  } catch (e: any) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
}

function queueSummary(q: QueueItem[]) {
  const size = q.reduce((n, x) => n + (x.size ?? 0), 0);
  const others = q.filter((x) => x.tabId !== tabId).length;
  const parts: string[] = [];
  if (others) parts.push(`다른 탭 ${others}개 포함`);
  if (size) parts.push(`약 ${formatBytes(size)} 이상`);
  return parts.join(" · ");
}

function updateQbar() {
  const n = state?.queue.length ?? 0;
  // 대기열 탭에서는 아래쪽에 같은 버튼이 있으므로 막대를 숨긴다
  $("qbar").hidden = !n || currentTab === "queue";
  $("qbar-n").textContent = String(n);
  $("qbar-hint").textContent = state ? queueSummary(state.queue) : "";
}

// ---------- 다운로드 ----------
const STATE_LABEL: Record<JobInfo["state"], string> = {
  queued: "대기 중",
  preparing: "준비 중",
  downloading: "받는 중",
  muxing: "합치는 중",
  saving: "저장 중",
  done: "완료",
  error: "실패",
  canceled: "취소됨",
};
const ACTIVE_STATES = new Set(["queued", "preparing", "downloading", "muxing", "saving"]);

/** 자주 나오는 오류를 할 일이 담긴 문장으로 바꾼다 (원문은 툴팁) */
function friendlyError(msg: string): string {
  if (/\b403\b/.test(msg)) return "서버가 요청을 거부했습니다 (403). 페이지를 새로고침하고 영상을 다시 재생한 뒤 다시 시도하세요.";
  if (/\b404\b/.test(msg)) return "파일을 찾을 수 없습니다 (404). 주소가 만료됐을 수 있습니다. 페이지에서 영상을 다시 재생한 뒤 시도하세요.";
  if (/\b(401|407)\b/.test(msg)) return "로그인이 필요합니다. 사이트에 로그인한 상태에서 페이지를 열고 다시 시도하세요.";
  if (/\bHTTP 5\d\d\b|\b50[0-4]\b/.test(msg)) return "사이트 서버에 문제가 있습니다. 잠시 뒤 다시 시도하세요.";
  if (/Failed to fetch|NetworkError|ERR_INTERNET|ERR_NETWORK/i.test(msg)) return "네트워크 연결이 끊겼습니다. 인터넷 연결을 확인하고 다시 시도하세요.";
  if (/QuotaExceeded/i.test(msg)) return "디스크(브라우저 저장소) 공간이 부족합니다. 여유 공간을 늘린 뒤 다시 시도하세요.";
  return msg;
}

function formatEta(sec: number) {
  if (!isFinite(sec) || sec <= 0) return "";
  if (sec < 60) return `약 ${Math.ceil(sec)}초 남음`;
  if (sec < 3600) return `약 ${Math.round(sec / 60)}분 남음`;
  const h = Math.floor(sec / 3600);
  return `약 ${h}시간 ${Math.round((sec % 3600) / 60)}분 남음`;
}

/** 다운로드 항목 썸네일은 다시 그릴 때마다 새로 받지 않도록 작업별로 재사용한다 */
const jobThumbs = new Map<string, { src?: string; node: HTMLElement }>();
function jobThumb(j: JobInfo) {
  const c = jobThumbs.get(j.jobId);
  if (c && c.src === j.thumbnail) return c.node;
  const node = thumb({ thumbnail: j.thumbnail, kind: j.kind });
  jobThumbs.set(j.jobId, { src: j.thumbnail, node });
  return node;
}

/** 전체 경로에서 폴더 부분만 (파일 이름은 제목과 겹치므로) */
function folderOf(p: string) {
  const i = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  return i > 0 ? p.slice(0, i) : p;
}

const FOLDER_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>';

function jobItem(j: JobInfo, queuePos?: number) {
  const active = ACTIVE_STATES.has(j.state);
  const pct = j.percent != null ? Math.max(0, Math.min(100, j.percent)) : undefined;
  const downloading = j.state === "downloading";
  // 대기 중인 항목은 아직 아무것도 하지 않으므로 막대를 띄우지 않는다
  const showBar = active && j.state !== "queued";
  const indeterminate = showBar && (pct == null || !downloading);
  const details: string[] = [];
  if (j.variantLabel && j.variantLabel !== "기본") details.push(j.variantLabel);
  if (j.state === "queued") details.push(queuePos ? `${queuePos}번째 순서` : "순서를 기다리는 중");
  if (downloading && j.bytes) {
    const total = pct && pct > 0.5 && !j.live ? j.bytes / (pct / 100) : undefined;
    details.push(total ? `${formatBytes(j.bytes)} / ${formatBytes(total)}` : formatBytes(j.bytes));
  } else if (!active && j.bytes) details.push(formatBytes(j.bytes));
  if (downloading && j.speed) details.push(`${formatBytes(j.speed)}/s`);
  if (downloading && j.segmentsTotal) details.push(`조각 ${j.segmentsDone ?? 0}/${j.segmentsTotal}`);
  if (downloading && pct && pct > 0.5 && pct < 100 && j.speed && j.bytes && !j.live) {
    const eta = formatEta((j.bytes / (pct / 100) - j.bytes) / j.speed);
    if (eta) details.push(eta);
  }
  if (!active && j.finishedAt) details.push(new Date(j.finishedAt).toLocaleString("ko-KR", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }));

  const run = (fn: () => Promise<unknown>) => () => fn().catch((e) => toast(e.message));
  const btns = el("div", { class: "actions" });
  const add = (text: string, fn: () => Promise<unknown>, cls = "btn") => btns.append(el("button", { class: cls, text, onclick: run(fn) }));
  if (active && j.live && downloading) add("녹화 끝내기", () => call({ type: "ui.stopLive", jobId: j.jobId }), "btn primary");
  if (j.state === "done" && j.localPath) {
    add("열기", () => call({ type: "ui.openLocal", jobId: j.jobId }));
    add("폴더 열기", () => call({ type: "ui.showLocal", jobId: j.jobId }));
  } else if (j.state === "done" && j.downloadId != null) {
    add("열기", () => call({ type: "ui.openFile", downloadId: j.downloadId! }));
    add("폴더 열기", () => call({ type: "ui.showFile", downloadId: j.downloadId! }));
  }
  if (j.state === "error" || j.state === "canceled") add("다시 시도", () => call({ type: "ui.retry", jobId: j.jobId }), "btn primary");

  // 취소(진행 중) / 목록에서 지우기(끝남)는 제목 줄의 ✕ 하나로
  const xLabel = active ? "취소" : "목록에서 지우기";
  const x = el("button", {
    class: "icon-btn item-x",
    title: xLabel,
    "aria-label": xLabel,
    text: "✕",
    onclick: run(() => call(active ? { type: "ui.cancel", jobId: j.jobId } : { type: "ui.removeJob", jobId: j.jobId })),
  });

  const path = j.localPath ?? j.targetPath;
  let folder: HTMLElement | undefined;
  if (path) {
    folder = el("div", { class: "meta folder", title: path });
    folder.innerHTML = FOLDER_ICON;
    folder.append(el("span", { text: folderOf(path) }));
  }

  return el(
    "li",
    { class: `job st-${j.state}` },
    jobThumb(j),
    el(
      "div",
      { class: "line" },
      el("div", { class: "title", title: j.filename, text: j.filename }),
      j.byAi ? el("span", { class: "badge ai", text: "AI", title: "AI 도구가 시작한 다운로드" }) : undefined,
      el("span", { class: `state ${j.state}`, text: STATE_LABEL[j.state] }),
      x,
    ),
    showBar
      ? el(
          "div",
          { class: "prog" },
          el("div", { class: "bar" + (indeterminate ? " indeterminate" : ""), role: "progressbar", "aria-valuenow": pct?.toFixed(0) }, el("i", { style: `width:${pct ?? 0}%` })),
          downloading && pct != null ? el("span", { class: "pct", text: `${pct.toFixed(0)}%` }) : undefined,
        )
      : undefined,
    details.length ? el("div", { class: "meta details" }, ...details.map((t) => el("span", { text: t }))) : undefined,
    folder,
    j.error ? el("div", { class: "err", title: j.error, text: friendlyError(j.error) }) : undefined,
    j.warnings?.length ? el("div", { class: "warn", text: j.warnings.join(" ") }) : undefined,
    btns.childElementCount ? btns : undefined,
  );
}

function filteredJobs(jobs: JobInfo[]) {
  const q = ($("job-search") as HTMLInputElement).value.trim().toLowerCase();
  const f = ($("job-filter") as HTMLSelectElement).value;
  const s = ($("job-sort") as HTMLSelectElement).value;
  const list = jobs.filter((j) => {
    if (q && !`${j.filename} ${j.title}`.toLowerCase().includes(q)) return false;
    if (f === "active") return ACTIVE_STATES.has(j.state);
    if (f === "done") return j.state === "done";
    if (f === "failed") return j.state === "error" || j.state === "canceled";
    return true;
  });
  if (s === "old") list.sort((a, b) => a.createdAt - b.createdAt);
  else if (s === "name") list.sort((a, b) => a.filename.localeCompare(b.filename, "ko"));
  else list.sort((a, b) => b.createdAt - a.createdAt);
  return list;
}

// ---------- 그리기 ----------
let lastMediaKey = "";
let lastQueueKey = "";

function render() {
  if (!state) return;
  const media = state.media;
  const queue = state.queue;
  const jobs = state.jobs;

  // 목록이 실제로 바뀌었을 때만 다시 그린다 (열어 둔 화질 선택 상자가 닫히지 않게)
  const qSig = queue.map((q) => `${q.qid}:${q.variantId}:${q.tabId}:${q.mediaId}`).join("|");
  const mediaKey = JSON.stringify([tabId, media.map((m) => [m.id, m.title, m.variants.length, m.blockedReason, m.drm, m.duration, m.size, m.thumbnail, m.live]), qSig]);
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
  for (const id of jobThumbs.keys()) if (!jobs.some((j) => j.jobId === id)) jobThumbs.delete(id);
  $("jobs").replaceChildren(...shown.map((j) => jobItem(j, waitPos.get(j.jobId))));
  const activeN = jobs.filter((j) => ACTIVE_STATES.has(j.state)).length;
  $("job-count").textContent = activeN ? `${activeN}↓` : jobs.length ? String(jobs.length) : "";
  const je = $("jobs-empty");
  je.hidden = shown.length > 0;
  je.textContent = jobs.length ? "조건에 맞는 기록이 없습니다." : "다운로드 기록이 없습니다.";
  $("jobs-summary").textContent = jobs.length ? `${shown.length}개${shown.length !== jobs.length ? ` / 전체 ${jobs.length}개` : ""}${activeN ? ` · 진행 중 ${activeN}` : ""}` : "";

  $("version").textContent = `VidKeep ${state.version} · ${state.browser === "firefox" ? "Firefox" : "Chrome"}`;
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

// ---------- AI 연결 (개인용 빌드) ----------
function aiCommand() {
  const script = state?.ai?.script;
  return script ? `claude mcp add --scope user vidkeep -- node "${script}"` : "";
}
function renderAi() {
  const ai = state?.ai;
  $("ai-group").hidden = !ai;
  if (!ai) return;
  const st = $("ai-status");
  let text: string;
  let cls = "";
  if (!ai.on) text = "꺼져 있습니다. 켜면 이 PC의 AI 도구(Claude 등)가 찾은 영상 보기, 다운로드, 대기열, 설정 일부를 다룰 수 있습니다.";
  else if (ai.listening) {
    text = "연결 준비됨. AI 도구에 아래 명령으로 한 번만 등록하면 됩니다.";
    cls = "ok";
  } else {
    text = ai.error || "컴패니언에 연결하는 중입니다…";
    cls = ai.error ? "err" : "";
  }
  st.textContent = text;
  st.className = `ai-status ${cls}`;
  const cmd = aiCommand();
  $("ai-cmd-box").hidden = !ai.on || !cmd;
  $("ai-cmd").textContent = cmd;
}

let settingsFilled = false;
function fillSettings(s: Settings) {
  if (settingsFilled) return;
  settingsFilled = true;
  for (const input of document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-key]")) {
    const key = input.dataset.key as keyof Settings;
    const v = s[key];
    if (input instanceof HTMLInputElement && input.type === "checkbox") input.checked = !!v;
    else input.value = String(v ?? "");
    input.addEventListener("change", async () => {
      let val: any;
      if (input instanceof HTMLInputElement && input.type === "checkbox") val = input.checked;
      else if (input instanceof HTMLInputElement && input.type === "number") val = Number(input.value);
      else val = input.value.trim();
      try {
        const ns = await call<Settings>({ type: "ui.setSettings", patch: { [key]: val } });
        if (!(input instanceof HTMLInputElement && input.type === "checkbox")) input.value = String(ns[key]);
        toast("설정을 저장했습니다.");
      } catch (e: any) {
        toast(e.message);
      }
    });
  }
}

// ---------- 연결 ----------
let port: chrome.runtime.Port | undefined;
function connect() {
  port = api.runtime.connect({ name: "ui" });
  port.onMessage.addListener((msg: any) => {
    if (msg?.type === "state") {
      state = msg.state;
      render();
    }
  });
  port.onDisconnect.addListener(() => setTimeout(connect, 500));
  port.postMessage({ type: "subscribe", tabId });
}

async function findCurrentTab() {
  // ?tab=번호 : 테스트·디버그에서 특정 탭 기준으로 열기
  const forced = Number(new URLSearchParams(location.search).get("tab"));
  if (forced > 0) {
    tabId = forced;
    return;
  }
  const [t] = await api.tabs.query({ active: true, currentWindow: true });
  tabId = t?.id ?? -1;
  windowId = t?.windowId;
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
  $("btn-clear").onclick = () => call({ type: "ui.clearFinished" }).catch((e) => toast(e.message));
  $("btn-ai-copy").onclick = () =>
    navigator.clipboard.writeText(aiCommand()).then(
      () => toast("등록 명령을 복사했습니다. 터미널에 붙여 넣어 실행하세요."),
      () => toast("복사하지 못했습니다. 명령을 직접 선택해 복사하세요."),
    );
  $("btn-rescan").onclick = () => call({ type: "ui.rescan", tabId }).then(() => toast("페이지를 새로고침했습니다. 영상을 다시 재생해 보세요."), (e) => toast(e.message));
  $("btn-queue-all").onclick = () =>
    call<{ added: number }>({ type: "ui.queueAddAll", tabId }).then((r) => toast(r.added ? `${r.added}개를 대기열에 담았습니다.` : "더 담을 영상이 없습니다."), (e) => toast(e.message));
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
      }, 3000);
      return;
    }
    clearTimeout(clearArmed);
    clearArmed = undefined;
    b.textContent = "모두 비우기";
    b.classList.remove("danger");
    call({ type: "ui.queueClear" }).then(() => toast("대기열을 비웠습니다."), (e) => toast(e.message));
  };
  $("btn-queue-start").onclick = (e) => startQueue(e.currentTarget as HTMLButtonElement);
  $("btn-queue-start2").onclick = (e) => startQueue(e.currentTarget as HTMLButtonElement);
  $("btn-qbar-view").onclick = () => setTab("queue", true);
  for (const id of ["job-search", "job-filter", "job-sort"]) $(id).addEventListener("input", () => render());

  const panelBtn = $("btn-panel");
  if (isPanel) panelBtn.hidden = true;
  panelBtn.onclick = async () => {
    try {
      if (__BROWSER__ === "firefox") await (api as any).sidebarAction.open();
      else await chrome.sidePanel.open({ windowId: windowId! });
      window.close();
    } catch (e: any) {
      toast(`옆 패널을 열 수 없습니다: ${e.message}`);
    }
  };
  if (isPanel) {
    // 옆 패널은 열린 채로 탭이 바뀌므로 따라간다
    const follow = async () => {
      await findCurrentTab();
      port?.postMessage({ type: "subscribe", tabId });
    };
    api.tabs.onActivated.addListener(follow);
    api.windows?.onFocusChanged?.addListener(follow);
  }
}
init();
