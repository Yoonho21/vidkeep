// VidKeep 컴패니언: 브라우저 네이티브 메시징으로 요청을 받아 이 PC의 yt-dlp를 실행한다 (개인용 빌드 전용).
// 프로토콜: [4바이트 길이(LE)][UTF-8 JSON]. 요청 {id, cmd, ...} → 응답 {id, ok, result|error}, 이벤트 {ev, ...}
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  STORE_DIR,
  MCP_TOKEN_FILE,
  cleanupPartial,
  downloadArgs,
  downloadsDir,
  ensureDir,
  freeBase,
  isOpenableMedia,
  killTree,
  redactUrls,
  mcpPipeName,
  progressTracker,
  runYtdlp,
  safeName,
  safeSub,
  scheduleYtdlpUpdate,
  tools,
  ytdlpVersion,
} from "./lib.mjs";

const VERSION = "1.5.1";
const LOG = path.join(os.tmpdir(), "vidkeep-companion.log");
const LOG_MAX = 1024 * 1024;
const log = (...a) => {
  try {
    // 1MB를 넘으면 예전 기록을 .old로 넘기고 새로 쓴다 (기록은 최대 약 2MB)
    try {
      if (fs.statSync(LOG).size > LOG_MAX) fs.renameSync(LOG, LOG + ".old");
    } catch {}
    const line = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${redactUrls(line)}\n`);
  } catch {}
};

// ---------- 메시지 입출력 ----------
function send(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([head, body]));
}
let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const msg = buf.subarray(4, 4 + len).toString("utf8");
    buf = buf.subarray(4 + len);
    let req;
    try {
      req = JSON.parse(msg);
    } catch {
      continue;
    }
    handle(req).then(
      (result) => send({ id: req.id, ok: true, result }),
      (e) => {
        log("error", req.cmd, String(e?.message ?? e));
        send({ id: req.id, ok: false, error: String(e?.message ?? e) });
      },
    );
  }
});
process.stdin.on("end", () => {
  // 브라우저가 연결을 끊으면 진행 중인 작업도 정리한다
  for (const j of jobs.values()) killTree(j.proc.pid);
  abortAllWrites();
  mcpStop();
  process.exit(0);
});

// ---------- 유효성 ----------
const YT_URL = /^https:\/\/(www\.|m\.|music\.)?(youtube\.com\/(watch\?|shorts\/|live\/|embed\/)|youtu\.be\/)/i;
function insideDownloads(p) {
  const root = path.resolve(downloadsDir()) + path.sep;
  return path.resolve(p).toLowerCase().startsWith(root.toLowerCase());
}

// ---------- 사용자가 저장 창에서 고른 위치 (이 목록에 있는 경로만 쓰기·열기를 허용) ----------
const STORE = path.join(STORE_DIR, "companion.json");
function loadStore() {
  try {
    const s = JSON.parse(fs.readFileSync(STORE, "utf8"));
    const strs = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === "string") : []);
    return { lastDir: typeof s.lastDir === "string" ? s.lastDir : undefined, targets: strs(s.targets), folders: strs(s.folders) };
  } catch {
    return { targets: [], folders: [] };
  }
}
const store = loadStore();
function saveStore() {
  try {
    fs.mkdirSync(STORE_DIR, { recursive: true });
    store.targets = store.targets.slice(-500);
    store.folders = store.folders.slice(-50);
    fs.writeFileSync(STORE, JSON.stringify(store));
  } catch {}
}
const norm = (p) => path.resolve(p).toLowerCase();
const stem = (p) => norm(p).slice(0, norm(p).length - path.extname(p).length);
function rememberTarget(p) {
  store.targets = store.targets.filter((x) => norm(x) !== norm(p));
  store.targets.push(path.resolve(p));
  saveStore();
}
/** 저장 창에서 고른 경로인가 (확장자만 다른 것은 허용: 실제 결과 형식이 다를 수 있음) */
function chosenTarget(p) {
  if (!p || !path.isAbsolute(String(p))) return false;
  if (store.targets.some((x) => stem(x) === stem(String(p)))) return true;
  // 폴더 선택 창에서 고른 폴더 바로 아래 파일 (대기열 모두 받기)
  const dir = norm(path.dirname(String(p)));
  return store.folders.some((f) => norm(f) === dir);
}
// 시험용: 지정하면 "열기"가 앱을 띄우지 않고 이 파일에 경로만 적는다
const TEST_OPEN_LOG = process.env.VIDKEEP_TEST_OPEN_LOG && path.isAbsolute(process.env.VIDKEEP_TEST_OPEN_LOG) ? process.env.VIDKEEP_TEST_OPEN_LOG : undefined;
const allowedPlace =(p) => insideDownloads(p) || store.targets.some((x) => norm(x) === norm(p));

const EXT_LABEL = { mp4: "MP4 동영상", mkv: "MKV 동영상", webm: "WebM 동영상", m4a: "M4A 음성", mp3: "MP3 음성", ts: "TS 동영상", mov: "MOV 동영상" };
const PICK_PS = `
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0
$owner.StartPosition = 'CenterScreen'; $owner.Size = New-Object System.Drawing.Size(1,1)
$owner.Show(); $owner.Activate()
$d = New-Object System.Windows.Forms.SaveFileDialog
$d.Title = $env:VK_TITLE
if ($env:VK_DIR -and (Test-Path -LiteralPath $env:VK_DIR)) { $d.InitialDirectory = $env:VK_DIR }
$d.FileName = $env:VK_NAME
$d.Filter = $env:VK_FILTER
$d.DefaultExt = $env:VK_EXT
$d.AddExtension = $true
$d.OverwritePrompt = $true
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output ('VKPATH ' + $d.FileName) }
$owner.Close()
`;
const FOLDER_PS = `
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0
$owner.StartPosition = 'CenterScreen'; $owner.Size = New-Object System.Drawing.Size(1,1)
$owner.Show(); $owner.Activate()
$d = New-Object System.Windows.Forms.FolderBrowserDialog
$d.Description = $env:VK_TITLE
try { $d.UseDescriptionForTitle = $true } catch {}
if ($env:VK_DIR -and (Test-Path -LiteralPath $env:VK_DIR)) { $d.SelectedPath = $env:VK_DIR; try { $d.InitialDirectory = $env:VK_DIR } catch {} }
$d.ShowNewFolderButton = $true
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output ('VKPATH ' + $d.SelectedPath) }
$owner.Close()
`;
// PowerShell 7(.NET 8)이 있으면 새 모양의 폴더 선택 창이 뜬다. 없으면 Windows PowerShell 5.1
const PWSH = (() => {
  const la = process.env.LOCALAPPDATA || "";
  for (const p of [path.join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe"), path.join(la, "Microsoft", "WindowsApps", "pwsh.exe")]) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return "powershell.exe";
})();
function runDialog(exe, script, env) {
  return new Promise((resolve, reject) => {
    const ps = spawn(exe, ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      env: { ...process.env, ...env },
      windowsHide: false,
    });
    let s = "";
    let err = "";
    ps.stdout.on("data", (d) => (s += d.toString("utf8")));
    ps.stderr.on("data", (d) => (err += d.toString("utf8")));
    ps.on("error", reject);
    ps.on("close", (code) => {
      if (code !== 0) {
        log("dialog failed", exe, code, err.slice(0, 500));
        reject(new Error(`대화 상자 실행 실패 (${code})`));
      } else resolve(s);
    });
  });
}
// 자동 시험용: 브라우저를 이 환경 변수와 함께 띄우면 창을 띄우지 않고 이 폴더를 고른 것으로 한다
// (사용자 화면에 실제 저장 창이 뜨지 않게 하기 위함. lastDir은 바꾸지 않는다)
const TEST_PICK = process.env.VIDKEEP_TEST_PICK_DIR && path.isAbsolute(process.env.VIDKEEP_TEST_PICK_DIR) ? path.resolve(process.env.VIDKEEP_TEST_PICK_DIR) : undefined;

async function pickFolder({ count }) {
  if (picking) throw new Error("이미 저장 위치 창이 열려 있습니다.");
  if (TEST_PICK) {
    store.folders = store.folders.filter((x) => norm(x) !== norm(TEST_PICK));
    store.folders.push(TEST_PICK);
    saveStore();
    return { path: TEST_PICK };
  }
  const dir = store.lastDir && fs.existsSync(store.lastDir) ? store.lastDir : path.join(downloadsDir(), "VidKeep");
  ensureDir(dir);
  picking = true;
  try {
    const env = { VK_TITLE: `VidKeep - 저장 폴더 선택${count ? ` (${count}개)` : ""}`, VK_DIR: dir };
    let out;
    try {
      out = await runDialog(PWSH, FOLDER_PS, env);
    } catch {
      out = await runDialog("powershell.exe", FOLDER_PS, env);
    }
    const m = out.match(/VKPATH (.+)/);
    if (!m) return { canceled: true };
    const chosen = path.resolve(m[1].trim());
    store.lastDir = chosen;
    store.folders = store.folders.filter((x) => norm(x) !== norm(chosen));
    store.folders.push(chosen);
    saveStore();
    return { path: chosen };
  } finally {
    picking = false;
  }
}

let picking = false;
async function pickSave({ name, ext }) {
  if (picking) throw new Error("이미 저장 위치 창이 열려 있습니다.");
  const e = String(ext || "mp4").replace(/[^a-z0-9]/gi, "").toLowerCase() || "mp4";
  if (TEST_PICK) {
    const chosen = path.join(TEST_PICK, `${safeName(name)}.${e}`);
    rememberTarget(chosen);
    return { path: chosen };
  }
  const label = EXT_LABEL[e] || `${e.toUpperCase()} 파일`;
  const dir = store.lastDir && fs.existsSync(store.lastDir) ? store.lastDir : path.join(downloadsDir(), "VidKeep");
  picking = true;
  try {
    const out = await new Promise((resolve, reject) => {
      const ps = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(PICK_PS, "utf16le").toString("base64")],
        {
          env: { ...process.env, VK_TITLE: "VidKeep - 저장 위치 선택", VK_DIR: dir, VK_NAME: `${safeName(name)}.${e}`, VK_FILTER: `${label} (*.${e})|*.${e}|모든 파일 (*.*)|*.*`, VK_EXT: e },
          windowsHide: false,
        },
      );
      let s = "";
      ps.stdout.on("data", (d) => (s += d.toString("utf8")));
      ps.on("error", reject);
      ps.on("close", () => resolve(s));
    });
    const m = out.match(/VKPATH (.+)/);
    if (!m) return { canceled: true };
    const chosen = path.resolve(m[1].trim());
    store.lastDir = path.dirname(chosen);
    rememberTarget(chosen);
    return { path: chosen };
  } finally {
    picking = false;
  }
}

/** 브라우저가 다운로드 폴더에 저장한 파일을 사용자가 고른 위치로 옮긴다 */
function moveFile({ from, to, unique }) {
  from = String(from || "");
  if (!path.isAbsolute(from) || !fs.existsSync(from)) throw new Error("옮길 파일을 찾을 수 없습니다.");
  // 브라우저 다운로드 폴더를 바꿔 둔 경우도 있으므로, 다운로드 폴더 밖이면 방금 받은 영상·음성 파일만 허용한다
  if (!insideDownloads(from)) {
    const st = fs.statSync(from);
    const media = /\.(mp4|m4v|mkv|webm|mov|ts|m4a|mp3|aac|ogg|opus|flac|wav)$/i.test(from);
    if (!st.isFile() || !media || Date.now() - st.mtimeMs > 10 * 60_000) throw new Error("옮길 수 없는 파일입니다 (방금 받은 영상 파일이 아님).");
  }
  if (!chosenTarget(to)) throw new Error("저장 창에서 고른 위치가 아닙니다.");
  let dest = path.resolve(String(to));
  const fe = path.extname(from);
  if (fe && path.extname(dest).toLowerCase() !== fe.toLowerCase()) dest = dest.slice(0, dest.length - path.extname(dest).length) + fe;
  if (norm(dest) === norm(from)) return { path: dest };
  ensureDir(path.dirname(dest));
  if (unique) {
    // 폴더만 고른 경우: 덮어쓰지 않고 번호를 붙인다
    const ext = path.extname(dest);
    dest = path.join(path.dirname(dest), freeBase(path.dirname(dest), path.basename(dest, ext)) + ext);
  } else {
    // 같은 이름 덮어쓰기는 저장 창에서 이미 확인받았다
    fs.rmSync(dest, { force: true });
  }
  try {
    fs.renameSync(from, dest);
  } catch (e) {
    if (e.code !== "EXDEV") throw e;
    fs.copyFileSync(from, dest);
    fs.rmSync(from, { force: true });
  }
  rememberTarget(dest);
  return { path: dest };
}

// ---------- 확장 프로그램이 만든 결과 파일을 고른 위치에 직접 쓰기 ----------
// 브라우저 다운로드(chrome.downloads)를 거치면 Brave·Chrome의 "다운로드 전에 저장 위치 확인" 설정 때문에
// 저장 창이 한 번 더 뜬다. 그래서 위치를 미리 고른 작업은 파일 내용을 조각으로 받아 여기서 쓴다.
const writes = new Map();
function cleanExt(ext) {
  const e = String(ext || "").replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 5);
  return e || undefined;
}
function writeOpen({ target, unique, ext }) {
  if (!chosenTarget(target)) throw new Error("저장 창에서 고른 위치가 아닙니다.");
  let dest = path.resolve(String(target));
  const e = cleanExt(ext);
  if (e && path.extname(dest).toLowerCase() !== `.${e}`) dest = dest.slice(0, dest.length - path.extname(dest).length) + `.${e}`;
  ensureDir(path.dirname(dest));
  const handle = `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  // 이름이 점으로 시작해야 번호 붙이기(freeBase) 검사에 걸리지 않는다
  const tmp = path.join(path.dirname(dest), `.vidkeep-${handle}.part`);
  const fd = fs.openSync(tmp, "w");
  writes.set(handle, { fd, tmp, dest, unique: !!unique, size: 0 });
  return { handle };
}
function writeChunk({ handle, data }) {
  const w = writes.get(handle);
  if (!w) throw new Error("쓰기 작업을 찾을 수 없습니다.");
  const b = Buffer.from(String(data || ""), "base64");
  let off = 0;
  while (off < b.length) off += fs.writeSync(w.fd, b, off, b.length - off);
  w.size += b.length;
  return { size: w.size };
}
function writeClose({ handle, abort }) {
  const w = writes.get(handle);
  if (!w) throw new Error("쓰기 작업을 찾을 수 없습니다.");
  writes.delete(handle);
  try {
    fs.closeSync(w.fd);
  } catch {}
  if (abort) {
    fs.rmSync(w.tmp, { force: true });
    return { aborted: true };
  }
  let dest = w.dest;
  if (w.unique) {
    const ext = path.extname(dest);
    dest = path.join(path.dirname(dest), freeBase(path.dirname(dest), path.basename(dest, ext)) + ext);
  } else {
    // 같은 이름 덮어쓰기는 저장 창에서 이미 확인받았다
    fs.rmSync(dest, { force: true });
  }
  fs.renameSync(w.tmp, dest);
  rememberTarget(dest);
  return { path: dest, size: w.size };
}
function abortAllWrites() {
  for (const w of writes.values()) {
    try {
      fs.closeSync(w.fd);
    } catch {}
    try {
      fs.rmSync(w.tmp, { force: true });
    } catch {}
  }
  writes.clear();
}

