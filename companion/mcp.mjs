#!/usr/bin/env node
// VidKeep MCP 서버: MCP를 지원하는 AI 에이전트(Claude, Codex, Gemini CLI, Cursor, LM Studio 등)가 VidKeep을 쓰게 한다. 설치할 패키지 없이 Node만 있으면 된다.
//
// 두 가지 길:
//  1) 브라우저 연동 도구 (list_tabs, list_media, download_media, queue_*, list_jobs …)
//     → 로컬 통로(named pipe)로 컴패니언(host.mjs)에 붙고, 컴패니언이 브라우저 확장에 넘긴다.
//       브라우저에서 VidKeep 설정의 "AI 에이전트 연결"을 켜야 한다. 로그인 쿠키·Referer가 그대로 쓰인다.
//  2) 브라우저 없이 받기 (url_info, url_download, url_jobs, url_cancel)
//     → 이 프로세스가 yt-dlp를 직접 실행한다. 브라우저가 꺼져 있어도 된다.
//       이 AI 세션이 끝나면 진행 중인 받기도 멈춘다(받던 .part 파일은 남아 다음에 이어받을 수 있다).
//
// 등록 예: claude mcp add vidkeep -- node "C:\...\vidkeep\companion\mcp.mjs"
//          codex mcp add vidkeep -- node "C:\...\vidkeep\companion\mcp.mjs"
//          그 밖의 에이전트: 설정 JSON의 mcpServers에 {"vidkeep": {"command": "node", "args": ["...\mcp.mjs"]}}
// 프로토콜: MCP stdio (한 줄에 JSON-RPC 2.0 메시지 하나)
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  MCP_TOKEN_FILE,
  cleanupPartial,
  DEFAULT_SUBFOLDER,
  downloadArgs,
  downloadsDir,
  checkOutFolder,
  ensureDir,
  killTree,
  mcpPipeName,
  progressTracker,
  runYtdlp,
  safeName,
  safeSub,
  scheduleYtdlpUpdate,
  SETTING_LIMITS,
  tools as exe,
  ytdlpVersion,
} from "./lib.mjs";

const SERVER = { name: "vidkeep", title: "VidKeep", version: "1.0.0" };
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

// ---------- JSON-RPC (stdio) ----------
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
// stdout은 프로토콜 전용이므로 기록은 stderr로
const logErr = (...a) => process.stderr.write(`[vidkeep-mcp] ${a.join(" ")}\n`);

let inbuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  inbuf += d;
  let i;
  while ((i = inbuf.indexOf("\n")) >= 0) {
    const line = inbuf.slice(0, i).trim();
    inbuf = inbuf.slice(i + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      out({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    for (const m of Array.isArray(msg) ? msg : [msg]) onMessage(m);
  }
});
process.stdin.on("end", () => {
  // AI 세션이 끝났다. 진행 중인 받기가 있으면 끝날 때까지 기다렸다가 나간다
  const wait = () => ([...direct.values()].some((j) => j.state === "downloading") ? setTimeout(wait, 2000) : process.exit(0));
  wait();
});

async function onMessage(m) {
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return; // 응답이나 잘못된 메시지는 무시
  const isRequest = m.id !== undefined && m.id !== null;
  try {
    const result = await dispatch(m.method, m.params ?? {});
    if (isRequest) out({ jsonrpc: "2.0", id: m.id, result });
  } catch (e) {
    if (isRequest) out({ jsonrpc: "2.0", id: m.id, error: { code: e.code ?? -32603, message: String(e.message ?? e) } });
  }
}

async function dispatch(method, params) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS.map(({ run, ...t }) => t) };
    case "tools/call":
      return callTool(params.name, params.arguments ?? {});
    default:
      if (method.startsWith("notifications/")) return undefined;
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

async function callTool(name, args) {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw Object.assign(new Error(`알 수 없는 도구: ${name}`), { code: -32602 });
  try {
    const r = await t.run(args);
    return { content: [{ type: "text", text: typeof r === "string" ? r : JSON.stringify(r, null, 2) }] };
  } catch (e) {
    // 도구 실행 오류는 AI가 읽고 고칠 수 있게 결과로 돌려준다
    return { content: [{ type: "text", text: String(e?.message ?? e) }], isError: true };
  }
}

