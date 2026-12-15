// VidKeep 컴패니언: 브라우저 네이티브 메시징으로 요청을 받아 이 PC의 yt-dlp를 실행한다 (개인용 빌드 전용).
// 프로토콜: [4바이트 길이(LE)][UTF-8 JSON]. 요청 {id, cmd, ...} → 응답 {id, ok, result|error}, 이벤트 {ev, ...}
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { folderDialog, saveDialog } from "./dialogs.mjs";
import {
  childEnv,
  cleanupPartial,
  DEFAULT_SUBFOLDER,
  downloadArgs,
  downloadsDir,
  ensureDir,
  freeBase,
  isMediaExt,
  isOpenableMedia,
  killTree,
  progressTracker,
  redactUrls,
  runQuiet,
  runYtdlp,
  safeName,
  safeSub,
  scheduleYtdlpUpdate,
  STORE_DIR,
  tools,
  ytdlpVersion,
} from "./lib.mjs";
import { ytdlpPage } from "./sites.mjs";
import { createMcpPipe } from "./mcp-pipe.mjs";
import { chosenTarget, isRememberedTarget, norm, rememberFolder, rememberTarget, startDir, store } from "./targets.mjs";

const VERSION = "1.7.0";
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
        // 시크릿 창의 요청은 기록 파일에 아무 것도 남기지 않는다 (언제 무엇을 했는지도)
        if (!req.private) log("error", req.cmd, String(e?.message ?? e));
        send({ id: req.id, ok: false, error: String(e?.message ?? e) });
      },
    );
  }
});
process.stdin.on("end", () => {
  // 브라우저가 연결을 끊으면 진행 중인 작업도 정리한다
  for (const j of jobs.values()) killTree(j.proc.pid);
  abortAllWrites();
  mcpPipe.stop();
  process.exit(0);
});

// ---------- 유효성 ----------
// yt-dlp로 받을 수 있는 주소: sites.mjs의 영상 페이지만 (아무 주소나 yt-dlp에 넘기지 않는다)
const okPage = (url) => !!ytdlpPage(url);
/**
 * 목록에 없는 사이트의 페이지 주소 (확장이 "yt-dlp로 받을 수 있는지" 자동으로 확인한 주소).
 * yt-dlp의 범용 처리기(generic)는 끄고(--ies default,-generic) 그 사이트 전용 처리기가 있을 때만 쓴다
 */
