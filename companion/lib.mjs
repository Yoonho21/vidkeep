// 컴패니언(host.mjs)과 MCP 서버(mcp.mjs)가 함께 쓰는 도구: yt-dlp 찾기·실행, 파일 이름·폴더 처리
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 시험용: 지정한 절대 경로를 쓴다 (실제 기록·다운로드 폴더를 건드리지 않게) */
const testDirEnv = (name) => (process.env[name] && path.isAbsolute(process.env[name]) ? path.resolve(process.env[name]) : undefined);

export const STORE_DIR = testDirEnv("VIDKEEP_STORE_DIR") ?? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "VidKeep");

/** 확장 설정의 하위 폴더 기본값 (src/shared/types.ts의 DEFAULT_SETTINGS.subfolder와 같게, 단위 시험이 확인) */
export const DEFAULT_SUBFOLDER = "VidKeep";
/** 확장 숫자 설정의 범위 [최소, 최대] (src/shared/types.ts의 SETTING_LIMITS와 같게, 단위 시험이 확인) */
export const SETTING_LIMITS = {
  maxConcurrent: [1, 8],
  segmentConcurrency: [1, 12],
  minSizeKB: [0, 100_000],
};

// ---------- 도구 찾기 ----------
export function findExe(name) {
  const cands = [];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) if (dir) cands.push(path.join(dir, name + ".exe"), path.join(dir, name));
  const la = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  cands.push(path.join(la, "Microsoft", "WinGet", "Links", name + ".exe"));
  const pk = path.join(la, "Microsoft", "WinGet", "Packages");
  try {
    for (const d of fs.readdirSync(pk)) {
      const base = path.join(pk, d);
      cands.push(path.join(base, name + ".exe"));
      try {
        for (const sub of fs.readdirSync(base)) cands.push(path.join(base, sub, "bin", name + ".exe"));
      } catch {}
    }
  } catch {}
  return cands.find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}
export const tools = { ytdlp: findExe("yt-dlp"), ffmpeg: findExe("ffmpeg"), deno: findExe("deno") };
// yt-dlp가 deno(유튜브 인증 문제 풀이)와 ffmpeg(병합)를 찾을 수 있게 PATH 앞에 둔다
export const childEnv = {
  ...process.env,
  PYTHONIOENCODING: "utf-8",
  PATH: [tools.deno, tools.ffmpeg].filter(Boolean).map((p) => path.dirname(p)).concat(process.env.PATH || "").join(path.delimiter),
};

export function ytdlpVersion() {
  if (!tools.ytdlp) return undefined;
  try {
    return execFileSync(tools.ytdlp, ["--version"], { encoding: "utf8", env: childEnv, windowsHide: true }).trim();
  } catch {
    return undefined;
  }
}

export function downloadsDir() {
  const forced = testDirEnv("VIDKEEP_DOWNLOADS_DIR");
  if (forced) return forced;
  try {
    const out = execFileSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders", "/v", "{374DE290-123F-4565-9164-39C4925E467B}"], { encoding: "utf8" });
    const m = out.match(/REG_SZ\s+(.+)\s*$/m);
    if (m && fs.existsSync(m[1].trim())) return m[1].trim();
  } catch {}
  return path.join(os.homedir(), "Downloads");
}

// ---------- 이름·폴더 ----------
export function safeName(s) {
  return (
    String(s || "video")
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[. ]+$/, "")
      .slice(0, 120) || "video"
  );
}
export function safeSub(s) {
  return String(s || "")
    .split(/[\\/]+/)
    .map((p) => safeName(p))
    .filter((p) => p && p !== "." && p !== "..")
    .join(path.sep);
}
/**
 * 폴더가 없을 때만 만든다. exFAT 등 일부 드라이브는 이미 있는 드라이브 루트(예: Y:\)에
 * mkdirSync(recursive)를 부르면 EPERM을 던지므로, 있으면 건드리지 않는다.
 */
