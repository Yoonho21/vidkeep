// 팝업·옆 패널 화면 캡처 (UI 깨짐 확인용). 사용: node test/shot-popup.mjs
import { chromium } from "playwright";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ext = process.env.VK_DIST ? path.resolve(process.env.VK_DIST) : path.join(root, "dist", "chrome");
const shots = path.join(root, "test", "screenshots");
const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-shot-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctx = await chromium.launchPersistentContext(userDir, {
  channel: "chromium",
  headless: true,
  colorScheme: "dark",
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
try {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  const page = await ctx.newPage();
  await page.goto(base + "/page/hls-ts");
  await page.evaluate(() => document.querySelector("video")?.play().catch(() => {}));
  await page.goto(base + "/page/mp4");
  await page.evaluate(() => document.title = "아주 긴 제목이 붙은 영상 파일입니다 - 팝업에서 말줄임 처리 확인용 제목");
  await page.evaluate(() => document.querySelector("video")?.play().catch(() => {}));
  await sleep(2500);
  const ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${extId}/ui/popup.html`);
  const tabId = await ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url.startsWith(u))?.id, base + "/page/mp4");
  await ui.close();
  const out = {};
  // 팝업: 처음 창 폭이 좁아도(Brave) 본문 폭이 420px로 유지되는지
  for (const [name, file, w] of [["popup-narrow-start", "popup.html", 200], ["popup", "popup.html", 420], ["panel-320", "panel.html", 320], ["panel-260", "panel.html", 260]]) {
    const p = await ctx.newPage();
    await p.setViewportSize({ width: w, height: 560 });
    await p.goto(`chrome-extension://${extId}/ui/${file}?tab=${tabId}`);
    await sleep(900);
    out[name] = await p.evaluate(() => ({ bodyWidth: document.body.getBoundingClientRect().width, scrollW: document.documentElement.scrollWidth, cards: document.querySelectorAll(".card").length }));
    if (name !== "popup-narrow-start") await p.screenshot({ path: path.join(shots, `ui-${name}.png`) });
    await p.close();
  }
  console.log(JSON.stringify(out, null, 1));
} finally {
  await ctx.close();
  server.close();
  fs.rmSync(userDir, { recursive: true, force: true });
}
