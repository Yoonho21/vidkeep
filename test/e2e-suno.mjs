// 실사이트 시험: Suno (인터넷 필요, 로그인 없이 볼 수 있는 탐색 페이지)
//  - Suno가 미리 넣어 두는 무음 파일(sil-*.mp3)·막힘 표시(forbidden.webm)는 목록에 나오지 않는다
//  - 곡을 재생하면 잡히는 재생용 음성(…/clip/<id>.m4a)은 암호화되어 있으므로 "받을 수 없음"과 이유를 보여 준다
import { chromium } from "playwright";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ext = path.join(root, "dist-personal", "chrome");
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-suno-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};

const ctx = await chromium.launchPersistentContext(userDir, {
  channel: "chromium",
  headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--autoplay-policy=no-user-gesture-required", "--mute-audio"],
});
try {
  let [sw] = ctx.serviceWorkers();
  sw ??= await ctx.waitForEvent("serviceworker", { timeout: 60000 });
  const extId = new URL(sw.url()).host;
  const ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${extId}/ui/popup.html`);
  const send = (m) => ui.evaluate((x) => chrome.runtime.sendMessage(x), m);
  const page = await ctx.newPage();
  await page.goto("https://suno.com/explore", { waitUntil: "domcontentloaded", timeout: 60000 });
  const tabId = await ui.evaluate(async () => (await chrome.tabs.query({})).find((t) => /suno\.com/.test(t.url))?.id);
  // 곡 하나 재생
  const play = page.locator(`[aria-label^='Play "'], [aria-label$=' 재생']`).first();
  await play.waitFor({ timeout: 30000 });
  await sleep(6000); // 화면이 준비되기 전에 누르면 재생되지 않는다
  await play.click();
  let media = [];
  for (let i = 0; i < 40; i++) {
    media = (await send({ type: "ui.getState", tabId })).result.media;
    if (media.some((x) => /\/clip\/[0-9a-f-]{36}\.m4a$/.test(x.url))) break;
    await sleep(750);
  }
  const clip = media.find((x) => /\/clip\/[0-9a-f-]{36}\.m4a$/.test(x.url));
  check(!!clip, "재생한 곡의 음성 감지", media.map((x) => x.url).join(" "));
  check(!!clip?.blockedReason && /암호화/.test(clip.blockedReason), "암호화된 음성은 받을 수 없음으로 표시", clip?.blockedReason);
  check(!media.some((x) => /sil-\d+\.mp3|forbidden\.webm/.test(x.url)), "무음·막힘 표시 파일은 목록에 없음");
  if (clip) {
    const r = await send({ type: "ui.download", tabId, mediaId: clip.id, variantId: clip.variants[0]?.id });
    check(!r.ok, "받기 요청은 거부", r.error);
  }
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 420, height: 400 });
  await pop.goto(`chrome-extension://${extId}/ui/popup.html?tab=${tabId}`);
  await sleep(1200);
  await pop.screenshot({ path: path.join(root, "test", "screenshots", "suno-blocked.png") });
} finally {
  await ctx.close();
  fs.rmSync(userDir, { recursive: true, force: true });
}
console.log(fails ? `실패 ${fails}개` : "모두 통과");
process.exit(fails ? 1 : 0);