export function ensureDir(dir) {
  try {
    if (fs.statSync(dir).isDirectory()) return;
  } catch {}
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    // 경합 등으로 그사이 생겼으면 괜찮다
    try {
      if (fs.statSync(dir).isDirectory()) return;
    } catch {}
    throw e;
  }
}
/** 같은 이름(확장자 무관)이 있으면 " (2)", " (3)"… 을 붙인 이름을 돌려준다 */
export function freeBase(dir, base) {
  let names = [];
  try {
    names = fs.readdirSync(dir).map((f) => f.toLowerCase());
  } catch {}
  const taken = (b) => names.some((f) => f.startsWith(b.toLowerCase() + "."));
  if (!taken(base)) return base;
  for (let n = 2; ; n++) if (!taken(`${base} (${n})`)) return `${base} (${n})`;
}

// ---------- 안전 확인 ----------
/** 기록용: 주소의 ? # 뒤(임시 접근 토큰 등)를 가린다 */
export function redactUrls(s) {
  return String(s).replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"']*/gi, "$1?…");
}

/** VidKeep이 만들거나 옮기는 영상·음성 형식 (확장 프로그램의 MEDIA_EXTS와 같게 유지) */
export const MEDIA_EXTS = new Set(["mp4", "m4v", "webm", "mkv", "mov", "flv", "m4a", "mp3", "ogg", "oga", "ogv", "opus", "wav", "flac", "3gp", "avi", "aac", "ts", "mts", "m2ts"]);
/** 확장자(점 없이)가 영상·음성 형식인가 */
export function isMediaExt(ext) {
  return MEDIA_EXTS.has(String(ext || "").replace(/^\./, "").toLowerCase());
}
/** 기본 앱으로 열거나 저장해도 되는 파일인가: 영상·음성 형식만 (실행 파일·스크립트는 거부) */
export function isOpenableMedia(p) {
  return isMediaExt(path.extname(String(p)));
}

/**
 * AI가 고른 저장 폴더를 확인한다. 사용자 폴더 아래나 C: 이외의 드라이브만 허용하고,
 * Windows·Program Files·시작프로그램·AppData처럼 프로그램이 읽어 실행하는 곳은 막는다.
 * 통과하면 정규화한 절대 경로를, 아니면 오류를 던진다.
 */
export function checkOutFolder(folder) {
  const raw = String(folder || "");
  if (!path.isAbsolute(raw) || raw.startsWith("\\\\")) throw new Error("folder는 이 PC의 절대 경로여야 합니다 (예: D:\\Videos).");
  const dir = path.resolve(raw);
  const low = dir.toLowerCase() + path.sep;
  const under = (base) => !!base && low.startsWith(path.resolve(base).toLowerCase() + path.sep);
  const sysDrive = (process.env.SystemDrive || "C:").toLowerCase();
  const home = os.homedir();
  // 사용자 임시 폴더(%TEMP%) 아래는 자동 실행되는 곳이 아니므로 허용한다 (AppData 안이지만 예외)
  if (under(os.tmpdir())) return dir;
  const blocked = [
    process.env.SystemRoot || "C:\\Windows",
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.ProgramData,
    process.env.APPDATA,
    process.env.LOCALAPPDATA,
    path.join(home, "AppData"),
  ];
  if (blocked.some(under) || /\\start menu\\programs\\startup\\/i.test(low)) throw new Error(`이 폴더에는 저장할 수 없습니다: ${dir} (시스템·프로그램 폴더)`);
  const onSysDrive = low.startsWith(sysDrive + "\\");
  if (onSysDrive && !under(home)) throw new Error(`C 드라이브에서는 사용자 폴더(${home}) 아래에만 저장할 수 있습니다.`);
  return dir;
}