// ---------- 명령 ----------
const jobs = new Map();

async function handle(req) {
  switch (req.cmd) {
    case "ping": {
      return { version: VERSION, ytdlp: tools.ytdlp, ytdlpVersion: ytdlpVersion(), ffmpeg: !!tools.ffmpeg, deno: !!tools.deno, downloads: downloadsDir() };
    }
    case "info":
      return info(req.url);
    case "download":
      return download(req);
    case "pickSave":
      return pickSave(req);
    case "pickFolder":
      return pickFolder(req);
    case "move":
      return moveFile(req);
    case "writeOpen":
      return writeOpen(req);
    case "writeChunk":
      return writeChunk(req);
    case "writeClose":
      return writeClose(req);
    case "cancel": {
      const j = jobs.get(req.jobId);
      if (j) {
        j.canceled = true;
        killTree(j.proc.pid);
      }
      return true;
    }
    case "mcpEnable":
      return mcpEnable(req);
    case "mcpReply":
      return mcpReply(req);
    case "open":
    case "reveal": {
      const p = String(req.path || "");
      if (!path.isAbsolute(p) || !allowedPlace(p) || !fs.existsSync(p) || !fs.statSync(p).isFile()) throw new Error("파일을 찾을 수 없습니다.");
      if (req.cmd === "open") {
        // 기본 앱으로 여는 것은 VidKeep이 만드는 영상·음성 형식만 (실행 파일 등은 거부)
        if (!isOpenableMedia(p)) throw new Error("영상·음성 파일만 열 수 있습니다.");
        // cmd를 거치지 않는다: cmd는 따옴표 안에서도 %VAR%를 바꾸므로 제목에 %가 있으면 다른 경로가 된다
        if (TEST_OPEN_LOG) fs.appendFileSync(TEST_OPEN_LOG, p + "\n");
        else spawn("explorer.exe", [p], { detached: true, stdio: "ignore" }).unref();
      } else spawn("explorer.exe", [`/select,"${p}"`], { windowsVerbatimArguments: true, detached: true, stdio: "ignore" }).unref();
      return true;
    }
    default:
      throw new Error(`알 수 없는 명령: ${req.cmd}`);
  }
}

