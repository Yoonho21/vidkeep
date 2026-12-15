// "다운로드" 탭의 항목, 검색·필터·정렬
import type { JobInfo } from "../shared/types";
import { ACTIVE_STATES } from "../shared/types";
import { formatBytes, formatDuration } from "../shared/util";
import { $, call, el, thumb, toast } from "./dom";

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

/** 폴더 아이콘 (innerHTML 없이 만든다) */
function folderIcon(): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(NS, "path");
  p.setAttribute("d", "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z");
  svg.append(p);
  return svg;
}

const recText = (since: number) => `녹화 ${formatDuration(Math.max(0, (Date.now() - since) / 1000))}`;
function recTime(since: number) {
  const s = el("span", { class: "rec-time", text: recText(since) });
  s.dataset.since = String(since);
  return s;
}
/** 녹화 시간 글자를 지금 시각으로 고친다 (팝업이 1초마다 부름) */
export function tickRecordingTimes() {
  for (const s of document.querySelectorAll<HTMLElement>(".rec-time")) s.textContent = recText(Number(s.dataset.since));
}

export function jobItem(j: JobInfo, queuePos?: number) {
  const active = ACTIVE_STATES.has(j.state);
  const pct = j.percent != null ? Math.max(0, Math.min(100, j.percent)) : undefined;
  const downloading = j.state === "downloading";
  // 대기 중인 항목은 아직 아무것도 하지 않으므로 막대를 띄우지 않는다
  const showBar = active && j.state !== "queued";
  const indeterminate = showBar && (pct == null || !downloading);
  const details: (string | HTMLElement)[] = [];
  // 녹화 중: 녹화 시간 (팝업이 1초마다 고쳐 쓴다, tickRecordingTimes)
  if (downloading && j.live && j.startedAt) details.push(recTime(j.startedAt));
  if (j.variantLabel && j.variantLabel !== "기본") details.push(j.variantLabel);
  if (j.state === "queued") details.push(queuePos ? `${queuePos}번째 순서` : "순서를 기다리는 중");
  if (downloading && j.bytes) {
    const total = pct && pct > 0.5 && !j.live ? j.bytes / (pct / 100) : undefined;
    details.push(total ? `${formatBytes(j.bytes)} / ${formatBytes(total)}` : formatBytes(j.bytes));
  } else if (!active && j.bytes) details.push(formatBytes(j.bytes));
  if (downloading && j.speed) details.push(`${formatBytes(j.speed)}/s`);
  // 생방송은 조각 수가 계속 늘어 뜻이 없으므로 보이지 않는다
  if (downloading && j.segmentsTotal && !j.live) details.push(`조각 ${j.segmentsDone ?? 0}/${j.segmentsTotal}`);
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
  // 브라우저를 다시 켜서 멈춘 작업은 받던 곳부터 이어받는다 (유튜브·단일 파일)
  if (j.state === "error" || j.state === "canceled") add(j.interrupted === "resume" ? "이어받기" : "다시 시도", () => call({ type: "ui.retry", jobId: j.jobId }), "btn primary");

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
    folder.replaceChildren(folderIcon(), el("span", { text: folderOf(path) }));
  }

  return el(
    "li",
    { class: `job st-${j.state}` },
    jobThumb(j),
    el(
      "div",
      { class: "line" },
      el("div", { class: "title", title: j.filename, text: j.filename }),
      j.byAi ? el("span", { class: "badge ai", text: "AI", title: "AI 에이전트가 시작한 다운로드" }) : undefined,
      el("span", { class: `state ${j.state}`, text: j.live && j.state === "downloading" ? "녹화 중" : j.recovering ? "복구 중" : STATE_LABEL[j.state] }),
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
    details.length ? el("div", { class: "meta details" }, ...details.map((t) => (typeof t === "string" ? el("span", { text: t }) : t))) : undefined,
    folder,
    j.error ? el("div", { class: "err", title: j.error, text: friendlyError(j.error) }) : undefined,
    j.warnings?.length ? el("div", { class: "warn", text: j.warnings.join(" ") }) : undefined,
    btns.childElementCount ? btns : undefined,
  );
}

export function filteredJobs(jobs: JobInfo[]) {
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

/** 작업별로 마지막에 그린 항목. 내용이 같으면 다시 만들지 않는다 (진행 소식마다 목록 전체를 새로 만들지 않게) */
const jobNodes = new Map<string, { key: string; node: HTMLElement }>();
const jobIdOf = new WeakMap<Element, string>();

function cachedJobItem(j: JobInfo, queuePos?: number): HTMLElement {
  const key = JSON.stringify([j, queuePos]);
  const c = jobNodes.get(j.jobId);
  if (c && c.key === key) return c.node;
  const node = jobItem(j, queuePos);
  jobNodes.set(j.jobId, { key, node });
  jobIdOf.set(node, j.jobId);
  return node;
}

/**
 * 다운로드 목록을 그린다. 바뀐 항목만 새로 만들어 바꿔 끼운다.
 * 순서와 항목이 그대로면 목록을 다시 붙이지 않으므로, 바뀌지 않은 항목의 단추 초점도 남는다.
 */
export function renderJobList(container: HTMLElement, shown: JobInfo[], waitPos: Map<string, number>) {
  const nodes = shown.map((j) => cachedJobItem(j, waitPos.get(j.jobId)));
  const cur = [...container.children];
  const sameOrder = cur.length === nodes.length && cur.every((n, i) => jobIdOf.get(n) === shown[i].jobId);
  if (!sameOrder) {
    container.replaceChildren(...nodes);
    return;
  }
  cur.forEach((n, i) => {
    if (n !== nodes[i]) n.replaceWith(nodes[i]);
  });
}

/** 목록에서 사라진 작업의 썸네일·항목 캐시를 비운다 */
export function pruneJobThumbs(jobs: JobInfo[]) {
  const ids = new Set(jobs.map((j) => j.jobId));
  for (const id of jobThumbs.keys()) if (!ids.has(id)) jobThumbs.delete(id);
  for (const id of jobNodes.keys()) if (!ids.has(id)) jobNodes.delete(id);
}