// ---------- yt-dlp 실행 ----------
export function runYtdlp(args, { onLine, detached = false } = {}) {
  if (!tools.ytdlp) throw new Error("yt-dlp를 찾을 수 없습니다. 'winget install yt-dlp.yt-dlp'로 설치하세요.");
  // --ignore-config: 저장 폴더(-P)나 현재 폴더에 놓인 yt-dlp.conf를 읽지 않는다.
  // 그 파일에 --exec 같은 옵션이 있으면 받는 순간 다른 프로그램이 실행될 수 있기 때문 (VidKeep은 필요한 옵션을 모두 직접 준다)
  const proc = spawn(tools.ytdlp, ["--ignore-config", "--encoding", "utf-8", ...args], { env: childEnv, windowsHide: true, detached });
  let out = "";
  let err = "";
  let partial = "";
  proc.stdout.on("data", (d) => {
    const s = d.toString("utf8");
    out += s;
    if (onLine) {
      partial += s;
      const lines = partial.split(/\r?\n/);
      partial = lines.pop();
      lines.forEach(onLine);
    }
  });
  proc.stderr.on("data", (d) => (err += d.toString("utf8")));
  const done = new Promise((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (partial && onLine) onLine(partial);
      if (code === 0) resolve(out);
      else reject(new Error(lastError(err) || `yt-dlp 종료 코드 ${code}`));
    });
  });
  return { proc, done };
}
export function lastError(err) {
  const lines = err.split(/\r?\n/).filter((l) => /ERROR|error/i.test(l));
  return (lines.pop() || err.trim().split(/\r?\n/).pop() || "").replace(/^ERROR:\s*/, "").slice(0, 400);
}
export function killTree(pid) {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  } catch {}
}

/**
 * 받기 인자. outDir 폴더에 base.<확장자>로 저장한다.
 * height: 이 해상도 이하에서 가장 큰 것, audioOnly: 음성만(M4A 우선), container: mp4|mkv
 */