async function info(url) {
  if (!YT_URL.test(url)) throw new Error("유튜브 주소가 아닙니다.");
  const { done } = runYtdlp(["-J", "--no-warnings", "--no-playlist", "--skip-download", url]);
  const j = JSON.parse(await done);
  const fmts = j.formats || [];
  const heights = [...new Set(fmts.filter((f) => f.vcodec && f.vcodec !== "none" && f.height).map((f) => Math.min(f.height, f.width || f.height)))].sort((a, b) => b - a);
  const audio = fmts.filter((f) => f.acodec && f.acodec !== "none" && (!f.vcodec || f.vcodec === "none"));
  const bestAudio = audio.sort((a, b) => (b.abr || 0) - (a.abr || 0))[0];
  return {
    id: j.id,
    title: j.title,
    duration: j.duration,
    thumbnail: j.thumbnail,
    uploader: j.uploader,
    live: j.is_live === true || j.live_status === "is_live",
    drm: fmts.length > 0 && fmts.every((f) => f.has_drm),
    heights,
    audioKbps: bestAudio?.abr ? Math.round(bestAudio.abr) : undefined,
  };
}

function download(req) {
  const { jobId, url, height, audioOnly, container = "mp4", subfolder = "VidKeep", filename, target, unique } = req;
  if (!YT_URL.test(url)) throw new Error("유튜브 주소가 아닙니다.");
  if (jobs.has(jobId)) throw new Error("이미 진행 중인 작업입니다.");
  if (target && !chosenTarget(target)) throw new Error("저장 창에서 고른 위치가 아닙니다.");
  // target: 사용자가 저장 창에서 미리 고른 경로 (확장자는 실제 형식에 맞춘다)
  const outDir = target ? path.dirname(path.resolve(target)) : path.join(downloadsDir(), safeSub(subfolder));
  ensureDir(outDir);
  let base = target ? safeName(path.basename(target, path.extname(target))) : safeName(filename);
  if (target && unique) base = freeBase(outDir, base);
  const args = downloadArgs({ outDir, base, height, audioOnly, container, overwrite: !!(target && !unique) });
  args.push(url);
  log("download", jobId, args.join(" "));

  const track = progressTracker();
  let file;
  let lastSent = 0;
  const onLine = (line) => {
    const r = track(line);
    if (!r) return;
    if (r.file) {
      file = r.file;
      return;
    }
    const now = Date.now();
    if (!r.finished && now - lastSent < 400) return;
    lastSent = now;
    send({ ev: "progress", jobId, bytes: r.bytes, total: r.total, speed: r.speed, phase: r.parts });
  };
  const { proc, done } = runYtdlp(args, { onLine });
  const job = { proc, canceled: false };
  jobs.set(jobId, job);
  done.then(
    () => {
      jobs.delete(jobId);
      if (!file || !fs.existsSync(file)) return send({ ev: "failed", jobId, error: "저장된 파일을 찾을 수 없습니다." });
      if (target) rememberTarget(file);
      send({ ev: "done", jobId, path: file, size: fs.statSync(file).size });
    },
    (e) => {
      jobs.delete(jobId);
      if (job.canceled) {
        cleanupPartial(outDir, base);
        return send({ ev: "failed", jobId, error: "canceled" });
      }
      send({ ev: "failed", jobId, error: String(e?.message ?? e) });
    },
  );
  return { outDir };
}

