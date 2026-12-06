// yt-dlp 라이브 녹화기: 컴패니언(host.mjs)이 브라우저와 따로 띄우는 프로세스.
// 브라우저를 닫아 컴패니언이 끝나도 녹화는 계속되고, 방송이 끝나거나 "녹화 끝내기"를 누르면 MP4로 정리한다.
//
// 사용: node recorder.mjs <작업 파일 경로>  (작업 파일은 host.mjs가 %LOCALAPPDATA%\VidKeep\rec\에 만든다)
//  - <id>.job.json   : 받을 주소·저장 위치·도구 경로
//  - <id>.status.json: 이 녹화기가 쓰는 상태 {state: recording|finishing|done|failed, path, bytes, error}
//  - <id>.stop       : 있으면 녹화를 끝내고 지금까지 받은 것을 저장한다
//  - <id>.cancel     : 있으면 녹화를 멈추고 받은 파일을 지운다
//
// 녹화 중에는 MPEG-TS(.ts)로 바로 쓴다: 녹화기가 갑자기 꺼져도(PC 종료 등) 그때까지 받은 부분은 재생된다.
// 끝나면 ffmpeg로 다시 압축하지 않고(-c copy) MP4로 옮겨 담고 .ts는 지운다. 옮겨 담지 못하면 .ts를 그대로 둔다.
//
// 다시 접속: 인터넷이 잠깐 끊기는 등으로 yt-dlp가 도중에 끝나면, 방송이 아직 하고 있는 동안 다시 접속해 다음 파일(.2.ts, .3.ts …)에 이어 녹화한다.
// 방송이 끝났다고 나오거나 3분 동안 다시 받지 못하면 녹화를 마치고, 받은 파일들을 순서대로 이어 한 MP4로 만든다.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const jobFile = process.argv[2];
const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
const dir = path.dirname(jobFile);
const file = (ext) => path.join(dir, `${job.id}.${ext}`);
const status = { state: "recording", pid: process.pid, startedAt: Date.now(), bytes: 0 };
const writeStatus = () => {
  status.updatedAt = Date.now();
  try {
    fs.writeFileSync(file("status.json.tmp"), JSON.stringify(status));
    fs.renameSync(file("status.json.tmp"), file("status.json"));
  } catch {}
};
const size = (p) => {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
};
const killTree = (pid) => {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  } catch {}
};

if (job.path) process.env.PATH = job.path;
const h = Number(job.height) > 0 ? Math.round(Number(job.height)) : 0;
// 라이브는 보통 영상+음성이 한 형식에 들어 있다. 고른 해상도 이하에서 가장 좋은 것
const fmt = h ? `b[height<=${h}]/bv*[height<=${h}]+ba/b` : "b/bv*+ba";
const baseArgs = ["--ignore-config", "--encoding", "utf-8", "--no-warnings", "--no-playlist", "--no-part", "--hls-use-mpegts", "--downloader", "ffmpeg", "-f", fmt];
if (job.ffmpeg) {
  baseArgs.push("--ffmpeg-location", path.dirname(job.ffmpeg));
  // 치지직처럼 조각 파일 확장자가 .m4v인데 내용은 다른 형식이면 ffmpeg(7.1 이상)가 거부한다. 지원하는 ffmpeg면 그 검사를 끈다
  try {
    const help = execFileSync(job.ffmpeg, ["-hide_banner", "-h", "demuxer=hls"], { windowsHide: true, encoding: "utf8", timeout: 10000 });
    if (/extension_picky/.test(help)) baseArgs.push("--downloader-args", "ffmpeg_i:-extension_picky 0");
  } catch {}
}
// 목록에 없는 사이트(자동 확인)는 범용 처리기(generic)를 쓰지 않는다: 사이트 전용 처리기가 있는 주소만 받는다
if (job.auto) baseArgs.push("--ies", "default,-generic");

/** 다시 접속할 때 방송이 끝났는지 알려 주는 yt-dlp 문구 */
const ENDED = /not currently live|is offline|has ended|stream (is )?over|not live|is not (currently )?(a )?live|live event (will begin|has ended)|does not pass filter|offline|방송.*종료/i;
const RETRY_FOR = Number(process.env.VIDKEEP_REC_RETRY_MS) || 3 * 60_000;
// 멈춤 감지: 접속한 뒤 이만큼 아무것도 받지 못하면 그 접속을 끊는다 (처음 접속 25초, 녹화 중 60초).
// 접속이 막힌 방송(로그인 필요 등)에서 yt-dlp가 0바이트로 계속 붙잡고 있는 것을 막는다
const STALL_FIRST = 25_000;
const STALL_MID = 60_000;
let stalled = false;
let grew = { at: Date.now(), bytes: 0 };

/** 녹화 파일들: 1번은 이름.ts, 다시 접속한 것은 이름.2.ts, 이름.3.ts … */
const tsFiles = [];
const tsOf = (n) => path.join(job.outDir, n === 1 ? `${job.base}.ts` : `${job.base}.${n}.ts`);
const totalBytes = () => tsFiles.reduce((a, f) => a + size(f), 0);
let stopping = "";
let proc = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

writeStatus();
const timer = setInterval(() => {
  status.bytes = totalBytes();
  if (status.bytes !== grew.bytes) grew = { at: Date.now(), bytes: status.bytes };
  else if (!stopping && proc && proc.exitCode === null && Date.now() - grew.at > (status.bytes < 1024 ? STALL_FIRST : STALL_MID)) {
    stalled = true;
    killTree(proc.pid);
  }
  if (!stopping && fs.existsSync(file("cancel"))) stopping = "cancel";
  else if (!stopping && fs.existsSync(file("stop"))) stopping = "stop";
  if (stopping && proc && proc.exitCode === null) killTree(proc.pid);
  writeStatus();
}, 1000);