export function downloadArgs({ outDir, base, template, height, audioOnly, audioFormat, container = "mp4", overwrite = false, playlist = false, cookiesFromBrowser }) {
  // template: yt-dlp 이름 템플릿(예: "%(title)s"). 없으면 base를 글자 그대로 쓴다
  const name = template ?? base.replace(/%/g, "%%");
  const args = [
    playlist ? "--yes-playlist" : "--no-playlist",
    "--no-warnings",
    "--newline",
    "--progress",
    "--no-mtime",
    "--windows-filenames",
    overwrite ? "--force-overwrites" : "--no-overwrites",
    "--progress-template",
    "download:VKP %(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(info.format_id)s",
    "--print",
    "after_move:VKFILE %(filepath)s",
    "-P",
    outDir,
    "-o",
    `${name}.%(ext)s`,
    // 속도: 유튜브는 한 번에 큰 범위를 요청하면 느리게 보내므로 10MB씩 끊어 요청하고,
    // 조각으로 나뉜 형식(HLS/DASH)은 조각 4개를 동시에 받는다
    "--http-chunk-size",
    "10M",
    "--concurrent-fragments",
    "4",
  ];
  if (template) args.push("--trim-filenames", "180");
  if (tools.ffmpeg) args.push("--ffmpeg-location", path.dirname(tools.ffmpeg));
  if (cookiesFromBrowser) args.push("--cookies-from-browser", String(cookiesFromBrowser));
  // 음성만 · MP3: 가장 좋은 음성을 받아 ffmpeg로 MP3(VBR 약 190kbps)로 바꾼다
  if (audioOnly && audioFormat === "mp3") args.push("-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "2");
  else if (audioOnly) args.push("-f", "ba[ext=m4a]/ba/b");
  else {
    const h = Number(height) > 0 ? Math.round(Number(height)) : 0;
    args.push("-f", "bv*+ba/b");
    // 고른 해상도 이하에서 가장 큰 것, 같은 해상도면 MP4 호환 코덱(H.264+AAC)을 우선
    args.push("-S", (h ? `res:${h},` : "") + (container === "mp4" ? "vcodec:h264,acodec:aac" : "res"));
    args.push("--merge-output-format", container === "mkv" ? "mkv" : "mp4");
  }
  return args;
}

/**
 * yt-dlp 진행 줄을 모아 전체 진행 상황으로 만든다 (영상·음성을 따로 받으면 형식별로 합산).
 * 반환하는 함수에 줄을 넣으면, 진행 줄이면 {bytes, total, speed, finished}, 저장 경로 줄이면 {file}을 돌려준다.
 */
export function progressTracker() {
  const parts = new Map(); // format_id → {done, total}
  const num = (s) => (s && s !== "NA" && s !== "None" ? Number(s) : undefined);
  return (line) => {
    if (line.startsWith("VKFILE ")) return { file: line.slice(7).trim() };
    if (!line.startsWith("VKP ")) return undefined;
    const [status, dl, total, est, speed, fid] = line.slice(4).split("|");
    parts.set(fid, { done: num(dl) ?? 0, total: num(total) ?? num(est) });
    let bytes = 0;
    let all = 0;
    let known = true;
    for (const p of parts.values()) {
      bytes += p.done;
      if (p.total) all += p.total;
      else known = false;
    }
    return { bytes, total: known && all ? all : undefined, speed: num(speed), finished: status === "finished", parts: parts.size };
  };
}

export function cleanupPartial(dir, base) {
  try {
    for (const f of fs.readdirSync(dir)) {
      // "이름." 으로 시작하는 것만 (이름이 겹치는 "이름 (2)" 작업의 조각은 건드리지 않음)
      if (!f.toLowerCase().startsWith(`${base}.`.toLowerCase())) continue;
      if (/\.(part|ytdl)$/i.test(f) || /\.part-Frag\d+/i.test(f) || /\.f\d+\.\w+(\.part)?$/i.test(f)) fs.rmSync(path.join(dir, f), { force: true });
    }
  } catch {}
}

// ---------- yt-dlp 자동 업데이트 ----------
// 유튜브가 바뀌면 오래된 yt-dlp는 금방 막히므로, 하루 한 번 받는 작업이 없을 때 조용히 최신으로 올린다.
// 먼저 yt-dlp 자체 업데이트(-U)를 쓰고, 안 되면(winget 관리 등) winget으로 올린다. 실패하면 지금 버전을 그대로 쓴다.
export const YTDLP_UPDATE_FILE = path.join(STORE_DIR, "ytdlp-update.json");
const UPDATE_EVERY = 24 * 3600e3;
const UPDATE_RETRY = 6 * 3600e3;

function readUpdateState() {
  try {
    return JSON.parse(fs.readFileSync(YTDLP_UPDATE_FILE, "utf8"));
  } catch {
    return {};
  }
}
function writeUpdateState(s) {
  try {
    ensureDir(STORE_DIR);
    fs.writeFileSync(YTDLP_UPDATE_FILE, JSON.stringify(s, null, 2));
  } catch {}
}
/** 마지막 확인 뒤 하루(실패했으면 6시간)가 지났는가 */
export function ytdlpUpdateDue(now = Date.now()) {
  const s = readUpdateState();
  if (!s.at) return true;
  return now - s.at >= (s.ok === false ? UPDATE_RETRY : UPDATE_EVERY);
}

/** winget 종료 코드가 성공 또는 "올릴 새 버전 없음/이미 설치됨"인가 */
export function wingetOk(code) {
  const u = code >>> 0;
  // 0x8A15002B: 적용할 업데이트 없음, 0x8A150061: 이미 설치됨
  return code === 0 || u === 0x8a15002b || u === 0x8a150061;
}

export function runQuiet(exe, args, timeout = 300000) {
  return new Promise((resolve) => {
    let out = "";
    let p;
    try {
      p = spawn(exe, args, { env: childEnv, windowsHide: true });
    } catch (e) {
      return resolve({ code: -1, out: String(e?.message ?? e) });
    }
    const timer = setTimeout(() => killTree(p.pid), timeout);
    p.stdout.on("data", (d) => (out += d.toString("utf8")));
    p.stderr.on("data", (d) => (out += d.toString("utf8")));
    p.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out: out + String(e?.message ?? e) });
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

let updating;
/** yt-dlp를 최신으로 올린다. 반환: {ok, before, after, method, error} */
export function updateYtdlp() {
  if (updating) return updating;
  updating = (async () => {
    if (!tools.ytdlp) return { ok: false, error: "yt-dlp가 없습니다." };
    const before = ytdlpVersion();
    // 다른 프로세스(컴패니언·MCP 서버)가 동시에 올리지 않도록 시작 시각을 먼저 적는다
    writeUpdateState({ ...readUpdateState(), at: Date.now(), ok: undefined });
    let method = "self";
    let r = await runQuiet(tools.ytdlp, ["-U"]);
    let ok = r.code === 0 && !/ERROR/i.test(r.out);
    if (!ok) {
      // winget은 앱 실행 별칭이라 경로로 찾지 않고 이름으로 실행한다 (없으면 code -1)
      const w = await runQuiet("winget", ["upgrade", "--id", "yt-dlp.yt-dlp", "-e", "--silent", "--disable-interactivity", "--accept-source-agreements", "--accept-package-agreements"]);
      if (w.code !== -1) {
        method = "winget";
        r = w;
        ok = wingetOk(w.code);
      }
    }
    const after = ytdlpVersion();
    const res = { ok, before, after, method, error: ok ? undefined : lastError(r.out) || `종료 코드 ${r.code}` };
    writeUpdateState({ at: Date.now(), ok, version: after, method, error: res.error });
    return res;
  })().finally(() => (updating = undefined));
  return updating;
}

/**
 * 주기적으로 업데이트할 때가 됐는지 보고, isBusy()가 false일 때만 올린다.
 * firstDelay 뒤 첫 확인, 이후 한 시간마다 확인한다. 끄려면 VIDKEEP_NO_AUTOUPDATE=1.
 */
export function scheduleYtdlpUpdate({ isBusy = () => false, log = () => {}, firstDelay = 60000 } = {}) {
  if (process.env.VIDKEEP_NO_AUTOUPDATE === "1" || !tools.ytdlp) return;
  const tick = async () => {
    if (isBusy() || !ytdlpUpdateDue()) return;
    const r = await updateYtdlp();
    log("ytdlp-update", r);
  };
  setTimeout(tick, firstDelay).unref?.();
  setInterval(tick, 3600e3).unref?.();
}

// ---------- AI(MCP) 연결 ----------
/** 컴패니언이 여는 로컬 통로 이름 (현재 사용자 전용) */
export function mcpPipeName() {
  const user = safeName(os.userInfo().username || "user").replace(/[^a-z0-9_-]/gi, "_");
  return `\\\\.\\pipe\\vidkeep-mcp-${user}`;
}
export const MCP_TOKEN_FILE = path.join(STORE_DIR, "mcp-token");

/** 브라우저가 컴패니언에 보내는 메시지의 최대 크기 (Chrome 문서: 64 MiB). 이보다 크다고 하면 그 메시지를 버린다 */
export const NATIVE_MESSAGE_MAX = 64 * 1024 * 1024;

/**
 * 네이티브 메시징 입력 읽기: [4바이트 길이(LE)][UTF-8 JSON]이 이어서 온다.
 * 길이를 알면 그 크기의 버퍼를 한 번 만들고, 들어오는 조각을 그 자리에 바로 복사한다.
 * (조각마다 버퍼 전체를 다시 이어 붙이면 큰 메시지에서 복사량이 크기의 제곱으로 는다)
 * onMessage: 메시지 본문(문자열)을 받는다. 돌려주는 함수에 stdin 조각을 넘긴다.
 */
export function createNativeReader(onMessage, max = NATIVE_MESSAGE_MAX) {
  const head = Buffer.alloc(4);
  let headFill = 0;
  /** 채우는 중인 본문 (null: 길이 머리를 기다리는 중) */
  let body = null;
  let bodyFill = 0;
  /** 너무 커서 버리는 중인 남은 바이트 수 */
  let skip = 0;
  return (chunk) => {
    let i = 0;
    while (i < chunk.length) {
      if (skip) {
        const k = Math.min(skip, chunk.length - i);
        skip -= k;
        i += k;
        continue;
      }
      if (!body) {
        const k = Math.min(4 - headFill, chunk.length - i);
        chunk.copy(head, headFill, i, i + k);
        headFill += k;
        i += k;
        if (headFill < 4) return;
        headFill = 0;
        const len = head.readUInt32LE(0);
        if (len > max) {
          skip = len;
          continue;
        }
        body = Buffer.allocUnsafe(len);
        bodyFill = 0;
      }
      const k = Math.min(body.length - bodyFill, chunk.length - i);
      chunk.copy(body, bodyFill, i, i + k);
      bodyFill += k;
      i += k;
      if (bodyFill === body.length) {
        const done = body;
        body = null;
        onMessage(done.toString("utf8"));
      }
    }
  };
}