// ---------- AI(MCP) 연결 ----------
// 확장 설정에서 "AI 연결 허용"을 켜면, MCP 서버(mcp.mjs)가 붙을 수 있는 로컬 통로(named pipe)를 연다.
// 통로로 들어온 요청은 토큰을 확인한 뒤 확장 프로그램에 {ev:"mcp"} 이벤트로 넘기고, 확장의 mcpReply로 답한다.
// 프로토콜(통로): 한 줄에 JSON 하나. 첫 줄 {auth: 토큰} → {ok:true, browser} / 이후 {id, op, args} → {id, ok, result|error}
const mcp = { on: false, server: undefined, browser: undefined, error: undefined, retry: undefined, clients: new Set(), pending: new Map(), seq: 1 };

function mcpToken() {
  try {
    const t = fs.readFileSync(MCP_TOKEN_FILE, "utf8").trim();
    if (t.length >= 32) return t;
  } catch {}
  ensureDir(STORE_DIR);
  const t = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(MCP_TOKEN_FILE, t);
  return t;
}

function mcpStatus() {
  return { on: mcp.on, listening: !!mcp.server?.listening, pipe: mcpPipeName(), error: mcp.error, script: path.join(path.dirname(fileURLToPath(import.meta.url)), "mcp.mjs") };
}