/** yt-dlp를 한 번 돌린다. {bytes: 이번에 받은 양, err: 오류 문구, ended: 방송이 끝났다고 나옴} */
function attempt(n, retry) {
  const out = tsOf(n);
  tsFiles.push(out);
  const args = [...baseArgs];
  // 다시 접속할 때는 생방송이 아닌 것(지난 방송 다시보기 등)을 받지 않는다
  if (retry) args.push("--match-filters", "live_status!=?was_live & live_status!=?not_live & live_status!=?post_live");
  args.push("-o", out.replace(/%/g, "%%"), "--", job.url);
  stalled = false;
  grew = { at: Date.now(), bytes: totalBytes() };
  return new Promise((resolve) => {
    let err = "";
    let said = "";
    try {
      proc = spawn(job.ytdlp, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return resolve({ bytes: 0, err: String(e?.message ?? e), ended: false, spawnFailed: true });
    }
    proc.stdout.on("data", (d) => (said = (said + d.toString("utf8")).slice(-4000)));
    proc.stderr.on("data", (d) => (err = (err + d.toString("utf8")).slice(-8000)));
    proc.on("error", (e) => resolve({ bytes: 0, err: String(e?.message ?? e), ended: false, spawnFailed: true }));
    proc.on("close", () => {
      const bytes = size(out);
      if (bytes < 1024) {
        fs.rmSync(out, { force: true });
        tsFiles.pop();
      }
      const last = err.split(/\r?\n/).filter((l) => /ERROR/.test(l)).pop() || err.trim().split(/\r?\n/).pop() || "";
      const why = stalled && bytes < 1024 ? `${Math.round(STALL_FIRST / 1000)}초 동안 받은 내용이 없습니다 (로그인이 필요하거나 접속이 막힌 방송일 수 있습니다).` : "";
      resolve({ bytes, err: why || last.replace(/^ERROR:\s*/, "").slice(0, 400), ended: ENDED.test(err + "\n" + said) });
    });
  });
}

let n = 1;
let firstErr = "";
let lastData = Date.now();
let reconnects = 0;
for (;;) {
  const r = await attempt(n, n > 1 || reconnects > 0);
  if (r.bytes >= 1024) {
    lastData = Date.now();
    n++;
  }
  if (!firstErr && r.err) firstErr = r.err;
  if (stopping || r.spawnFailed) break;
  // 처음부터 아무것도 받지 못했으면 다시 해 봐도 같다 (주소 오류, 로그인 필요 등)
  if (!tsFiles.length) break;
  if (r.ended) break;
  if (Date.now() - lastData > RETRY_FOR) break;
  // 방송이 아직 하고 있을 수 있다: 잠시 기다렸다가 다시 접속한다
  reconnects++;
  status.reconnects = reconnects;
  writeStatus();
  for (let i = 0; i < 10 && !stopping; i++) await sleep(500);
  if (stopping) break;
}
clearInterval(timer);
await finishUp();

async function finishUp() {
  status.bytes = totalBytes();
  if (stopping === "cancel") {
    for (const f of tsFiles) fs.rmSync(f, { force: true });
    Object.assign(status, { state: "failed", error: "canceled" });
    return finish();
  }
  if (!tsFiles.length) {
    Object.assign(status, { state: "failed", error: firstErr || "녹화한 내용이 없습니다." });
    return finish();
  }
  status.state = "finishing";
  writeStatus();
  // .ts → MP4 (음성만이면 M4A). 다시 압축하지 않는다. 다시 접속해 여러 파일이면 순서대로 이어 붙인다
  const out = path.join(job.outDir, `${job.base}.${job.audioOnly ? "m4a" : job.container === "mkv" ? "mkv" : "mp4"}`);
  let ok = false;
  let list;
  if (job.ffmpeg) {
    const a = ["-hide_banner", "-loglevel", "error", "-nostdin", job.overwrite ? "-y" : "-n"];
    if (tsFiles.length > 1) {
      list = file("list.txt");
      fs.writeFileSync(list, tsFiles.map((f) => `file '${f.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"));
      a.push("-f", "concat", "-safe", "0", "-i", list);
    } else a.push("-i", tsFiles[0]);
    a.push("-map", "0:v?", "-map", "0:a?", "-c", "copy");
    if (job.audioOnly) a.push("-vn");
    if (!job.audioOnly && job.container !== "mkv") a.push("-movflags", "+faststart");
    a.push(out);
    ok = await new Promise((r) => {
      const p = spawn(job.ffmpeg, a, { windowsHide: true, stdio: "ignore" });
      p.on("error", () => r(false));
      p.on("close", (code) => r(code === 0 && size(out) > 1024));
    });
  }
  if (list) fs.rmSync(list, { force: true });
  const note = reconnects ? `녹화 중 연결이 ${reconnects}번 끊겨 다시 접속했습니다. 끊긴 사이의 몇 초는 빠졌을 수 있습니다.` : undefined;
  if (ok) {
    for (const f of tsFiles) fs.rmSync(f, { force: true });
    Object.assign(status, { state: "done", path: out, bytes: size(out), warning: note });
  } else {
    if (job.ffmpeg) fs.rmSync(out, { force: true });
    Object.assign(status, {
      state: "done",
      path: tsFiles[0],
      bytes: size(tsFiles[0]),
      warning: [`MP4로 옮겨 담지 못해 TS 파일${tsFiles.length > 1 ? ` ${tsFiles.length}개` : ""}로 저장했습니다.`, note].filter(Boolean).join(" "),
    });
  }
  finish();
}

function finish() {
  writeStatus();
  for (const x of ["stop", "cancel"]) fs.rmSync(file(x), { force: true });
  process.exit(0);
}