const INSTRUCTIONS = `VidKeep: 브라우저 확장 VidKeep과 yt-dlp로 영상을 받는 도구.
- 사용자가 브라우저에서 보고 있는 영상: list_tabs → list_media(tabId) → download_media. tabId를 빼면 지금 보고 있는 탭.
- 주소만 있는 영상(유튜브 등 yt-dlp 지원 사이트): url_info → url_download. 브라우저가 꺼져 있어도 된다.
- 진행 상황: 브라우저 쪽은 list_jobs/get_job, 주소로 받은 것은 url_jobs.
- DRM으로 보호된 영상은 받을 수 없다. 사용자가 받을 권리가 있는 영상만 받는다.
- 브라우저 연동 도구가 연결 오류를 내면, 브라우저가 켜져 있는지와 VidKeep 설정(톱니바퀴)의 "AI 에이전트 연결"이 켜져 있는지 사용자에게 확인을 부탁한다.`;

// ---------- 브라우저 연동: 컴패니언 통로 ----------
const NOT_CONNECTED =
  "브라우저의 VidKeep에 연결할 수 없습니다. 브라우저가 켜져 있는지, VidKeep 설정(톱니바퀴)의 'AI 에이전트 연결'이 켜져 있는지 확인하세요. (url_info·url_download는 브라우저 없이 쓸 수 있습니다.)";
const bridge = { sock: undefined, ready: undefined, info: undefined, pending: new Map(), seq: 1 };

function connectBridge() {
  if (bridge.ready) return bridge.ready;
  const attempt = new Promise((resolve, reject) => {
    let token;
    try {
      token = fs.readFileSync(MCP_TOKEN_FILE, "utf8").trim();
    } catch {
      return reject(new Error(NOT_CONNECTED));
    }
    const sock = net.connect(mcpPipeName());
    let buf = "";
    let authed = false;
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify({ auth: token }) + "\n"));
    sock.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (!authed) {
          if (!m.ok) {
            reject(new Error(`VidKeep 컴패니언이 연결을 거부했습니다: ${m.error || "알 수 없음"}`));
            sock.destroy();
            return;
          }
          authed = true;
          bridge.sock = sock;
          bridge.info = { browser: m.browser, companion: m.companion };
          resolve(sock);
          continue;
        }
        const w = bridge.pending.get(m.id);
        if (!w) continue;
        bridge.pending.delete(m.id);
        clearTimeout(w.timer);
        m.ok ? w.resolve(m.result) : w.reject(new Error(m.error || "오류"));
      }
    });
    const drop = (err) => {
      if (!authed) reject(new Error(NOT_CONNECTED));
      bridge.sock = undefined;
      bridge.ready = undefined;
      bridge.info = undefined;
      for (const [, w] of bridge.pending) {
        clearTimeout(w.timer);
        w.reject(new Error(`브라우저 연결이 끊어졌습니다. ${err ? String(err.message || err) : ""}`.trim()));
      }
      bridge.pending.clear();
    };
    sock.on("error", drop);
    sock.on("close", () => drop());
  });
  bridge.ready = attempt;
  // 실패한 시도는 기억하지 않는다 (다음 호출 때 다시 연결: 그사이 AI 에이전트 연결이 켜졌을 수 있음)
  attempt.catch(() => {
    if (bridge.ready === attempt) bridge.ready = undefined;
  });
  return attempt;
}

async function ext(op, args = {}) {
  const sock = await connectBridge();
  const id = bridge.seq++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      bridge.pending.delete(id);
      reject(new Error("브라우저 확장이 응답하지 않습니다."));
    }, 70_000);
    bridge.pending.set(id, { resolve, reject, timer });
    sock.write(JSON.stringify({ id, op, args }) + "\n");
  });
}

// ---------- 브라우저 없이 받기: yt-dlp 직접 실행 ----------
const direct = new Map(); // id → 작업
// 브라우저 없이 받는 중이 아닐 때 하루 한 번 yt-dlp를 최신으로 올린다 (컴패니언과 같은 기록 파일을 써서 겹치지 않는다)
scheduleYtdlpUpdate({ isBusy: () => [...direct.values()].some((j) => j.state === "downloading"), log: (...a) => logErr(JSON.stringify(a)), firstDelay: 120000 });
let directSeq = 1;

function checkUrl(url) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    throw new Error("올바른 주소가 아닙니다.");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("http(s) 주소만 받을 수 있습니다.");
  return u.href;
}
// 쿠키를 가져올 브라우저 이름만 받는다 (yt-dlp는 "이름:프로필 경로"도 받지만 경로 지정은 막는다)
const COOKIE_BROWSERS = ["firefox", "chrome", "chromium", "edge", "brave", "opera", "vivaldi", "whale"];
function checkCookies(b) {
  if (b === undefined || b === null || b === "") return undefined;
  const name = String(b).toLowerCase();
  if (!COOKIE_BROWSERS.includes(name)) throw new Error(`cookiesFromBrowser는 ${COOKIE_BROWSERS.join(", ")} 중 하나여야 합니다.`);
  return name;
}