function mcpEnable({ on, browser }) {
  mcp.browser = browser;
  if (on && !mcp.on) {
    mcp.on = true;
    mcpListen();
  } else if (!on && mcp.on) {
    mcpStop();
  }
  return mcpStatus();
}

function mcpListen() {
  clearTimeout(mcp.retry);
  if (!mcp.on || mcp.server) return;
  const token = mcpToken();
  const server = net.createServer((sock) => mcpClient(sock, token));
  server.on("error", (e) => {
    mcp.server = undefined;
    // 다른 브라우저의 컴패니언이 이미 통로를 열었으면 잠시 뒤 다시 시도한다 (그쪽이 닫히면 이어받음)
    mcp.error = e.code === "EADDRINUSE" ? "다른 브라우저의 VidKeep이 AI 연결을 쓰고 있습니다." : String(e.message || e);
    log("mcp listen error", e.code || "", String(e.message || e));
    if (mcp.on) mcp.retry = setTimeout(mcpListen, 5000);
  });
  server.listen(mcpPipeName(), () => {
    mcp.error = undefined;
    log("mcp listening", mcpPipeName());
  });
  mcp.server = server;
}

function mcpStop() {
  mcp.on = false;
  clearTimeout(mcp.retry);
  for (const c of mcp.clients) c.destroy();
  mcp.clients.clear();
  for (const [, w] of mcp.pending) w.reply({ ok: false, error: "AI 연결이 꺼졌습니다." });
  mcp.pending.clear();
  try {
    mcp.server?.close();
  } catch {}
  mcp.server = undefined;
}

