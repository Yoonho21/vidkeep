// Chrome(MV3) 종단 간 테스트: 임시 프로필의 Playwright Chromium에 dist/chrome을 올려
// 감지 → 다운로드 → 결과 파일 검증(ffprobe, 디코딩 오류)까지 확인한다.
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ext = process.env.VK_DIST ? path.resolve(process.env.VK_DIST) : path.join(root, "dist", "chrome");
const shots = path.join(root, "test", "screenshots");
fs.mkdirSync(shots, { recursive: true });

const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-chrome-"));
const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-dl-"));

const ctx = await chromium.launchPersistentContext(userDir, {
  channel: "chromium",
  headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  acceptDownloads: true,
  downloadsPath: dlDir,
  viewport: { width: 1000, height: 800 },
});
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15000 });
const extId = new URL(sw.url()).host;
const ui = await ctx.newPage();
await ui.goto(`chrome-extension://${extId}/ui/popup.html`);

const send = (msg) => ui.evaluate((m) => chrome.runtime.sendMessage(m), msg);
// 개인용 빌드는 "저장 위치 묻기"가 기본으로 켜져 있어 실제 저장 창이 화면에 뜬다. 자동 시험에서는 끈다
await send({ type: "ui.setSettings", patch: { saveAs: false } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function tabIdOf(url) {
  return ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
}
async function stateOf(tabId) {
  const r = await send({ type: "ui.getState", tabId });
  if (!r.ok) throw new Error(r.error);
  return r.result;
}
async function waitMedia(tabId, pred = (m) => m.length > 0, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    const s = await stateOf(tabId);
    if (pred(s.media)) return s.media;
    if (Date.now() - t0 > ms) throw new Error("영상 감지 시간 초과: " + JSON.stringify(s.media.map((m) => m.url)));
    await sleep(300);
  }
}
async function waitJob(tabId, jobId, ms = 120000) {
  const t0 = Date.now();
  for (;;) {
    const s = await stateOf(tabId);
    const j = s.jobs.find((x) => x.jobId === jobId);
    if (j && ["done", "error", "canceled"].includes(j.state)) return j;
    if (Date.now() - t0 > ms) throw new Error("다운로드 시간 초과: " + JSON.stringify(j));
    await sleep(500);
  }
}
function probe(file) {
  const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height:format=duration,format_name", "-of", "json", file]).toString();
  const j = JSON.parse(out);
  let decodeErrors = "";
  try {
    decodeErrors = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], { stdio: ["ignore", "pipe", "pipe"] }).toString();
  } catch (e) {
    decodeErrors = String(e.stderr || e.message);
  }
  return {
    format: j.format?.format_name,
    duration: Number(j.format?.duration || 0),
    streams: (j.streams || []).map((s) => `${s.codec_type}:${s.codec_name}${s.width ? `@${s.width}x${s.height}` : ""}`),
    decodeErrors: decodeErrors.trim().split("\n").filter(Boolean).length,
  };
}
async function downloadedFile(downloadId) {
  const [d] = await ui.evaluate((id) => chrome.downloads.search({ id }), downloadId);
  return d;
}

const results = [];
async function scenario(name, pagePath, opts = {}) {
  const r = { name, ok: false };
  results.push(r);
  const page = await ctx.newPage();
  try {
    const url = base + pagePath;
    await page.goto(url);
    const tabId = await tabIdOf(url);
    const media = await waitMedia(tabId, opts.until);
    const m = opts.pick ? opts.pick(media) : media[0];
    r.detected = `${m.kind} · ${m.variants.map((v) => v.label).join(" / ")}${m.drm ? " · DRM" : ""} · source=${m.source}`;
    if (opts.expectDrm) {
      const res = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: m.variants[0]?.id ?? "x" });
      r.ok = m.drm && !res.ok;
      r.detail = res.ok ? "DRM인데 다운로드가 시작됨" : `차단됨: ${res.error}`;
      return;
    }
    const v = opts.variant ? m.variants.find(opts.variant) : m.variants[0];
    const res = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: v.id, audioOnly: !!opts.audioOnly });
    if (!res.ok) throw new Error(res.error);
    if (opts.screenshot) {
      await sleep(400);
      const pop = await ctx.newPage();
      await pop.setViewportSize({ width: 420, height: 640 });
      await pop.goto(`chrome-extension://${extId}/ui/popup.html?tab=${tabId}`);
      await sleep(800);
      await pop.screenshot({ path: path.join(shots, `chrome-${opts.screenshot}.png`) });
      await pop.close();
    }
    const j = await waitJob(tabId, res.result.jobId);
    r.state = j.state;
    if (j.state !== "done") throw new Error(`작업 실패: ${j.error}`);
    if (j.warnings?.length) r.warnings = j.warnings;
    const d = await downloadedFile(j.downloadId);
    r.file = d.filename;
    r.probe = probe(d.filename);
    r.ok = opts.check ? opts.check(r.probe, d) : true;
  } catch (e) {
    r.error = String(e.message || e);
  } finally {
    await page.close();
  }
}