// 시험용: 로컬 시험 서버의 가짜 라이브(m3u8 주소)를 yt-dlp 범용 처리기로 받게 한다
const TEST_GENERIC = process.env.VIDKEEP_TEST_GENERIC === "1";
function autoPage(url) {
  if (TEST_GENERIC) return /^http:\/\/127\.0\.0\.1:\d+\//.test(String(url));
  try {
    const u = new URL(String(url));
    return (u.protocol === "https:" || u.protocol === "http:") && !/^(localhost|127\.|10\.|192\.168\.|\[)/i.test(u.hostname);
  } catch {
    return false;
  }
}
/** 받을 수 있는 주소인가. auto: 목록 밖 주소를 자동 확인으로 허용 */
function checkPage(url, auto) {
  if (okPage(url)) return [];
  if (auto && autoPage(url)) return TEST_GENERIC ? [] : ["--ies", "default,-generic"];
  throw new Error("yt-dlp로 받는 사이트의 영상 주소가 아닙니다.");
}
function insideDownloads(p) {
  const root = path.resolve(downloadsDir()) + path.sep;
  return path.resolve(p).toLowerCase().startsWith(root.toLowerCase());
}

/** 고른 위치에 쓸 수 있는 형식인가: 영상·음성만 (실행 파일·스크립트 이름으로 쓰지 않는다) */
function checkMediaDest(p) {
  if (!isOpenableMedia(p)) throw new Error("영상·음성 형식으로만 저장할 수 있습니다.");
}
let picking = false;
// 시험용: 지정하면 "열기"가 앱을 띄우지 않고 이 파일에 경로만 적는다
const TEST_OPEN_LOG = process.env.VIDKEEP_TEST_OPEN_LOG && path.isAbsolute(process.env.VIDKEEP_TEST_OPEN_LOG) ? process.env.VIDKEEP_TEST_OPEN_LOG : undefined;
const allowedPlace = (p) => insideDownloads(p) || isRememberedTarget(p);

const EXT_LABEL = { mp4: "MP4 동영상", mkv: "MKV 동영상", webm: "WebM 동영상", m4a: "M4A 음성", mp3: "MP3 음성", ts: "TS 동영상", mov: "MOV 동영상" };
// 자동 시험용: 브라우저를 이 환경 변수와 함께 띄우면 창을 띄우지 않고 이 폴더를 고른 것으로 한다
// (사용자 화면에 실제 저장 창이 뜨지 않게 하기 위함. lastDir은 바꾸지 않는다)
const TEST_PICK = process.env.VIDKEEP_TEST_PICK_DIR && path.isAbsolute(process.env.VIDKEEP_TEST_PICK_DIR) ? path.resolve(process.env.VIDKEEP_TEST_PICK_DIR) : undefined;

// private: 시크릿 창의 요청. 고른 위치를 디스크 기록(companion.json)에 남기지 않는다
async function pickFolder({ count, private: priv }) {
  if (picking) throw new Error("이미 저장 위치 창이 열려 있습니다.");
  if (TEST_PICK) {
    rememberFolder(TEST_PICK, { last: false, temp: !!priv });
    return { path: TEST_PICK };
  }
  const dir = startDir(path.join(downloadsDir(), DEFAULT_SUBFOLDER));
  ensureDir(dir);
  picking = true;
  try {
    const picked = await folderDialog({ VK_TITLE: `VidKeep - 저장 폴더 선택${count ? ` (${count}개)` : ""}`, VK_DIR: dir }, priv ? undefined : log);
    if (!picked) return { canceled: true };
    const chosen = path.resolve(picked);
    rememberFolder(chosen, { temp: !!priv });
    return { path: chosen };
  } finally {
    picking = false;
  }
}

async function pickSave({ name, ext, private: priv }) {
  if (picking) throw new Error("이미 저장 위치 창이 열려 있습니다.");
  let e = String(ext || "mp4").replace(/[^a-z0-9]/gi, "").toLowerCase();
  if (!isMediaExt(e)) e = "mp4";
  if (TEST_PICK) {
    const chosen = path.join(TEST_PICK, `${safeName(name)}.${e}`);
    rememberTarget(chosen, { temp: !!priv });
    return { path: chosen };
  }
  const label = EXT_LABEL[e] || `${e.toUpperCase()} 파일`;
  const dir = startDir(path.join(downloadsDir(), DEFAULT_SUBFOLDER));
  picking = true;
  try {
    const picked = await saveDialog({ VK_TITLE: "VidKeep - 저장 위치 선택", VK_DIR: dir, VK_NAME: `${safeName(name)}.${e}`, VK_FILTER: `${label} (*.${e})|*.${e}`, VK_EXT: e }, priv ? undefined : log);
    if (!picked) return { canceled: true };
    let chosen = path.resolve(picked);
    // 이름을 영상이 아닌 확장자로 바꿔 적었으면 원래 형식으로 되돌린다
    if (!isOpenableMedia(chosen)) chosen += `.${e}`;
    if (!priv) store.lastDir = path.dirname(chosen);
    rememberTarget(chosen, { temp: !!priv });
    return { path: chosen };
  } finally {
    picking = false;
  }
}

/** 브라우저가 다운로드 폴더에 저장한 파일을 사용자가 고른 위치로 옮긴다 */
function moveFile({ from, to, unique, private: priv }) {
  from = String(from || "");
  if (!path.isAbsolute(from) || !fs.existsSync(from)) throw new Error("옮길 파일을 찾을 수 없습니다.");
  // 브라우저 다운로드 폴더를 바꿔 둔 경우도 있으므로, 다운로드 폴더 밖이면 방금 받은 영상·음성 파일만 허용한다
  const st = fs.statSync(from);
  if (!st.isFile() || !isOpenableMedia(from)) throw new Error("옮길 수 없는 파일입니다 (영상·음성 파일이 아님).");
  if (!insideDownloads(from) && Date.now() - st.mtimeMs > 10 * 60_000) throw new Error("옮길 수 없는 파일입니다 (방금 받은 영상 파일이 아님).");
  const kind = chosenTarget(to);
  if (!kind) throw new Error("저장 창에서 고른 위치가 아닙니다.");
  if (kind === "folder") unique = true;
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
  rememberTarget(dest, { temp: !!priv });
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
function writeOpen({ target, unique, ext, private: priv }) {
  const kind = chosenTarget(target);
  if (!kind) throw new Error("저장 창에서 고른 위치가 아닙니다.");
  let dest = path.resolve(String(target));
  const e = cleanExt(ext);
  if (e && path.extname(dest).toLowerCase() !== `.${e}`) dest = dest.slice(0, dest.length - path.extname(dest).length) + `.${e}`;
  checkMediaDest(dest);
  ensureDir(path.dirname(dest));
  const handle = `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  // 이름이 점으로 시작해야 번호 붙이기(freeBase) 검사에 걸리지 않는다
  const tmp = path.join(path.dirname(dest), `.vidkeep-${handle}.part`);
  const fd = fs.openSync(tmp, "w");
  writes.set(handle, { fd, tmp, dest, unique: !!unique || kind === "folder", size: 0, priv: !!priv });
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
  rememberTarget(dest, { temp: w.priv });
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
      return info(req.url, req.auto);
    case "probe":
      return probe(req.url);
    case "recStart":
      return recStart(req);
    case "recStop":
      return recSignal(req.jobId, "stop");
    case "recAttach":
      return recAttach(req.jobId);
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
    case "discardPartial":
      return discardPartial(req);
    case "toMp3":
      return toMp3(req);
    case "cancel": {
      if (recs.has(req.jobId)) return recSignal(req.jobId, "cancel");
      const j = jobs.get(req.jobId);
      if (j) {
        j.canceled = true;
        killTree(j.proc.pid);
      }
      return true;
    }
    case "mcpEnable":
      return mcpPipe.enable(req);
    case "mcpReply":
      return mcpPipe.reply(req);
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

async function info(url, auto) {
  const extra = checkPage(url, auto);
  const { done } = runYtdlp(["-J", "--no-warnings", "--no-playlist", "--skip-download", ...extra, "--", url]);
  return infoOf(JSON.parse(await done));
}

/**
 * 목록에 없는 사이트의 페이지를 yt-dlp가 받을 수 있는지 확인한다 (확장이 영상을 찾은 페이지에서만 묻는다).
 * 그 사이트 전용 처리기가 없으면 yt-dlp는 사이트에 접속하지 않고 바로 "Unsupported URL"로 끝난다 → {supported: false}
 */
async function probe(url) {
  if (!autoPage(url)) return { supported: false };
  const { proc, done } = runYtdlp(["-J", "--no-warnings", "--no-playlist", "--skip-download", "--socket-timeout", "15", ...(TEST_GENERIC ? [] : ["--ies", "default,-generic"]), "--", url]);
  const timer = setTimeout(() => killTree(proc.pid), 45_000);
  try {
    const j = JSON.parse(await done);
    return { supported: true, extractor: j.extractor_key || j.extractor, ...infoOf(j) };
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (/unsupported url|no suitable extractor/i.test(msg)) return { supported: false };
    return { supported: true, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

function infoOf(j) {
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
    // (시험: 범용 처리기는 가짜 라이브를 생방송으로 알아보지 못하므로 주소로 정한다)
    live: j.is_live === true || j.live_status === "is_live" || (TEST_GENERIC && /ytlive/.test(String(j.webpage_url || ""))),
    drm: fmts.length > 0 && fmts.every((f) => f.has_drm),
    heights,
    audioKbps: bestAudio?.abr ? Math.round(bestAudio.abr) : undefined,
  };
}

function download(req) {
  const { jobId, url, height, audioOnly, audioFormat, container = "mp4", subfolder = DEFAULT_SUBFOLDER, filename, target, unique, private: priv, resumeBase } = req;
  const extra = checkPage(url, req.auto);
  if (jobs.has(jobId)) throw new Error("이미 진행 중인 작업입니다.");
  const kind = target ? chosenTarget(target) : undefined;
  if (target && !kind) throw new Error("저장 창에서 고른 위치가 아닙니다.");
  const uniq = !!unique || kind === "folder";
  // target: 사용자가 저장 창에서 미리 고른 경로 (확장자는 실제 형식에 맞춘다)
  const outDir = target ? path.dirname(path.resolve(target)) : path.join(downloadsDir(), safeSub(subfolder));
  ensureDir(outDir);
  let base = target ? safeName(path.basename(target, path.extname(target))) : safeName(filename);
  // 이어받기(브라우저를 다시 켠 뒤): 지난번 이름 그대로 받아야 yt-dlp가 받다 만 .part 파일에 이어 붙인다.
  // 지난번 이름은 이 작업에서 나올 수 있는 이름(같은 이름 또는 "이름 (번호)")일 때만 받아들인다
  const resumed = resumeBase ? resumeName(base, resumeBase, target && uniq) : undefined;
  if (resumed) base = resumed;
  else if (target && uniq) base = freeBase(outDir, base);
  const args = downloadArgs({ outDir, base, height, audioOnly, audioFormat: audioFormat === "mp3" ? "mp3" : undefined, container: container === "mkv" ? "mkv" : "mp4", overwrite: !!(target && !uniq && !resumed) });
  args.push(...extra, "--", url);
  // 기록에는 영상 제목·저장 경로를 남기지 않는다 (무엇을 받았는지가 임시 폴더 기록에 쌓이지 않게)
  // (주소는 log가 ? 뒤를 가려 사이트·경로만 남는다)
  // 시크릿 창의 작업은 받았다는 사실(시각)도 남기지 않는다
  if (!priv) log("download", jobId, url, { height, audioOnly: !!audioOnly, container, target: !!target });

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
      if (target) rememberTarget(file, { temp: !!priv });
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
  return { outDir, base };
}


// ---------- yt-dlp 라이브 녹화 (recorder.mjs) ----------
// 녹화는 브라우저와 따로 도는 녹화기 프로세스가 맡는다: 브라우저를 닫아 이 컴패니언이 끝나도 녹화는 계속된다.
// 이 컴패니언은 녹화기의 상태 파일을 읽어 확장에 진행·완료를 알린다. 브라우저를 다시 켜면 recAttach로 다시 이어 본다.
const REC_DIR = path.join(STORE_DIR, "rec");
const recs = new Map(); // jobId → {id, target, priv}
const recId = (jobId) => String(jobId || "").replace(/[^a-z0-9_-]/gi, "").slice(0, 60);
const recFile = (id, ext) => path.join(REC_DIR, `${id}.${ext}`);
let recTimer;

/**
 * 녹화기를 브라우저와 상관없는 프로세스로 띄운다.
 * 브라우저는 자기가 띄운 컴패니언과 그 자식 프로세스를 함께 끝낼 수 있으므로, Windows 관리 서비스(WMI)에 실행을 맡겨
 * 브라우저의 프로세스 묶음 밖에서 돌게 한다. 안 되면 일반 분리 실행으로 띄운다.
 */
function launchDetached(exe, args) {
  const q = (a) => `"${String(a).replace(/"/g, "")}"`;
  const cmdline = [exe, ...args].map(q).join(" ");
  const ps =
    "$s=([wmiclass]'Win32_ProcessStartup').CreateInstance();$s.ShowWindow=0;" +
    "$r=([wmiclass]'Win32_Process').Create($env:VK_CMD,$null,$s);if($r.ReturnValue -ne 0){exit 1}";
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { env: { ...process.env, VK_CMD: cmdline }, windowsHide: true, timeout: 20000 }, (err) => {
      if (!err) return resolve("wmi");
      spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: true }).unref();
      resolve("detached");
    });
  });
}

