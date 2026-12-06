// 컴패니언 yt-dlp 라이브 녹화 시험 (브라우저 없이 네이티브 메시징 형식으로 host.mjs와 대화)
//  1. recStart로 시험 서버의 가짜 라이브를 녹화 시작
//  2. 컴패니언을 끝낸다 (브라우저를 닫은 것과 같음: 입력이 끊김) → 녹화기는 계속 녹화해야 한다
//  3. 새 컴패니언을 띄워 recAttach → recStop → MP4로 저장되어야 한다
//  4. 취소(cancel)하면 받던 파일을 지운다
//  5. probe: 지원하지 않는 사이트 주소는 supported:false
// 사용: node companion/test-rec.mjs
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../test/server.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vk-rec-"));
const fakeDl = path.join(tmp, "Downloads");
const store = path.join(tmp, "store");
fs.mkdirSync(fakeDl);
const server = await startServer(0);
const live = `http://127.0.0.1:${server.address().port}/live/index.m3u8`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};

function startHost() {
  const host = spawn(process.execPath, [path.join(dir, "host.mjs")], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, VIDKEEP_DOWNLOADS_DIR: fakeDl, VIDKEEP_STORE_DIR: store, VIDKEEP_NO_AUTOUPDATE: "1", VIDKEEP_TEST_GENERIC: "1" },
  });
  let buf = Buffer.alloc(0);
  const waiters = new Map();
  const events = [];
  host.stdout.on("data", (c) => {
    buf = Buffer.concat([buf, c]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const m = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
      buf = buf.subarray(4 + len);
      if (m.id != null && waiters.has(m.id)) {
        waiters.get(m.id)(m);
        waiters.delete(m.id);
      } else events.push(m);
    }
  });
  let nid = 1;
  const req = (cmd, extra = {}) => {
    const id = nid++;
    const body = Buffer.from(JSON.stringify({ id, cmd, ...extra }));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length);
    host.stdin.write(Buffer.concat([head, body]));
    return new Promise((r) => waiters.set(id, r));
  };
  const waitEv = async (jobId, ms = 60000) => {
    const t0 = Date.now();
    for (;;) {
      const e = events.find((x) => x.jobId === jobId && (x.ev === "done" || x.ev === "failed"));
      if (e) return e;
      if (Date.now() - t0 > ms) return { ev: "timeout" };
      await sleep(300);
    }
  };
  return { host, req, events, waitEv };
}
const recDir = path.join(store, "rec");
const tsOf = () => fs.readdirSync(path.join(fakeDl, "VidKeep")).filter((f) => f.endsWith(".ts"));
const sizeOf = (f) => fs.statSync(path.join(fakeDl, "VidKeep", f)).size;
const recPids = () => {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(recDir, "r1.status.json"), "utf8"));
    return st.pid;
  } catch {
    return undefined;
  }
};

try {
  // 1. 녹화 시작
  let h = startHost();
  const s = await h.req("recStart", { jobId: "r1", url: live, auto: true, filename: "녹화 시험" });
  check(s.ok, "recStart", JSON.stringify(s.result ?? s.error));
  await sleep(6000);
  const prog = h.events.filter((e) => e.jobId === "r1" && e.ev === "progress").length;
  const ts1 = tsOf();
  check(ts1.length === 1 && sizeOf(ts1[0]) > 0 && prog > 0, "녹화 중: .ts 파일이 커지고 진행 이벤트가 온다", `${ts1.join(",")} 진행 ${prog}개`);

  // 2. 컴패니언 끝내기 (브라우저 닫기와 같음)
  const before = sizeOf(ts1[0]);
  h.host.stdin.end();
  await new Promise((r) => h.host.on("exit", r));
  await sleep(6000);
  const after = sizeOf(ts1[0]);
  check(after > before, "컴패니언이 끝나도 녹화기는 계속 녹화", `${before} → ${after} 바이트, 녹화기 pid ${recPids()}`);

  // 3. 다시 연결해 끝내기
  h = startHost();
  const at = await h.req("recAttach", { jobId: "r1" });
  check(at.ok && at.result.state === "recording", "recAttach: 다시 이어 보기", JSON.stringify(at.result ?? at.error));
  // 2-1. 연결이 끊긴 것처럼 yt-dlp만 강제로 끝낸다 → 녹화기가 다시 접속해 다음 파일에 이어 녹화해야 한다
  const recPid = recPids();
  const kids = execFileSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${recPid}" | Where-Object Name -like 'yt-dlp*').ProcessId`], { encoding: "utf8" })
    .split(/\s+/)
    .filter(Boolean);
  for (const k of kids) execFileSync("taskkill", ["/PID", k, "/T", "/F"], { stdio: "ignore" });
  await sleep(12000);
  const st = JSON.parse(fs.readFileSync(path.join(recDir, "r1.status.json"), "utf8"));
  const parts = tsOf();
  check(kids.length > 0 && st.state === "recording" && st.reconnects >= 1 && parts.length === 2, "연결이 끊겨도 다시 접속해 이어 녹화", `끊은 yt-dlp ${kids.length}개, 상태 ${st.state}, 다시 접속 ${st.reconnects ?? 0}번, 파일 ${parts.join(", ")}`);

  await h.req("recStop", { jobId: "r1" });
  const d = await h.waitEv("r1");
  let dur = NaN;
  try {
    dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", d.path]).toString().trim());
  } catch {}
  check(d.ev === "done" && /\.mp4$/i.test(d.path ?? "") && dur > 15 && tsOf().length === 0 && /다시 접속/.test(d.warning ?? ""), "recStop: 이어 녹화한 파일들을 한 MP4로 저장하고 .ts는 지움", `${d.path ?? d.error} ${dur.toFixed?.(1)}초 | ${d.warning ?? ""}`);
  check(!fs.readdirSync(recDir).some((f) => f.startsWith("r1.")), "녹화 기록 파일 정리", fs.readdirSync(recDir).join(","));

  // 4. 취소
  const s2 = await h.req("recStart", { jobId: "r2", url: live, auto: true, filename: "취소 시험" });
  await sleep(5000);
  await h.req("cancel", { jobId: "r2" });
  const c = await h.waitEv("r2");
  const left = fs.readdirSync(path.join(fakeDl, "VidKeep")).filter((f) => f.startsWith("취소 시험"));
  check(s2.ok && c.ev === "failed" && c.error === "canceled" && left.length === 0, "취소: 받던 파일을 지움", `${c.ev} ${c.error} ${left.join(",")}`);

  // 5. 거부
  const bad = await h.req("recStart", { jobId: "r3", url: "https://example.com/x", filename: "x" });
  check(!bad.ok, "recStart 거부: auto 없이 목록 밖 주소", bad.error);
  h.host.stdin.end();
} finally {
  server.close();
  await sleep(500);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
}
console.log(fails ? `실패 ${fails}개` : "모두 통과");
process.exit(fails ? 1 : 0);
