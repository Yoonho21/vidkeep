// Firefox(MV2) 종단 간 테스트: 설치된 Firefox를 임시 프로필·헤드리스로 띄우고
// dist/firefox를 임시 부가 기능으로 설치해 Chrome과 같은 시나리오를 검증한다.
import { Builder } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shots = path.join(root, "test", "screenshots");
fs.mkdirSync(shots, { recursive: true });
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-ff-build-"));
execFileSync(process.execPath, [path.join(root, "node_modules/web-ext/bin/web-ext.js"), "build", "--source-dir", process.env.VK_DIST ? path.resolve(process.env.VK_DIST) : path.join(root, "dist/firefox"), "--artifacts-dir", outDir, "--overwrite-dest", "--filename", "vidkeep.zip"], { stdio: "ignore" });
const xpi = path.join(outDir, "vidkeep.zip");

const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-ff-dl-"));
const UUID = "4f6f5b6e-1d2a-4c55-9a3e-7a1b2c3d4e5f";

const opts = new firefox.Options();
const ffPath = ["C:/Program Files/Mozilla Firefox/firefox.exe", "C:/Program Files (x86)/Mozilla Firefox/firefox.exe"].find((p) => fs.existsSync(p));
if (ffPath) opts.setBinary(ffPath);
opts.addArguments("-headless", "-no-remote", "-new-instance");
process.env.MOZ_NO_REMOTE = "1";
opts.setPreference("extensions.webextensions.uuids", JSON.stringify({ "vidkeep@local.dev": UUID }));
opts.setPreference("browser.download.dir", dlDir);
opts.setPreference("browser.download.folderList", 2);
opts.setPreference("browser.download.useDownloadDir", true);
opts.setPreference("browser.download.always_ask_before_handling_new_types", false);
opts.setPreference("browser.download.alwaysOpenPanel", false);
opts.setPreference("media.autoplay.default", 0);
opts.windowSize({ width: 1000, height: 800 });