async function urlInfo({ url, cookiesFromBrowser }) {
  const href = checkUrl(url);
  const args = ["-J", "--no-warnings", "--flat-playlist", "--skip-download"];
  const cookies = checkCookies(cookiesFromBrowser);
  if (cookies) args.push("--cookies-from-browser", cookies);
  const j = JSON.parse(await runYtdlp([...args, "--", href]).done);
  if (j._type === "playlist") {
    const entries = j.entries || [];
    return {
      playlist: true,
      title: j.title,
      uploader: j.uploader,
      count: j.playlist_count ?? entries.length,
      entries: entries.slice(0, 50).map((e, i) => ({ index: i + 1, title: e.title, url: e.url || e.webpage_url, duration: e.duration })),
      note: entries.length > 50 ? `처음 50개만 보여 줍니다 (전체 ${entries.length}개).` : undefined,
    };
  }
  const fmts = j.formats || [];
  const heights = [...new Set(fmts.filter((f) => f.vcodec && f.vcodec !== "none" && f.height).map((f) => Math.min(f.height, f.width || f.height)))].sort((a, b) => b - a);
  return {
    playlist: false,
    title: j.title,
    site: j.extractor_key || j.extractor,
    uploader: j.uploader,
    duration: j.duration,
    live: j.is_live === true || j.live_status === "is_live",
    drm: fmts.length > 0 && fmts.every((f) => f.has_drm),
    heights,
    url: j.webpage_url || href,
  };
}

function urlDownload({ url, maxHeight, audioOnly, container = "mp4", folder, subfolder, filename, cookiesFromBrowser, playlist }) {
  const href = checkUrl(url);
  if (container !== "mp4" && container !== "mkv") throw new Error("container는 mp4 또는 mkv여야 합니다.");
  let outDir;
  // AI가 고른 폴더는 사용자 폴더·다른 드라이브만 (시스템·시작프로그램 폴더 등은 거부)
  if (folder) outDir = checkOutFolder(folder);
  else outDir = path.join(downloadsDir(), safeSub(subfolder ?? DEFAULT_SUBFOLDER) || DEFAULT_SUBFOLDER);
  ensureDir(outDir);
  const base = filename ? safeName(String(filename).replace(/\.(mp4|mkv|webm|m4a|mp3)$/i, "")) : undefined;
  const template = base ? undefined : playlist ? "%(playlist_index)03d - %(title)s" : "%(title)s";
  const args = downloadArgs({ outDir, base: base ?? "video", template, height: maxHeight, audioOnly: !!audioOnly, container, playlist: !!playlist, cookiesFromBrowser: checkCookies(cookiesFromBrowser) });
  args.push("--print", "before_dl:VKTITLE %(title)s", "--", href);

  const id = `u${directSeq++}`;
  const job = { id, url: href, state: "downloading", outDir, title: undefined, files: [], bytes: 0, total: undefined, speed: undefined, startedAt: new Date().toISOString() };
  const track = progressTracker();
  const { proc, done } = runYtdlp(args, {
    onLine: (line) => {
      if (line.startsWith("VKTITLE ")) {
        job.title = line.slice(8).trim();
        return;
      }
      const r = track(line);
      if (!r) return;
      if (r.file) job.files.push(r.file);
      else Object.assign(job, { bytes: r.bytes, total: r.total, speed: r.speed });
    },
  });
  job.proc = proc;
  direct.set(id, job);
  done.then(
    () => {
      job.state = "done";
      job.finishedAt = new Date().toISOString();
      if (!job.files.length) job.warning = "yt-dlp는 끝났지만 저장된 파일 경로를 받지 못했습니다 (이미 있는 파일이면 건너뜁니다).";
    },
    (e) => {
      job.finishedAt = new Date().toISOString();
      if (job.state === "canceled") {
        if (base) cleanupPartial(outDir, base);
        return;
      }
      job.state = "error";
      job.error = String(e?.message ?? e);
    },
  );
  return { id, outDir, note: "url_jobs로 진행 상황을 확인하세요." };
}