const hasV = (p, w) => p.streams.some((s) => s.startsWith("video:h264") && (!w || s.includes(`@${w}x`)));
const hasA = (p) => p.streams.some((s) => s === "audio:aac");
const durOk = (p) => Math.abs(p.duration - 12) < 0.6;

await scenario("HLS TS · 720p 선택", "/page/hls-ts", {
  check: (p) => hasV(p, 1280) && hasA(p) && durOk(p) && p.decodeErrors === 0,
  screenshot: "downloading",
});
await scenario("HLS TS · 360p 선택", "/page/hls-ts", {
  variant: (v) => v.height === 360,
  check: (p) => hasV(p, 640) && hasA(p) && durOk(p) && p.decodeErrors === 0,
});
await scenario("HLS AES-128 복호화", "/page/hls-aes", { check: (p) => hasV(p, 854) && hasA(p) && durOk(p) && p.decodeErrors === 0 });
await scenario("HLS fMP4 영상+음성 병합", "/page/hls-fmp4", { check: (p) => hasV(p, 1280) && hasA(p) && durOk(p) && p.decodeErrors === 0 });
await scenario("HLS fMP4 음성만", "/page/hls-fmp4", { audioOnly: true, check: (p) => !p.streams.some((s) => s.startsWith("video")) && hasA(p) && durOk(p) });
await scenario("DASH 영상+음성 병합", "/page/dash", { check: (p) => hasV(p, 1280) && hasA(p) && durOk(p) && p.decodeErrors === 0 });
await scenario("MP4 단일 파일 (Referer 필요)", "/page/mp4", {
  check: (p, d) => hasV(p, 960) && hasA(p) && d.fileSize === fs.statSync(path.join(root, "test/media/mp4/clip.mp4")).size,
});
await scenario("DRM 표시 HLS 차단", "/page/drm", { expectDrm: true });
await scenario("숨은 매니페스트(페이지 응답 검사)", "/page/sniff", { check: (p) => hasV(p, 1280) && hasA(p) && durOk(p) });
await scenario("인트로 붙은 HLS TS (불연속 구간)", "/page/hls-disc-ts", { check: (p) => hasV(p, 1280) && hasA(p) && Math.abs(p.duration - 16) < 0.6 && p.decodeErrors === 0 });
await scenario("인트로 붙은 HLS fMP4 (불연속 구간)", "/page/hls-disc-fmp4", { check: (p) => hasV(p, 1280) && hasA(p) && Math.abs(p.duration - 16) < 0.6 && p.decodeErrors === 0 });

// 감지 목록 화면 스크린샷
{
  const page = await ctx.newPage();
  await page.goto(base + "/page/hls-ts");
  const tabId = await tabIdOf(base + "/page/hls-ts");
  await waitMedia(tabId);
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 420, height: 640 });
  await pop.goto(`chrome-extension://${extId}/ui/popup.html?tab=${tabId}`);
  await sleep(800);
  await pop.screenshot({ path: path.join(shots, "chrome-popup.png") });
  await pop.emulateMedia({ colorScheme: "dark" });
  await sleep(300);
  await pop.screenshot({ path: path.join(shots, "chrome-popup-dark.png") });
}

console.log("\n===== Chrome E2E 결과 =====");
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}`);
  if (r.detected) console.log(`      감지: ${r.detected}`);
  if (r.probe) console.log(`      결과: ${r.probe.format} ${r.probe.duration.toFixed(2)}s [${r.probe.streams.join(", ")}] 디코딩오류=${r.probe.decodeErrors}`);
  if (r.detail) console.log(`      ${r.detail}`);
  if (r.warnings) console.log(`      경고: ${r.warnings.join(" / ")}`);
  if (r.error) console.log(`      오류: ${r.error}`);
}
console.log(`서버가 거부한 요청(Referer 없음): ${server.stats.denied}`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed}개 실패` : "모두 통과");
await ctx.close();
server.close();
fs.rmSync(userDir, { recursive: true, force: true });
fs.rmSync(dlDir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
