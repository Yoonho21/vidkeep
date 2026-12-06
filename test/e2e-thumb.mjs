// 썸네일 시험: 페이지를 새로 읽지 않고 다른 방송으로 넘어가는 사이트(치지직 등)
//  - 대표 이미지(og:image)가 처음 방송 것 그대로 남아 있어도, 새 방송 항목에는 그 이미지를 쓰지 않고
//    재생 중인 영상의 장면으로 썸네일을 만든다
//  - 앞 방송 항목의 썸네일은 그대로 둔다
import { chromium } from "playwright";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ext = path.join(root, "dist-personal", "chrome");
const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-thumb-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
const short = (t) => (t ? (t.startsWith("data:") ? `영상 장면(${t.length}자)` : t.replace(base, "")) : "없음");

const ctx = await chromium.launchPersistentContext(userDir, {
  channel: "chromium",
  headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--autoplay-policy=no-user-gesture-required"],
});
try {
  let [sw] = ctx.serviceWorkers();
  sw ??= await ctx.waitForEvent("serviceworker", { timeout: 60000 });
  const extId = new URL(sw.url()).host;
  const ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${extId}/ui/popup.html`);
  const send = (m) => ui.evaluate((x) => chrome.runtime.sendMessage(x), m);
  const page = await ctx.newPage();
  await page.goto(`${base}/page/spa`, { waitUntil: "load" });
  const tabId = await ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url.startsWith(u))?.id, `${base}/page/spa`);
  const media = async () => (await send({ type: "ui.getState", tabId })).result.media;
  let a;
  for (let i = 0; i < 30 && !a; i++) {
    a = (await media()).find((x) => x.url.includes("a=1"));
    if (!a) await sleep(300);
  }
  check(a?.thumbnail?.endsWith("/thumb.svg"), "방송 A: 페이지 대표 이미지", short(a?.thumbnail));

  await page.evaluate(() => window.goB());
  let b;
  for (let i = 0; i < 40; i++) {
    b = (await media()).find((x) => x.url.includes("b=1"));
    if (b?.thumbnail?.startsWith("data:")) break;
    await sleep(300);
  }
  await sleep(1500);
  b = (await media()).find((x) => x.url.includes("b=1"));
  const a2 = (await media()).find((x) => x.url.includes("a=1"));
  console.log("      목록:", (await media()).map((x) => `${x.url.replace(base, "")} | ${x.title} | ${short(x.thumbnail)} | ${x.pageUrl?.replace(base, "")}`).join(" ;; "));
  check(b && b.thumbnail?.startsWith("data:image/jpeg"), "방송 B: 지난 대표 이미지 대신 재생 중인 영상 장면", short(b?.thumbnail));
  check(b?.title === "테스트 방송 B", "방송 B: 제목", b?.title);
  check(!a2 || a2.thumbnail?.endsWith("/thumb.svg"), "방송 A 항목의 썸네일은 그대로", short(a2?.thumbnail));
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 420, height: 420 });
  await pop.goto(`chrome-extension://${extId}/ui/popup.html?tab=${tabId}`);
  await sleep(800);
  await pop.screenshot({ path: path.join(root, "test", "screenshots", "spa-thumbnail.png") });
} finally {
  await ctx.close();
  server.close();
  fs.rmSync(userDir, { recursive: true, force: true });
}
console.log(fails ? `실패 ${fails}개` : "모두 통과");
process.exit(fails ? 1 : 0);