function directView(j) {
  const percent = j.total ? Math.round((j.bytes / j.total) * 1000) / 10 : undefined;
  return {
    id: j.id,
    url: j.url,
    title: j.title,
    state: j.state,
    percent: j.state === "done" ? 100 : percent,
    bytes: j.bytes || undefined,
    total: j.total,
    speedBytesPerSec: j.state === "downloading" && j.speed ? Math.round(j.speed) : undefined,
    files: j.files,
    outDir: j.outDir,
    error: j.error,
    warning: j.warning,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
  };
}

// ---------- 도구 정의 ----------
const S = {
  tabId: { type: "integer", description: "탭 번호 (list_tabs). 빼면 지금 보고 있는 탭" },
  mediaId: { type: "string", description: "영상 ID (list_media). 빼면 그 탭에서 받을 수 있는 첫 영상" },
  variantId: { type: "string", description: "화질 ID (list_media의 variants). maxHeight보다 우선" },
  maxHeight: { type: "integer", description: "이 세로 해상도 이하에서 가장 좋은 화질 (예: 1080, 720)" },
  audioOnly: { type: "boolean", description: "음성만 받기 (M4A)" },
  jobId: { type: "string", description: "다운로드 작업 ID (list_jobs)" },
  qid: { type: "string", description: "대기열 항목 ID (queue_list)" },
};
const obj = (properties = {}, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const RO = { readOnlyHint: true, openWorldHint: false };
const ACT = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const DEL = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const TOOLS = [
  {
    name: "vidkeep_status",
    title: "VidKeep 상태",
    description: "브라우저 연동 여부, yt-dlp·ffmpeg 설치 여부, 진행 중인 작업 수를 알려 준다. 처음에 한 번 확인하면 좋다.",
    inputSchema: obj(),
    annotations: RO,
    run: async () => {
      let browser;
      try {
        browser = { connected: true, ...(await ext("status")), via: bridge.info };
      } catch (e) {
        browser = { connected: false, reason: String(e.message) };
      }
      return {
        browser,
        direct: { ytdlp: !!exe.ytdlp, ytdlpVersion: ytdlpVersion(), ffmpeg: !!exe.ffmpeg, downloadsDir: downloadsDir(), activeDownloads: [...direct.values()].filter((j) => j.state === "downloading").length },
      };
    },
  },
  // --- 브라우저 연동 ---
  {
    name: "list_tabs",
    title: "열린 탭 목록",
    description:
      "VidKeep이 영상을 찾은 탭과 지금 보고 있는 탭(focused=true). 개인정보 보호를 위해 주소의 ? 뒤는 빼고 보여 준다. 영상이 없는 탭까지 모두 보려면 all=true (사용자가 원할 때만).",
    inputSchema: obj({ all: { type: "boolean", description: "영상을 찾지 못한 탭도 모두 보기" } }),
    annotations: RO,
    run: (a) => ext("list_tabs", { all: !!a.all }),
  },
  {
    name: "list_media",
    title: "찾은 영상 목록",
    description: "탭에서 찾은 영상과 화질 목록(variants). downloadable=false면 DRM 등으로 받을 수 없다. 목록이 비어 있으면 페이지에서 영상을 재생해야 감지되는 경우가 많다.",
    inputSchema: obj({ tabId: S.tabId }),
    annotations: RO,
    run: (a) => ext("list_media", a),
  },
  {
    name: "download_media",
    title: "영상 받기",
    description: "찾은 영상 하나를 바로 받는다. 저장 창 없이 다운로드 폴더 아래 VidKeep 설정의 하위 폴더에 저장한다. 생방송이면 녹화가 시작되고 stop_recording으로 끝낸다.",
    inputSchema: obj({ tabId: S.tabId, mediaId: S.mediaId, variantId: S.variantId, maxHeight: S.maxHeight, audioOnly: S.audioOnly }),
    annotations: ACT,
    run: (a) => ext("download_media", a),
  },
  { name: "stop_recording", title: "녹화 끝내기", description: "생방송 녹화를 끝내고 파일로 저장한다.", inputSchema: obj({ jobId: S.jobId }, ["jobId"]), annotations: ACT, run: (a) => ext("stop_recording", a) },
  { name: "queue_list", title: "대기열 보기", description: "대기열에 담긴 영상 (받을 순서대로).", inputSchema: obj(), annotations: RO, run: () => ext("queue_list") },
  {
    name: "queue_add",
    title: "대기열에 담기",
    description: "찾은 영상을 대기열에 담는다. 이미 담겨 있으면 그대로 둔다. 여러 탭의 영상을 담은 뒤 queue_start로 한꺼번에 받는다.",
    inputSchema: obj({ tabId: S.tabId, mediaId: S.mediaId, variantId: S.variantId, maxHeight: S.maxHeight, audioOnly: S.audioOnly }),
    annotations: ACT,
    run: (a) => ext("queue_add", a),
  },
  { name: "queue_remove", title: "대기열에서 빼기", description: "대기열 항목 하나를 뺀다.", inputSchema: obj({ qid: S.qid }, ["qid"]), annotations: DEL, run: (a) => ext("queue_remove", a) },
  {
    name: "queue_move",
    title: "대기열 순서 바꾸기",
    description: "대기열 항목을 위(-1)나 아래(+1)로 옮긴다.",
    inputSchema: obj({ qid: S.qid, delta: { type: "integer", description: "-1이면 위로, 1이면 아래로" } }, ["qid", "delta"]),
    annotations: ACT,
    run: (a) => ext("queue_move", a),
  },
  {
    name: "queue_set_variant",
    title: "대기열 화질 바꾸기",
    description: "대기열 항목의 화질을 바꾼다 (variantId는 queue_list의 variants).",
    inputSchema: obj({ qid: S.qid, variantId: { type: "string" } }, ["qid", "variantId"]),
    annotations: ACT,
    run: (a) => ext("queue_set_variant", a),
  },
  { name: "queue_clear", title: "대기열 비우기", description: "대기열을 모두 비운다.", inputSchema: obj(), annotations: DEL, run: () => ext("queue_clear") },
  {
    name: "queue_start",
    title: "대기열 모두 받기",
    description: "대기열을 모두 받기 시작한다 (동시 다운로드 수 설정을 따름). 저장 창 없이 기본 폴더에 받는다.",
    inputSchema: obj(),
    annotations: ACT,
    run: () => ext("queue_start"),
  },
  {
    name: "list_jobs",
    title: "다운로드 목록",
    description: "브라우저 쪽 다운로드 작업과 진행률·저장 경로. 최신순.",
    inputSchema: obj({ state: { type: "string", enum: ["all", "active", "done", "failed"], description: "거르기 (기본 all)" }, limit: { type: "integer", description: "최대 개수 (기본 20)" } }),
    annotations: RO,
    run: (a) => ext("list_jobs", a),
  },
  { name: "get_job", title: "다운로드 상태", description: "작업 하나의 진행률, 속도, 남은 시간, 저장 경로, 오류.", inputSchema: obj({ jobId: S.jobId }, ["jobId"]), annotations: RO, run: (a) => ext("get_job", a) },
  { name: "cancel_job", title: "다운로드 취소", description: "진행 중인 다운로드를 취소한다.", inputSchema: obj({ jobId: S.jobId }, ["jobId"]), annotations: DEL, run: (a) => ext("cancel_job", a) },
  { name: "retry_job", title: "다시 시도", description: "실패하거나 취소된 다운로드를 다시 시도한다. 새 jobId를 돌려준다. 브라우저를 다시 켜서 멈춘 작업(interrupted: resume)은 받던 곳부터 이어받고 같은 jobId를 돌려준다.", inputSchema: obj({ jobId: S.jobId }, ["jobId"]), annotations: ACT, run: (a) => ext("retry_job", a) },
  { name: "remove_job", title: "기록 지우기", description: "끝난 다운로드를 목록에서 지운다 (파일은 지우지 않음).", inputSchema: obj({ jobId: S.jobId }, ["jobId"]), annotations: DEL, run: (a) => ext("remove_job", a) },
  { name: "clear_finished", title: "끝난 기록 모두 지우기", description: "끝난 다운로드 기록을 모두 지운다 (파일은 지우지 않음).", inputSchema: obj(), annotations: DEL, run: () => ext("clear_finished") },
  {
    name: "rescan_tab",
    title: "다시 찾기",
    description: "탭을 새로고침해 영상을 다시 찾는다. 몇 초 뒤 list_media로 확인한다.",
    inputSchema: obj({ tabId: S.tabId }),
    annotations: ACT,
    run: (a) => ext("rescan_tab", a),
  },
  { name: "get_settings", title: "설정 보기", description: "VidKeep 설정 중 AI가 바꿀 수 있는 것들.", inputSchema: obj(), annotations: RO, run: () => ext("get_settings") },
  {
    name: "set_settings",
    title: "설정 바꾸기",
    description: "VidKeep 설정을 바꾼다. 저장 위치 묻기와 AI 에이전트 연결 자체는 사용자만 바꿀 수 있다.",
    inputSchema: obj({
      subfolder: { type: "string", description: "다운로드 폴더 아래 저장할 하위 폴더" },
      container: { type: "string", enum: ["mp4", "mkv"] },
      maxConcurrent: { type: "integer", minimum: SETTING_LIMITS.maxConcurrent[0], maximum: SETTING_LIMITS.maxConcurrent[1], description: "동시 다운로드 수" },
      segmentConcurrency: { type: "integer", minimum: SETTING_LIMITS.segmentConcurrency[0], maximum: SETTING_LIMITS.segmentConcurrency[1], description: "영상 하나당 동시 조각 수" },
      preferredAudioLang: { type: "string", description: "선호 음성 언어 (예: ko, en)" },
      minSizeKB: { type: "integer", minimum: SETTING_LIMITS.minSizeKB[0], maximum: SETTING_LIMITS.minSizeKB[1], description: "이보다 작은 파일은 감지하지 않음 (KB)" },
      notify: { type: "boolean", description: "완료·실패 알림" },
    }),
    annotations: ACT,
    run: (a) => ext("set_settings", a),
  },
  // --- 브라우저 없이 받기 ---
  {
    name: "url_info",
    title: "주소 정보 (브라우저 없이)",
    description: "yt-dlp로 주소의 제목, 길이, 화질 목록, DRM 여부를 본다. 재생목록이면 항목 목록. 유튜브 등 yt-dlp가 지원하는 사이트.",
    inputSchema: obj({ url: { type: "string" }, cookiesFromBrowser: { type: "string", description: "로그인이 필요하면 쿠키를 가져올 브라우저 (firefox, chrome, edge, brave). 브라우저가 켜져 있으면 실패할 수 있다" } }, ["url"]),
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: urlInfo,
  },
  {
    name: "url_download",
    title: "주소로 받기 (브라우저 없이)",
    description: "yt-dlp로 주소의 영상을 바로 받는다. 브라우저가 꺼져 있어도 된다. 기본 저장 위치는 다운로드 폴더\\VidKeep, 파일 이름은 영상 제목. 진행은 url_jobs로 본다.",
    inputSchema: obj(
      {
        url: { type: "string" },
        maxHeight: S.maxHeight,
        audioOnly: S.audioOnly,
        container: { type: "string", enum: ["mp4", "mkv"], description: "기본 mp4" },
        folder: { type: "string", description: "저장할 폴더 절대 경로 (사용자 폴더 아래나 C: 이외 드라이브만. 시스템·프로그램 폴더는 거부). 빼면 다운로드 폴더 아래 subfolder" },
        subfolder: { type: "string", description: "다운로드 폴더 아래 하위 폴더 (기본 VidKeep)" },
        filename: { type: "string", description: "확장자 없는 파일 이름. 빼면 영상 제목" },
        playlist: { type: "boolean", description: "재생목록 주소면 전체를 받는다 (기본 false: 영상 하나만)" },
        cookiesFromBrowser: { type: "string", description: "로그인이 필요하면 쿠키를 가져올 브라우저 (firefox, chrome, edge, brave)" },
      },
      ["url"],
    ),
    annotations: ACT,
    run: async (a) => urlDownload(a),
  },
  {
    name: "url_jobs",
    title: "주소로 받기 진행 상황",
    description: "url_download로 시작한 받기의 진행률과 저장된 파일. id를 주면 그 작업만.",
    inputSchema: obj({ id: { type: "string" } }),
    annotations: RO,
    run: async ({ id }) => {
      if (id) {
        const j = direct.get(String(id));
        if (!j) throw new Error("그 작업을 찾을 수 없습니다 (이 AI 세션에서 시작한 것만 보입니다).");
        return directView(j);
      }
      return [...direct.values()].map(directView);
    },
  },
  {
    name: "url_cancel",
    title: "주소로 받기 취소",
    description: "url_download로 시작한 받기를 취소한다.",
    inputSchema: obj({ id: { type: "string" } }, ["id"]),
    annotations: DEL,
    run: async ({ id }) => {
      const j = direct.get(String(id));
      if (!j) throw new Error("그 작업을 찾을 수 없습니다.");
      if (j.state !== "downloading") return { id, state: j.state };
      j.state = "canceled";
      killTree(j.proc.pid);
      return { id, state: "canceled" };
    },
  },
];

logErr(`시작 (yt-dlp: ${exe.ytdlp ? "있음" : "없음"})`);
