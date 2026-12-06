// 라이브 녹화 시험 (개인용 빌드, Chromium, 등록된 컴패니언 사용)
//  - 같은 방송을 다시 누르면: 찾기 목록에 "녹화 중"으로 보이고 두 번째 녹화는 시작하지 않는지
//  - 같은 이름으로 저장되는 녹화 두 개(다른 탭)가 서로 덮어쓰지 않고 파일 두 개로 남는지
//  - 닫기 확인창: 녹화 중에 방송 탭을 닫으려 하면 "사이트에서 나가시겠습니까?" 창이 뜨고, 녹화가 끝나면 안 뜨는지
// 시험 서버의 /live/index.m3u8은 2초마다 조각이 늘어나는 가짜 라이브 방송이다.
// 저장 창은 띄우지 않는다: VIDKEEP_TEST_PICK_DIR로 컴패니언이 임시 폴더를 고른 것으로 처리한다.
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";
import { checkRegisteredCompanion } from "./companion-check.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
checkRegisteredCompanion();
const ext = path.join(root, "dist-personal", "chrome");
const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-live-"));
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-live-out-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
const duration = (f) => {
  try {
    return Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]).toString().trim());
  } catch {
    return NaN;
  }
};

const ctx = await chromium.launchPersistentContext(userDir, {
  channel: "chromium",
  headless: true,
  env: { ...process.env, VIDKEEP_TEST_PICK_DIR: outDir },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
try {
  let [sw] = ctx.serviceWorkers();
  sw ??= await ctx.waitForEvent("serviceworker", { timeout: 60000 });
  const extId = new URL(sw.url()).host;
  const ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${extId}/ui/popup.html`);
  const send = (m) => ui.evaluate((x) => chrome.runtime.sendMessage(x), m);
  // 동시 다운로드 1개: 녹화는 이 수에 세지 않으므로 두 번째 녹화도 기다리지 않고 바로 시작해야 한다
  await send({ type: "ui.setSettings", patch: { saveAs: true, maxConcurrent: 1 } });

  const page = await ctx.newPage();
  await page.goto(`${base}/page/live`, { waitUntil: "load" });
  // 브라우저는 사용자가 누른 적 있는 페이지에서만 닫기 확인창을 띄운다
  await page.click("h1");
  const tabId = await ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url.startsWith(u))?.id, base);
  let m;
  for (let i = 0; i < 30 && !m; i++) {
    m = (await send({ type: "ui.getState", tabId })).result.media.find((x) => x.live);
    if (!m) await sleep(500);
  }
  check(!!m, "라이브 방송 감지", m ? `${m.kind} ${m.label ?? ""}` : "");

  const r = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: m.variants[0].id });
  if (!r.ok) throw new Error(r.error);
  const jobId = r.result.jobId;
  const jobs = async () => (await send({ type: "ui.getState", tabId })).result.jobs;
  for (let i = 0; i < 40; i++) {
    if ((await jobs()).find((x) => x.jobId === jobId)?.state === "downloading") break;
    await sleep(250);
  }
  await sleep(1500);

  // 같은 방송을 다시 누르기 → 찾기 목록에 "녹화 중", 두 번째 녹화는 거절
  const again = (await send({ type: "ui.getState", tabId })).result.media.find((x) => x.id === m.id);
  const r1b = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: m.variants[0].id });
  const recCount = (await jobs()).filter((x) => x.live && x.tabId === tabId).length;
  check(again?.recording && !r1b.ok && /이미 녹화 중/.test(r1b.error) && recCount === 1, "같은 방송을 다시 누르면 녹화를 또 시작하지 않음", `녹화 중 표시: ${again?.recording}, 응답: ${r1b.error ?? "시작됨"}, 녹화 작업 ${recCount}개`);

  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 420, height: 360 });
  await pop.goto(`chrome-extension://${extId}/ui/popup.html?tab=${tabId}`);
  await sleep(800);
  await pop.screenshot({ path: path.join(root, "test", "screenshots", "live-recording-button.png") });
  // 다운로드 탭: 녹화 시간
  await pop.click("#tab-jobs");
  await sleep(1500);
  const recText = await pop.locator(".rec-time").first().textContent().catch(() => "");
  check(/^녹화 \d+:\d\d$/.test(recText ?? ""), "다운로드 탭에 녹화 시간 표시", recText || "없음");
  await pop.screenshot({ path: path.join(root, "test", "screenshots", "live-recording-time.png") });
  await pop.close();

  // 녹화 중에 방송 탭 닫기 → 확인창이 뜨고, 취소하면 탭이 남는다
  let dialog = "";
  page.once("dialog", async (d) => {
    dialog = d.type();
    await d.dismiss();
  });
  await page.close({ runBeforeUnload: true });
  await sleep(1500);
  check(dialog === "beforeunload" && !page.isClosed(), "녹화 중 닫기 → 확인창, 취소하면 탭 유지", `창: ${dialog || "없음"}, 닫힘: ${page.isClosed()}`);

  // 다른 탭에서 제목이 같은 방송을 함께 녹화 → 저장 이름이 같아도 덮어쓰지 않아야 한다.
  // 확인창을 한 번 취소한 탭은 Playwright가 다시 닫지 못하므로(도구 쪽 제약) 녹화 뒤 닫기 확인도 이 탭으로 한다
  const p2 = await ctx.newPage();
  await p2.goto(`${base}/page/live?2`, { waitUntil: "load" });
  await p2.click("h1");
  const tab2 = await ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url.startsWith(u))?.id, `${base}/page/live?2`);
  let m2;
  for (let i = 0; i < 30 && !m2; i++) {
    m2 = (await send({ type: "ui.getState", tabId: tab2 })).result.media.find((x) => x.live);
    if (!m2) await sleep(500);
  }
  const r2 = await send({ type: "ui.download", tabId: tab2, mediaId: m2.id, variantId: m2.variants[0].id });
  await sleep(1500);
  const j2now = (await jobs()).find((x) => x.jobId === r2.result?.jobId);
  check(r2.ok && j2now?.state === "downloading", "다른 탭의 방송은 녹화 가능 (동시 다운로드 1개여도 기다리지 않음)", `${r2.error ?? ""} ${j2now?.state}`);
  await sleep(6000);
  const done = async (id) => {
    let j;
    for (let i = 0; i < 60; i++) {
      j = (await jobs()).find((x) => x.jobId === id);
      if (["done", "error", "canceled"].includes(j?.state)) break;
      await sleep(500);
    }
    return j;
  };
  await send({ type: "ui.stopLive", jobId: r2.result.jobId });
  const j2 = await done(r2.result.jobId);
  await send({ type: "ui.stopLive", jobId });
  const j1 = await done(jobId);
  check(j1?.state === "done" && j2?.state === "done", "녹화 끝내기 → 둘 다 저장", `${j1?.state} ${j1?.error ?? ""} / ${j2?.state} ${j2?.error ?? ""}`);

  const files = fs.readdirSync(outDir).filter((f) => !f.startsWith("."));
  const durs = files.map((f) => duration(path.join(outDir, f)));
  check(files.length === 2 && durs.every((d) => d >= 4) && Math.max(...durs) >= 12, "같은 이름의 녹화 두 개가 파일 두 개로 남음 (덮어쓰지 않음)", files.map((f, i) => `${f} ${durs[i].toFixed(1)}초`).join(" | "));

  // 녹화가 끝나면 확인창 없이 닫힌다
  await sleep(500);
  let after = "";
  p2.once("dialog", async (d) => {
    after = d.type();
    await d.accept();
  });
  await p2.close({ runBeforeUnload: true });
  for (let i = 0; i < 20 && !p2.isClosed(); i++) await sleep(250);
  check(!after && p2.isClosed(), "녹화가 끝난 뒤에는 확인창 없이 닫힘", `창: ${after || "없음"}, 닫힘: ${p2.isClosed()}`);
} finally {
  await ctx.close();
  server.close();
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.rmSync(userDir, { recursive: true, force: true });
}
console.log(fails ? `실패 ${fails}개` : "모두 통과");
process.exit(fails ? 1 : 0);
