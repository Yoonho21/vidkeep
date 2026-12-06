// 컴패니언 유튜브 이어받기 시험: 받는 도중 브라우저가 끊기면(컴패니언 종료) 받다 만 .part가 남고,
// 같은 이름(resumeBase)으로 다시 받으면 이어서 받는다. 목록에서 지우면(discardPartial) 조각 파일을 지운다.
// 사용: node companion/test-resume.mjs   (임시 다운로드 폴더를 쓰고 끝나면 지움)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const URL_LONG = "https://www.youtube.com/watch?v=aqz-KE-bpKQ";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vk-ytres-"));
const fakeDl = path.join(tmp, "Downloads");
fs.mkdirSync(fakeDl);
const sub = "VidKeep-resume-test";
const outDir = path.join(fakeDl, sub);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};

function startHost() {
  const host = spawn(process.execPath, [path.join(dir, "host.mjs")], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, VIDKEEP_DOWNLOADS_DIR: fakeDl, VIDKEEP_STORE_DIR: path.join(tmp, "store"), VIDKEEP_NO_AUTOUPDATE: "1" },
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
  /** 브라우저가 꺼진 것처럼 연결을 끊는다 (컴패니언은 yt-dlp를 멈추고 끝난다) */
  const close = () =>
    new Promise((r) => {
      host.once("exit", r);
      host.stdin.end();
    });
  return { req, events, close };
}
const partSize = () => {
  try {
    return fs
      .readdirSync(outDir)
      .filter((f) => /\.part$/i.test(f))
      .reduce((n, f) => n + fs.statSync(path.join(outDir, f)).size, 0);
  } catch {
    return 0;
  }
};
const partFiles = () => {
  try {
    return fs.readdirSync(outDir).filter((f) => /\.(part|ytdl)$|\.part-Frag/i.test(f));
  } catch {
    return [];
  }
};

try {
  // 1) 받다가 끊기 → .part가 남는다
  let h = startHost();
  const d1 = await h.req("download", { jobId: "r1", url: URL_LONG, height: 360, subfolder: sub, filename: "이어받기 시험" });
  check(d1.ok && d1.result?.base === "이어받기 시험", "받기 시작 (저장 이름을 알려 줌)", JSON.stringify(d1.result ?? d1.error));
  for (let i = 0; i < 60 && partSize() < 3 * 1024 * 1024; i++) await sleep(500);
  await h.close();
  await sleep(1000);
  const before = partSize();
  check(before > 1024 * 1024, "브라우저가 끊기면 받다 만 .part 파일이 남음", `${(before / 1048576).toFixed(1)}MB · ${partFiles().join(", ")}`);

  // 2) 같은 이름으로 다시 받으면 이어서 받는다 (yt-dlp 진행 바이트가 받아 둔 양부터 시작)
  h = startHost();
  const d2 = await h.req("download", { jobId: "r2", url: URL_LONG, height: 360, subfolder: sub, filename: "이어받기 시험", resumeBase: "이어받기 시험" });
  check(d2.ok && d2.result?.base === "이어받기 시험", "이어받기: 같은 이름으로 다시 받기", JSON.stringify(d2.result ?? d2.error));
  let first;
  for (let i = 0; i < 80 && !first; i++) {
    first = h.events.find((e) => e.jobId === "r2" && e.ev === "progress" && e.bytes > 0);
    if (!first) await sleep(250);
  }
  check(first && first.bytes >= before * 0.8, "받아 둔 부분부터 이어서 받음", `첫 진행 ${((first?.bytes ?? 0) / 1048576).toFixed(1)}MB / 받아 둔 양 ${(before / 1048576).toFixed(1)}MB`);
  await h.close();
  await sleep(1000);

  // 3) 엉뚱한 이어받기 이름은 받아들이지 않는다 (다른 파일에 이어 쓰기 방지)
  h = startHost();
  const d3 = await h.req("download", { jobId: "r3", url: URL_LONG, height: 144, subfolder: sub, filename: "다른 영상", resumeBase: "..\\..\\밖" });
  check(d3.ok && d3.result?.base === "다른 영상", "이 작업에서 나올 수 없는 이어받기 이름은 무시", JSON.stringify(d3.result ?? d3.error));
  await h.req("cancel", { jobId: "r3" });
  await sleep(1500);

  // 4) 목록에서 지우면 받다 만 조각 파일을 지운다 (다른 이름의 파일은 그대로)
  const keep = path.join(outDir, "이어받기 시험 (2).mp4.part");
  fs.writeFileSync(keep, "x");
  const dp = await h.req("discardPartial", { base: "이어받기 시험", subfolder: sub });
  const left = partFiles();
  check(dp.ok && !left.some((f) => f.startsWith("이어받기 시험.")) && left.includes("이어받기 시험 (2).mp4.part"), "목록에서 지우면 그 작업의 조각 파일만 지움", left.join(", ") || "없음");
  const bad = await h.req("discardPartial", { base: "x", target: "C:\\Windows\\x.mp4" });
  check(!bad.ok, "고르지 않은 위치의 조각 지우기는 거부", bad.error);
  await h.close();
} catch (e) {
  fails++;
  console.log("FAIL  예외:", e?.stack || e);
} finally {
  await sleep(500);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
}
console.log(fails ? `\n실패 ${fails}개` : "\n모두 통과");
process.exitCode = fails ? 1 : 0;