function mcpClient(sock, token) {
  let authed = false;
  let buf = "";
  mcp.clients.add(sock);
  sock.setEncoding("utf8");
  const write = (o) => {
    try {
      sock.write(JSON.stringify(o) + "\n");
    } catch {}
  };
  sock.on("data", (d) => {
    buf += d;
    if (buf.length > 1_000_000) return sock.destroy();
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
        const ok = typeof m.auth === "string" && m.auth.length === token.length && crypto.timingSafeEqual(Buffer.from(m.auth), Buffer.from(token));
        if (!ok) {
          write({ ok: false, error: "토큰이 맞지 않습니다." });
          return sock.destroy();
        }
        authed = true;
        write({ ok: true, browser: mcp.browser, companion: VERSION });
        continue;
      }
      if (m.id == null || typeof m.op !== "string") continue;
      // 확장 프로그램에 넘기고 답을 기다린다
      const rid = mcp.seq++;
      const timer = setTimeout(() => {
        mcp.pending.delete(rid);
        write({ id: m.id, ok: false, error: "브라우저 확장이 응답하지 않습니다." });
      }, 60_000);
      mcp.pending.set(rid, {
        reply: (r) => {
          clearTimeout(timer);
          write({ id: m.id, ...r });
        },
      });
      send({ ev: "mcp", rid, op: m.op, args: m.args ?? {} });
    }
  });
  sock.on("close", () => mcp.clients.delete(sock));
  sock.on("error", () => mcp.clients.delete(sock));
}

function mcpReply({ rid, ok, result, error }) {
  const w = mcp.pending.get(rid);
  if (!w) return false;
  mcp.pending.delete(rid);
  w.reply(ok ? { ok: true, result } : { ok: false, error: String(error || "오류") });
  return true;
}

log("start", VERSION, tools);
// 받는 중이거나 저장 창을 띄운 동안에는 yt-dlp를 바꾸지 않는다
scheduleYtdlpUpdate({ isBusy: () => jobs.size > 0 || picking, log });