async function recStart(req) {
  const { jobId, url, height, audioOnly, container = "mp4", subfolder = DEFAULT_SUBFOLDER, filename, target, unique, private: priv, auto } = req;
  checkPage(url, auto);
  if (!tools.ytdlp) throw new Error("yt-dlp를 찾을 수 없습니다. 설치.cmd에서 yt-dlp를 설치하세요.");
  const id = recId(jobId);
  if (!id || recs.has(jobId) || fs.existsSync(recFile(id, "job.json"))) throw new Error("이미 진행 중인 녹화입니다.");
  const kind = target ? chosenTarget(target) : undefined;
  if (target && !kind) throw new Error("저장 창에서 고른 위치가 아닙니다.");
  const uniq = !!unique || kind === "folder";
  const outDir = target ? path.dirname(path.resolve(target)) : path.join(downloadsDir(), safeSub(subfolder));
  ensureDir(outDir);
  let base = target ? safeName(path.basename(target, path.extname(target))) : safeName(filename);
  if (!target || uniq) base = freeBase(outDir, base);
  ensureDir(REC_DIR);
  const job = {
    id,
    url,
    auto: !okPage(url) && !TEST_GENERIC,
    height,
    audioOnly: !!audioOnly,
    container: container === "mkv" ? "mkv" : "mp4",
    outDir,
    base,
    overwrite: !!(target && !uniq),
    ytdlp: tools.ytdlp,
    ffmpeg: tools.ffmpeg,
    path: childEnv.PATH ?? process.env.PATH,
    target: !!target,
    priv: !!priv,
  };
  fs.writeFileSync(recFile(id, "job.json"), JSON.stringify(job));
  const how = await launchDetached(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "recorder.mjs"), recFile(id, "job.json")]);
  if (!priv) log("recStart", jobId, url, { height, how, target: !!target });
  recs.set(jobId, { id, target: !!target, priv: !!priv });
  watchRecs();
  return { base, how };
}

