// 컴패니언 단독 시험: 네이티브 메시징 형식으로 host.mjs와 대화한다 (유튜브 정보·받기·음성만·취소, 잘못된 요청 거부).
// 사용: node companion/test-host.mjs [유튜브 URL]
// 다운로드 폴더와 기록 폴더는 임시 폴더를 쓰고 끝나면 지운다 (실제 다운로드 폴더를 건드리지 않음).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const url = process.argv[2] || "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vk-host-"));
const fakeDl = path.join(tmp, "Downloads");
fs.mkdirSync(fakeDl);
const host = spawn(process.execPath, [path.join(dir, "host.mjs")], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, VIDKEEP_DOWNLOADS_DIR: fakeDl, VIDKEEP_STORE_DIR: path.join(tmp, "store"), VIDKEEP_NO_AUTOUPDATE: "1" },
});
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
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
function req(cmd, extra = {}) {
  const id = nid++;
  const body = Buffer.from(JSON.stringify({ id, cmd, ...extra }));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  host.stdin.write(Buffer.concat([head, body]));
  return new Promise((r) => waiters.set(id, r));
}
const waitEv = async (jobId, ms = 180000) => {
  const t0 = Date.now();
  for (;;) {
    const e = events.find((x) => x.jobId === jobId && (x.ev === "done" || x.ev === "failed"));
    if (e) return e;
    if (Date.now() - t0 > ms) throw new Error("시간 초과");
    await new Promise((r) => setTimeout(r, 300));
  }
};

const ping = await req("ping");
check(ping.ok && ping.result.downloads === fakeDl, "ping (시험용 다운로드 폴더 사용)", JSON.stringify(ping.result));
const info = await req("info", { url });
check(info.ok && info.result.heights?.length > 0, "info: 화질 목록", JSON.stringify(info.result ?? info.error).slice(0, 200));
// 유튜브 밖의 지원 사이트(sites.mjs)도 yt-dlp로 정보를 가져온다. 목록에 없는 주소는 yt-dlp에 넘기지 않는다
const dm = await req("info", { url: "https://www.dailymotion.com/video/x5kesuj" });
check(dm.ok && !!dm.result.title, "info: Dailymotion (유튜브 밖 지원 사이트)", JSON.stringify(dm.result ?? dm.error).slice(0, 200));
const notSite = await req("info", { url: "https://example.com/watch/video.mp4" });
check(!notSite.ok && /영상 주소가 아닙니다/.test(notSite.error), "info 거부: 지원 사이트가 아닌 주소", notSite.error);
const d = await req("download", { jobId: "t1", url, height: 240, subfolder: "VidKeep-test", filename: "시험 영상: 동물원" });
const r = await waitEv("t1");
const progress = events.filter((e) => e.jobId === "t1" && e.ev === "progress").length;
check(d.ok && r.ev === "done" && fs.existsSync(r.path) && r.path.startsWith(fakeDl), "영상 받기 (이름의 : 는 _ 로)", `${r.path ?? r.error} · 진행 이벤트 ${progress}개`);
await req("download", { jobId: "t2", url, audioOnly: true, subfolder: "VidKeep-test", filename: "시험 음성" });
const a = await waitEv("t2");
check(a.ev === "done" && /\.m4a$/i.test(a.path ?? ""), "음성만 받기 (M4A)", a.path ?? a.error);
await req("download", { jobId: "t2m", url, audioOnly: true, audioFormat: "mp3", subfolder: "VidKeep-test", filename: "시험 음성 MP3" });
const am = await waitEv("t2m");
check(am.ev === "done" && /\.mp3$/i.test(am.path ?? ""), "음성만 받기 (MP3, yt-dlp가 ffmpeg로 바꿈)", am.path ?? am.error);
// 브라우저가 받은 M4A를 MP3로 바꾸기 (다운로드 폴더 안 파일만)
if (a.path) {
  const c = await req("toMp3", { path: a.path });
  check(c.ok && /\.mp3$/i.test(c.result?.path ?? "") && !fs.existsSync(a.path), "toMp3: M4A → MP3, 원본 지움", JSON.stringify(c.result ?? c.error));
}
const badMp3 = await req("toMp3", { path: "C:\\Windows\\win.ini" });
check(!badMp3.ok, "toMp3 거부: 다운로드 폴더 밖 파일", badMp3.error);
// 취소 시험 (긴 영상)
await req("download", { jobId: "t3", url: "https://www.youtube.com/watch?v=aqz-KE-bpKQ", height: 1080, subfolder: "VidKeep-test", filename: "취소 시험" });
await new Promise((r) => setTimeout(r, 8000));
await req("cancel", { jobId: "t3" });
const c = await waitEv("t3");
const left = fs.readdirSync(path.join(fakeDl, "VidKeep-test")).filter((f) => f.startsWith("취소 시험"));
check(c.ev === "failed" && c.error === "canceled" && left.length === 0, "취소: 받던 조각 파일을 지움", left.join(", "));
const bad = await req("info", { url: "https://evil.example/x" });
check(!bad.ok, "유튜브가 아닌 주소 거부", bad.error);
const badOpen = await req("open", { path: "C:\\Windows\\System32\\calc.exe" });
check(!badOpen.ok, "다운로드 폴더 밖 실행 파일 열기 거부", badOpen.error);
host.stdin.end();
await new Promise((r) => setTimeout(r, 500));
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
console.log(fails ? `실패 ${fails}개` : "모두 통과");
process.exitCode = fails ? 1 : 0;
