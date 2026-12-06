// 녹화 복구 시험 (개인용 빌드, Chromium, 등록된 컴패니언 사용)
//  브라우저 녹화(HLS) 중에 브라우저가 꺼지면, 다시 켤 때 그때까지 녹화한 부분을 MP4로 복구해 저장하는지
//  - 브라우저는 확인창 없이 바로 닫는다 (갑자기 꺼진 것과 같음)
//  - 다시 켜면 작업이 "완료"가 되고, 고른 위치에 재생 가능한 파일이 생겨야 한다
//  - 녹화 중에는 녹화 시간(startedAt)이 기록된다
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";
import { checkRegisteredCompanion } from "./companion-check.mjs";
import { openExtension } from "./ext-open.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
checkRegisteredCompanion();
const ext = path.join(root, "dist-personal", "chrome");
const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-recover-"));
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-recover-out-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
const launch = () =>
  chromium.launchPersistentContext(userDir, {
    channel: "chromium",
    headless: true,
    env: { ...process.env, VIDKEEP_TEST_PICK_DIR: outDir },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });

let ctx = await launch();
try {
  let { send } = await openExtension(ctx);
  await send({ type: "ui.setSettings", patch: { saveAs: true } });
  const page = await ctx.newPage();
  await page.goto(`${base}/page/live`, { waitUntil: "load" });
  const ui0 = ctx.pages().find((p) => p.url().includes("popup.html"));
  const tabId = await ui0.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url.startsWith(u))?.id, `${base}/page/live`);
  let m;
  for (let i = 0; i < 30 && !m; i++) {
    m = (await send({ type: "ui.getState", tabId })).result.media.find((x) => x.live);
    if (!m) await sleep(500);
  }
  const r = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: m.variants[0].id });
  if (!r.ok) throw new Error(r.error);
  const jobId = r.result.jobId;
  await sleep(12000);
  const j1 = (await send({ type: "ui.getState", tabId })).result.jobs.find((x) => x.jobId === jobId);
  check(j1?.state === "downloading" && j1.startedAt > 0 && j1.bytes > 0, "녹화 중 (녹화 시작 시각 기록)", `${j1?.state} ${j1?.bytes} 바이트, 시작 ${j1?.startedAt ? "있음" : "없음"}`);

  // 갑자기 꺼짐: 녹화 끝내기를 누르지 않고 브라우저를 닫는다
  await ctx.close();
  ctx = undefined;
  check(fs.readdirSync(outDir).filter((f) => !f.startsWith(".")).length === 0, "꺼진 직후에는 저장된 파일이 없음");

  ctx = await launch();
  ({ send } = await openExtension(ctx));
  let j2;
  for (let i = 0; i < 60; i++) {
    j2 = (await send({ type: "ui.getState" })).result.jobs.find((x) => x.jobId === jobId);
    if (["done", "error", "canceled"].includes(j2?.state)) break;
    await sleep(500);
  }
  const files = fs.readdirSync(outDir).filter((f) => !f.startsWith("."));
  let dur = NaN;
  try {
    dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path.join(outDir, files[0])]).toString().trim());
  } catch {}
  check(j2?.state === "done" && files.length === 1 && dur >= 8, "다시 켜면 녹화한 부분을 복구해 저장", `${j2?.state} ${j2?.error ?? ""} | ${files.join(", ")} ${dur.toFixed?.(1)}초`);
  check((j2?.warnings ?? []).some((w) => /복구/.test(w)), "복구했다는 안내", (j2?.warnings ?? []).join(" / "));
} finally {
  await ctx?.close();
  server.close();
  fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5 });
  fs.rmSync(userDir, { recursive: true, force: true, maxRetries: 5 });
}
console.log(fails ? `실패 ${fails}개` : "모두 통과");
process.exit(fails ? 1 : 0);
