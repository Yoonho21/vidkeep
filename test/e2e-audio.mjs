// 개인용 빌드: 화질 선택칸의 "음성만 · M4A / MP3" 시험 (Chromium, 임시 프로필, 등록된 컴패니언 사용)
//  - 선택지에 음성 형식이 나오는지
//  - M4A는 원본 음성 그대로, MP3는 컴패니언(ffmpeg)이 바꿔 .mp3로 끝나는지
// 저장 창은 띄우지 않는다: VIDKEEP_TEST_PICK_DIR로 컴패니언이 임시 폴더를 고른 것으로 처리한다 (실제 사용처럼 저장 위치를 미리 고른 경로).
// 받은 파일은 임시 폴더에 만들고 끝나면 지운다.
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
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-audio-"));
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-audio-out-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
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
  await send({ type: "ui.setSettings", patch: { saveAs: true } });
  const page = await ctx.newPage();
  await page.goto(`${base}/page/hls-fmp4`, { waitUntil: "load" });
  const tabId = await ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url.startsWith(u))?.id, base);
  let m;
  for (let i = 0; i < 30 && !m; i++) {
    m = (await send({ type: "ui.getState", tabId })).result.media.find((x) => x.kind === "hls");
    if (!m) await sleep(500);
  }
  check(!!m, "HLS 영상 감지");

  // 팝업의 선택칸
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 420, height: 520 });
  await pop.goto(`chrome-extension://${extId}/ui/popup.html?tab=${tabId}`);
  await sleep(800);
  const opts = await pop.$$eval("select.variant option", (os) => os.map((o) => `${o.parentElement.tagName === "OPTGROUP" ? o.parentElement.label + "/" : ""}${o.textContent}`));
  check(opts.some((o) => /음성만\/음성만 · M4A/.test(o)) && opts.some((o) => /음성만\/음성만 · MP3/.test(o)), "선택칸에 음성 형식(M4A, MP3)", opts.join(" | "));
  const btns = await pop.$$eval(".card .actions button", (bs) => bs.map((b) => b.textContent.trim()));
  check(!btns.includes("음성만"), "음성만 버튼 없음", btns.join(", "));
  await pop.screenshot({ path: path.join(root, "test", "screenshots", "audio-choices.png") });
  await pop.selectOption("select.variant", "aud-mp3").catch(() => {});
  await pop.evaluate(() => {
    const s = document.querySelector("select.variant");
    s.size = s.options.length;
  });
  await sleep(200);
  await pop.screenshot({ path: path.join(root, "test", "screenshots", "audio-choices-open.png") });

  for (const [vid, want, codec] of [
    ["aud-m4a", ".m4a", "aac"],
    ["aud-mp3", ".mp3", "mp3"],
  ]) {
    const r = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: vid });
    if (!r.ok) throw new Error(r.error);
    let j;
    for (let i = 0; i < 120; i++) {
      j = (await send({ type: "ui.getState", tabId })).result.jobs.find((x) => x.jobId === r.result.jobId);
      if (["done", "error", "canceled"].includes(j?.state)) break;
      await sleep(500);
    }
    const file = j.localPath;
    let streams = "";
    try {
      streams = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "csv=p=0", file]).toString().trim().replace(/\r?\n/g, " ");
    } catch {}
    check(j.state === "done" && file?.toLowerCase().endsWith(want) && streams.includes(codec) && !streams.includes("video"), `${vid}: ${want} 파일, 음성만(${codec})`, `${j.state} ${j.error ?? ""} ${(j.warnings ?? []).join(" ")} | ${file} | ${streams}`);
    // MP3로 바꾼 뒤 원래 M4A는 남지 않는다
    if (vid === "aud-mp3" && file) check(!fs.existsSync(file.replace(/\.mp3$/i, ".m4a")), "aud-mp3: 바꾼 뒤 M4A 원본을 지움");
  }
} finally {
  await ctx.close();
  server.close();
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.rmSync(userDir, { recursive: true, force: true });
}
console.log(fails ? `실패 ${fails}개` : "모두 통과");
process.exit(fails ? 1 : 0);