const service = new firefox.ServiceBuilder().addArguments("--allow-system-access");
const driver = await new Builder().forBrowser("firefox").setFirefoxOptions(opts).setFirefoxService(service).build();
await driver.installAddon(xpi, true);
const extBase = `moz-extension://${UUID}`;
// WebDriver는 moz-extension:// 직접 이동을 막으므로 브라우저 내부 권한으로 탭을 연다.
async function openExtTab(url) {
  const before = new Set(await driver.getAllWindowHandles());
  await driver.setContext("chrome");
  await driver.executeScript(
    `const w = Services.wm.getMostRecentWindow("navigator:browser");
     w.gBrowser.selectedTab = w.gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });`,
    url,
  );
  await driver.setContext("content");
  for (let i = 0; i < 50; i++) {
    const h = (await driver.getAllWindowHandles()).find((x) => !before.has(x));
    if (h) {
      await driver.switchTo().window(h);
      await driver.wait(async () => (await driver.executeScript("return document.readyState")) === "complete", 10000);
      return h;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("확장 탭을 열지 못함: " + url);
}
const startHandle = await driver.getWindowHandle();
await new Promise((r) => setTimeout(r, 1500));
const uiHandle = await openExtTab(`${extBase}/ui/popup.html`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function inUi(fnBody, arg) {
  await driver.switchTo().window(uiHandle);
  return driver.executeAsyncScript(`const done = arguments[arguments.length - 1]; const arg = arguments[0]; (async () => { ${fnBody} })().then(done, (e) => done({ __err: String(e) }));`, arg);
}
const send = (msg) => inUi("return await browser.runtime.sendMessage(arg);", msg);
// 개인용 빌드는 "저장 위치 묻기"가 기본으로 켜져 있어 실제 저장 창이 화면에 뜬다. 자동 시험에서는 끈다
await send({ type: "ui.setSettings", patch: { saveAs: false } });
const tabIdOf = (url) => inUi("return (await browser.tabs.query({})).find((t) => t.url === arg)?.id;", url);
async function stateOf(tabId) {
  const r = await send({ type: "ui.getState", tabId });
  if (!r?.ok) throw new Error(r?.error ?? JSON.stringify(r));
  return r.result;
}
async function waitMedia(tabId, ms = 25000) {
  const t0 = Date.now();
  for (;;) {
    const s = await stateOf(tabId);
    if (s.media.length) return s.media;
    if (Date.now() - t0 > ms) throw new Error("영상 감지 시간 초과");
    await sleep(400);
  }
}
async function waitJob(tabId, jobId, ms = 150000) {
  const t0 = Date.now();
  for (;;) {
    const s = await stateOf(tabId);
    const j = s.jobs.find((x) => x.jobId === jobId);
    if (j && ["done", "error", "canceled"].includes(j.state)) return j;
    if (Date.now() - t0 > ms) throw new Error("다운로드 시간 초과: " + JSON.stringify(j));
    await sleep(600);
  }
}
function probe(file) {
  const j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height:format=duration,format_name", "-of", "json", file]).toString());
  let err = "";
  try {
    err = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], { stdio: ["ignore", "pipe", "pipe"] }).toString();
  } catch (e) {
    err = String(e.stderr || e.message);
  }
  return {
    format: j.format?.format_name,
    duration: Number(j.format?.duration || 0),
    streams: (j.streams || []).map((s) => `${s.codec_type}:${s.codec_name}${s.width ? `@${s.width}x${s.height}` : ""}`),
    decodeErrors: err.trim().split("\n").filter(Boolean).length,
  };
}

const results = [];
async function scenario(name, pagePath, o = {}) {
  const r = { name, ok: false };
  results.push(r);
  let pageHandle;
  try {
    await driver.switchTo().newWindow("tab");
    pageHandle = await driver.getWindowHandle();
    const url = base + pagePath;
    await driver.get(url);
    const tabId = await tabIdOf(url);
    const media = await waitMedia(tabId);
    const m = media[0];
    r.detected = `${m.kind} · ${m.variants.map((v) => v.label).join(" / ")}${m.drm ? " · DRM" : ""} · source=${m.source}`;
    if (o.expectDrm) {
      const res = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: m.variants[0]?.id ?? "x" });
      r.ok = m.drm && !res.ok;
      r.detail = res.ok ? "DRM인데 다운로드가 시작됨" : `차단됨: ${res.error}`;
      return;
    }
    const v = o.variant ? m.variants.find(o.variant) : m.variants[0];
    const res = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: v.id, audioOnly: !!o.audioOnly });
    if (!res.ok) throw new Error(res.error);
    if (o.screenshot) {
      await sleep(500);
      await openExtTab(`${extBase}/ui/popup.html?tab=${tabId}`);
      await sleep(900);
      fs.writeFileSync(path.join(shots, `firefox-${o.screenshot}.png`), Buffer.from(await driver.takeScreenshot(), "base64"));
      await driver.close();
    }
    const j = await waitJob(tabId, res.result.jobId);
    r.state = j.state;
    if (j.state !== "done") throw new Error(`작업 실패: ${j.error}`);
    if (j.warnings?.length) r.warnings = j.warnings;
    const [d] = await inUi("return await browser.downloads.search({ id: arg });", j.downloadId);
    r.probe = probe(d.filename);
    r.ok = o.check ? o.check(r.probe, d) : true;
  } catch (e) {
    r.error = String(e.message || e);
  } finally {
    if (pageHandle) {
      await driver.switchTo().window(pageHandle);
      await driver.close();
    }
    await driver.switchTo().window(uiHandle);
  }
}

const hasV = (p, w) => p.streams.some((s) => s.startsWith("video:h264") && (!w || s.includes(`@${w}x`)));
const hasA = (p) => p.streams.some((s) => s === "audio:aac");
const durOk = (p) => Math.abs(p.duration - 12) < 0.6;

try {
  await scenario("HLS TS · 720p 선택", "/page/hls-ts", { check: (p) => hasV(p, 1280) && hasA(p) && durOk(p) && p.decodeErrors === 0, screenshot: "downloading" });
  await scenario("HLS TS · 360p 선택", "/page/hls-ts", { variant: (v) => v.height === 360, check: (p) => hasV(p, 640) && hasA(p) && durOk(p) && p.decodeErrors === 0 });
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
} finally {
  console.log("\n===== Firefox E2E 결과 =====");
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
  await driver.quit().catch(() => {});
  server.close();
  fs.rmSync(dlDir, { recursive: true, force: true });
  fs.rmSync(outDir, { recursive: true, force: true });
  process.exitCode = failed ? 1 : 0;
}