function recSignal(jobId, what) {
  const id = recId(jobId);
  if (!fs.existsSync(recFile(id, "job.json"))) throw new Error("녹화를 찾을 수 없습니다.");
  fs.writeFileSync(recFile(id, what), "");
  return true;
}

/** 브라우저를 다시 켠 뒤: 아직 녹화 중이거나 그사이 끝난 녹화를 다시 이어 본다 */
function recAttach(jobId) {
  const id = recId(jobId);
  if (!fs.existsSync(recFile(id, "job.json"))) throw new Error("녹화를 찾을 수 없습니다.");
  const st = readStatus(id);
  let job = {};
  try {
    job = JSON.parse(fs.readFileSync(recFile(id, "job.json"), "utf8"));
  } catch {}
  recs.set(jobId, { id, target: !!job.target, priv: !!job.priv });
  watchRecs();
  return { state: st?.state ?? "recording" };
}

function readStatus(id) {
  try {
    return JSON.parse(fs.readFileSync(recFile(id, "status.json"), "utf8"));
  } catch {
    return undefined;
  }
}
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function recCleanup(id) {
  for (const x of ["job.json", "status.json", "status.json.tmp", "stop", "cancel"]) fs.rmSync(recFile(id, x), { force: true });
}

function watchRecs() {
  if (recTimer) return;
  recTimer = setInterval(() => {
    if (!recs.size) {
      clearInterval(recTimer);
      recTimer = undefined;
      return;
    }
    for (const [jobId, r] of recs) {
      const st = readStatus(r.id);
      if (!st) {
        // 녹화기가 상태를 쓰기 전. 20초가 지나도 없으면 실패로 본다
        r.wait = (r.wait ?? 0) + 1;
        if (r.wait > 20) {
          recs.delete(jobId);
          recCleanup(r.id);
          send({ ev: "failed", jobId, error: "녹화기를 시작하지 못했습니다." });
        }
        continue;
      }
      if (st.state === "recording" || st.state === "finishing") {
        // 녹화기가 갑자기 꺼졌으면(작업 관리자 등) 받은 .ts라도 알려 준다
        if (st.pid && !pidAlive(st.pid) && Date.now() - (st.updatedAt ?? 0) > 5000) {
          recs.delete(jobId);
          recCleanup(r.id);
          send({ ev: "failed", jobId, error: "녹화기가 멈췄습니다. 받은 부분은 저장 폴더에 .ts 파일로 남아 있습니다." });
          continue;
        }
        send({ ev: "progress", jobId, bytes: st.bytes, phase: st.state === "finishing" ? 2 : 1 });
        continue;
      }
      recs.delete(jobId);
      recCleanup(r.id);
      if (st.state === "done") {
        if (r.target) rememberTarget(st.path, { temp: r.priv });
        send({ ev: "done", jobId, path: st.path, size: st.bytes, warning: st.warning });
      } else send({ ev: "failed", jobId, error: st.error || "녹화에 실패했습니다." });
    }
  }, 1000);
}

