// 컴패니언 단독 시험: 네이티브 메시징 형식으로 host.mjs와 대화한다.
// 사용: node companion/test-host.mjs [유튜브 URL]
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const url = process.argv[2] || "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const host = spawn(process.execPath, [path.join(dir, "host.mjs")], { stdio: ["pipe", "pipe", "inherit"] });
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
console.log("ping", JSON.stringify(ping.result));
const info = await req("info", { url });
console.log("info", info.ok, JSON.stringify(info.result ?? info.error));
const d = await req("download", { jobId: "t1", url, height: 240, subfolder: "VidKeep-test", filename: "시험 영상: 동물원" });
console.log("download start", JSON.stringify(d));
const r = await waitEv("t1");
console.log("progress events", events.filter((e) => e.jobId === "t1" && e.ev === "progress").length, "last", JSON.stringify(events.filter((e) => e.ev === "progress").pop()));
console.log("result", JSON.stringify(r));
const a = await req("download", { jobId: "t2", url, audioOnly: true, subfolder: "VidKeep-test", filename: "시험 음성" });
console.log("audio", JSON.stringify(await waitEv("t2")));
// 취소 시험 (긴 영상)
const c = await req("download", { jobId: "t3", url: "https://www.youtube.com/watch?v=aqz-KE-bpKQ", height: 1080, subfolder: "VidKeep-test", filename: "취소 시험" });
await new Promise((r) => setTimeout(r, 8000));
await req("cancel", { jobId: "t3" });
console.log("cancel", JSON.stringify(await waitEv("t3")));
const bad = await req("info", { url: "https://evil.example/x" });
console.log("bad url", bad.ok, bad.error);
const badOpen = await req("open", { path: "C:\\Windows\\System32\\calc.exe" });
console.log("bad open", badOpen.ok, badOpen.error);
console.log("folder", fs.existsSync(ping.result.downloads + "\\VidKeep-test") ? fs.readdirSync(ping.result.downloads + "\\VidKeep-test") : []);
host.stdin.end();
