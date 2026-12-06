// 개인용 빌드 유튜브 시험 (Chromium, 임시 프로필). 컴패니언이 등록돼 있으면 실제로 받아 본다.
// 사용: node test/e2e-youtube.mjs [유튜브 URL]
// 주의: Playwright Chromium은 HKCU\Software\Google\Chrome 등록을 읽는다.
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkRegisteredCompanion } from "./companion-check.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
checkRegisteredCompanion();
const ext = path.join(root, "dist-personal", "chrome");
const url = process.argv[2] || "https://www.youtube.com/watch?v=jNQXAC9IVRw";
const shots = path.join(root, "test", "screenshots");
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-yt-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ctx = await chromium.launchPersistentContext(userDir, {
  channel: "chromium",
  headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  viewport: { width: 1000, height: 800 },
});
try {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 60000 });
  const extId = new URL(sw.url()).host;
  console.log("확장 ID", extId);
  const ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${extId}/ui/popup.html`);
  const send = (m) => ui.evaluate((x) => chrome.runtime.sendMessage(x), m);
  // 개인용 빌드는 "저장 위치 묻기"가 기본으로 켜져 있어 실제 저장 창이 화면에 뜬다. 자동 시험에서는 끈다
  await send({ type: "ui.setSettings", patch: { saveAs: false } });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const tabId = await ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url.startsWith(u.split("&")[0]))?.id, url);
  let m;
  for (let i = 0; i < 90; i++) {
    const s = (await send({ type: "ui.getState", tabId })).result;
    m = s.media.find((x) => x.kind === "youtube");
    if (m && m.blockedReason !== "화질 목록을 확인하는 중…") break;
    await sleep(1000);
  }
  console.log("감지:", m ? `${m.title} | 화질 ${m.variants.map((v) => v.label).join(", ")} | ${m.blockedReason ?? "받을 수 있음"}` : "없음");
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 420, height: 520 });
  await pop.goto(`chrome-extension://${extId}/ui/popup.html?tab=${tabId}`);
  await sleep(800);
  await pop.screenshot({ path: path.join(shots, /youtube.com|youtu.be/.test(url) ? "youtube-card.png" : "ytdlp-site-card.png") });
  if (m && !m.blockedReason && m.variants.length) {
    const v = m.variants.filter((x) => !x.audioOnly).sort((a, b) => a.height - b.height)[0];
    const r = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: v.id });
    if (!r.ok) throw new Error(r.error);
    let j;
    for (let i = 0; i < 300; i++) {
      j = (await send({ type: "ui.getState", tabId })).result.jobs.find((x) => x.jobId === r.result.jobId);
      if (["done", "error", "canceled"].includes(j?.state)) break;
      await sleep(1000);
    }
    console.log("작업:", j.state, j.filename, j.error ?? "", j.localPath ?? "");
    await pop.reload();
    await sleep(800);
    await pop.screenshot({ path: path.join(shots, /youtube.com|youtu.be/.test(url) ? "youtube-done.png" : "ytdlp-site-done.png") });
    if (j.localPath && fs.existsSync(j.localPath)) {
      console.log(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height:format=duration", "-of", "compact", j.localPath]).toString());
    }
  }
} finally {
  await ctx.close();
  fs.rmSync(userDir, { recursive: true, force: true });
}