/**
 * 받은 음성(M4A)을 MP3로 바꾼다 (화질 선택의 "음성만 · MP3", 브라우저가 받은 HLS/DASH 음성).
 * 다운로드 폴더나 저장 창에서 고른 위치의 음성 파일만 바꾸고, 다 바꾸면 원래 파일은 지운다.
 */
async function toMp3({ path: p, private: priv }) {
  const src = path.resolve(String(p || ""));
  if (!path.isAbsolute(String(p || "")) || !allowedPlace(src) || !/\.(m4a|aac|mp4)$/i.test(src) || !fs.existsSync(src) || !fs.statSync(src).isFile())
    throw new Error("MP3로 바꿀 음성 파일을 찾을 수 없습니다.");
  if (!tools.ffmpeg) throw new Error("ffmpeg가 없어 MP3로 바꿀 수 없습니다. 설치.cmd에서 ffmpeg를 설치하세요.");
  const dir = path.dirname(src);
  const stem = path.basename(src, path.extname(src));
  let out = path.join(dir, `${stem}.mp3`);
  for (let n = 2; fs.existsSync(out); n++) out = path.join(dir, `${stem} (${n}).mp3`);
  const r = await runQuiet(tools.ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-i", src, "-vn", "-map_metadata", "0", "-c:a", "libmp3lame", "-q:a", "2", out], 30 * 60_000);
  if (r.code !== 0 || !fs.existsSync(out)) {
    fs.rmSync(out, { force: true });
    const last = String(r.out || "").trim().split("\n").pop()?.trim();
    throw new Error(`MP3 변환에 실패했습니다: ${last || r.code}`);
  }
  if (isRememberedTarget(src)) rememberTarget(out, { temp: !!priv });
  fs.rmSync(src, { force: true });
  if (!priv) log("toMp3", "ok");
  return { path: out, size: fs.statSync(out).size };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** 이어받기 이름 확인: 이 작업이 만들 수 있는 이름이면 그 이름, 아니면 undefined (새 이름으로 처음부터) */
function resumeName(base, wanted, numbered) {
  const w = safeName(String(wanted || ""));
  if (w === base) return w;
  if (numbered && new RegExp(`^${escapeRe(base)} \\(\\d+\\)$`).test(w)) return w;
  return undefined;
}

/** 브라우저를 다시 켜서 멈춘 유튜브 작업을 목록에서 지울 때, 받다 만 조각 파일(.part 등)을 지운다 */
function discardPartial({ base, target, subfolder = DEFAULT_SUBFOLDER }) {
  let dir;
  if (target) {
    if (!chosenTarget(target)) throw new Error("저장 창에서 고른 위치가 아닙니다.");
    dir = path.dirname(path.resolve(String(target)));
  } else dir = path.join(downloadsDir(), safeSub(subfolder));
  const b = safeName(String(base || ""));
  if (!b) throw new Error("이름이 없습니다.");
  cleanupPartial(dir, b);
  return true;
}

// ---------- AI(MCP) 연결 ----------
const mcpPipe = createMcpPipe({ send, log, version: VERSION });

log("start", VERSION, tools);
// 받는 중이거나 저장 창을 띄운 동안에는 yt-dlp를 바꾸지 않는다
scheduleYtdlpUpdate({ isBusy: () => jobs.size > 0 || picking, log });
