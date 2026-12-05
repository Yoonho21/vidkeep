// 실제 공개 사이트 점검: 임시 프로필 Firefox에 dist/firefox를 올리고 페이지를 열어
// 감지 목록 → 가장 작은 화질 다운로드 → ffprobe로 길이·트랙·디코딩 오류를 확인한다.
// 사용: node test/e2e-real.mjs [사이트 이름...]
import { Builder } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SITES = [
  { name: "hlsjs-demo", url: "https://hlsjs.video-dev.org/demo/" },
  { name: "dashjs-auto", url: "https://reference.dashif.org/dash.js/latest/samples/getting-started/auto-load-single-video.html" },
  { name: "w3schools-mp4", url: "https://www.w3schools.com/html/html5_video.asp" },
  { name: "vimeo", url: "https://vimeo.com/76979871", play: true },
  { name: "dailymotion", url: "https://www.dailymotion.com/video/x8j6xbq", play: true },
  { name: "naver-blog-1", url: "https://blog.naver.com/hyj4118/224470238560", play: true },
  { name: "naver-blog-2", url: "https://blog.naver.com/ampmstory365/224464167406", play: true },
  { name: "ted", url: "https://www.ted.com/talks/sir_ken_robinson_do_schools_kill_creativity", play: true },
];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shots = path.join(root, "test", "screenshots", "real");
fs.mkdirSync(shots, { recursive: true });
const only = process.argv.slice(2);
const sites = only.length ? SITES.filter((s) => only.includes(s.name)) : SITES;

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-real-build-"));
execFileSync(process.execPath, [path.join(root, "node_modules/web-ext/bin/web-ext.js"), "build", "-s", path.join(root, "dist/firefox"), "-a", outDir, "--overwrite-dest", "-n", "vk.zip"], { stdio: "ignore" });
const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-real-dl-"));
const UUID = "4f6f5b6e-1d2a-4c55-9a3e-7a1b2c3d4e5f";
const extBase = `moz-extension://${UUID}`;

const o = new firefox.Options();
o.setBinary("C:/Program Files/Mozilla Firefox/firefox.exe");
o.addArguments("-headless", "-no-remote", "-new-instance");
o.setPreference("extensions.webextensions.uuids", JSON.stringify({ "vidkeep@local.dev": UUID }));
o.setPreference("browser.download.dir", dlDir);
o.setPreference("browser.download.folderList", 2);
o.setPreference("browser.download.useDownloadDir", true);
o.setPreference("browser.download.alwaysOpenPanel", false);
o.setPreference("media.autoplay.default", 0);
o.setPreference("media.autoplay.blocking_policy", 0);
o.setPreference("intl.accept_languages", "ko-KR, ko, en-US, en");
o.windowSize({ width: 1280, height: 900 });
const driver = await new Builder()
  .forBrowser("firefox")
  .setFirefoxOptions(o)
  .setFirefoxService(new firefox.ServiceBuilder().addArguments("--allow-system-access"))
  .build();
await driver.installAddon(path.join(outDir, "vk.zip"), true);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
      await sleep(600);
      return h;
    }
    await sleep(100);
  }
  throw new Error("확장 탭 열기 실패");
}
await sleep(1500);
const uiHandle = await openExtTab(`${extBase}/ui/popup.html`);
async function inUi(body, arg) {
  await driver.switchTo().window(uiHandle);
  return driver.executeAsyncScript(`const done = arguments[arguments.length - 1]; const arg = arguments[0]; (async () => { ${body} })().then(done, (e) => done({ __err: String(e) }));`, arg);
}
const send = (msg) => inUi("return await browser.runtime.sendMessage(arg);", msg);
async function state(tabId) {
  const r = await send({ type: "ui.getState", tabId });
  if (!r?.ok) throw new Error(r?.error ?? JSON.stringify(r));
  return r.result;
}
function probe(file) {
  const j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,duration:format=duration,format_name", "-of", "json", file]).toString());
  let err = "";
  try {
    err = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 }).toString();
  } catch (e) {
    err = String(e.stderr || e.message);
  }
  const lines = err.trim().split("\n").filter(Boolean);
  return {
    format: j.format?.format_name,
    duration: Number(j.format?.duration || 0),
    streams: (j.streams || []).map((s) => `${s.codec_type}:${s.codec_name}${s.width ? `@${s.width}x${s.height}` : ""}${s.duration ? `(${Number(s.duration).toFixed(1)}s)` : ""}`),
    decodeErrors: lines.length,
    firstErrors: lines.slice(0, 3),
  };
}

const report = [];
for (const site of sites) {
  const r = { site: site.name, url: site.url };
  report.push(r);
  let pageHandle;
  try {
    await driver.switchTo().newWindow("tab");
    pageHandle = await driver.getWindowHandle();
    await driver.get(site.url).catch((e) => (r.navError = String(e.message).slice(0, 200)));
    if (site.play) {
      await sleep(3000);
      await driver.executeScript(`for (const v of document.querySelectorAll("video")) { v.muted = true; v.play().catch(()=>{}); }`).catch(() => {});
      // 같은 출처 iframe(네이버 블로그 mainFrame 등)까지 들어가 재생 버튼을 누른다
      const clickAll = `
        const sels = ['button[aria-label*="Play" i]', '.vp-big-play-button', 'button.play', '[data-testid*="play" i]',
          '.pzp-pc__poster-button', '.pzp-poster', '.se-video .se-placeholder', '.u_rmc_play', '[class*="play_button" i]', '[class*="btn_play" i]'];
        const visit = (doc, depth) => {
          for (const sel of sels) doc.querySelectorAll(sel).forEach((e) => { try { e.click(); } catch {} });
          doc.querySelectorAll('video').forEach((v) => { v.muted = true; v.play().catch(() => {}); });
          if (depth < 3) doc.querySelectorAll('iframe').forEach((f) => { try { if (f.contentDocument) visit(f.contentDocument, depth + 1); } catch {} });
        };
        visit(document, 0);`;
      for (let k = 0; k < 3; k++) {
        await driver.executeScript(clickAll).catch(() => {});
        await sleep(2500);
      }
    }
    const url = await driver.getCurrentUrl();
    const tabId = await inUi("return (await browser.tabs.query({})).find((t) => t.url === arg)?.id;", url);
    let s;
    const t0 = Date.now();
    for (;;) {
      s = await state(tabId);
      if (s.media.length && Date.now() - t0 > 6000) break;
      if (Date.now() - t0 > 30000) break;
      await sleep(1000);
    }
    r.media = s.media.map((m) => ({ kind: m.kind, title: m.title, url: m.url.slice(0, 140), source: m.source, duration: m.duration, live: m.live, drm: m.drm && m.drmReason, blocked: m.blockedReason, variants: m.variants.map((v) => v.label) }));
    r.eme = s.pageUsesEme;
    await openExtTab(`${extBase}/ui/popup.html?tab=${tabId}`);
    await driver.manage().window().setRect({ width: 1280, height: 900 });
    fs.writeFileSync(path.join(shots, `${site.name}-list.png`), Buffer.from(await driver.takeScreenshot(), "base64"));
    await driver.close();
    const cand = s.media.filter((m) => !m.drm && !m.blockedReason && !m.live);
    // 매니페스트 우선, 그다음 가장 긴 것
    cand.sort((a, b) => (b.kind !== "http") - (a.kind !== "http") || (b.duration ?? 0) - (a.duration ?? 0));
    const m = cand[0];
    if (!m) throw new Error("받을 수 있는 항목 없음");
    const v = [...m.variants].filter((x) => !x.audioOnly).sort((a, b) => (a.bandwidth ?? 1e12) - (b.bandwidth ?? 1e12))[0] ?? m.variants[0];
    r.picked = `${m.kind} ${v.label}`;
    const res = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: v.id });
    if (!res.ok) throw new Error("시작 실패: " + res.error);
    let j;
    const t1 = Date.now();
    for (;;) {
      j = (await state(tabId)).jobs.find((x) => x.jobId === res.result.jobId);
      if (j && ["done", "error", "canceled"].includes(j.state)) break;
      if (Date.now() - t1 > 8 * 60000) {
        await send({ type: "ui.cancel", jobId: res.result.jobId });
        throw new Error("8분 초과: " + JSON.stringify({ state: j?.state, bytes: j?.bytes, seg: `${j?.segmentsDone}/${j?.segmentsTotal}` }));
      }
      await sleep(1500);
    }
    r.job = { state: j.state, error: j.error, warnings: j.warnings, filename: j.filename, bytes: j.bytes, seg: `${j.segmentsDone ?? "-"}/${j.segmentsTotal ?? "-"}` };
    await openExtTab(`${extBase}/ui/popup.html?tab=${tabId}`);
    fs.writeFileSync(path.join(shots, `${site.name}-job.png`), Buffer.from(await driver.takeScreenshot(), "base64"));
    await driver.close();
    if (j.state === "done") {
      const [d] = await inUi("return await browser.downloads.search({ id: arg });", j.downloadId);
      r.file = d.filename;
      r.probe = probe(d.filename);
      if (m.duration) r.expectedDuration = m.duration;
    }
  } catch (e) {
    r.error = String(e.message || e).slice(0, 400);
  } finally {
    try {
      if (pageHandle) {
        await driver.switchTo().window(pageHandle);
        await driver.close();
      }
    } catch {}
    await driver.switchTo().window(uiHandle).catch(() => {});
  }
  console.log(JSON.stringify(r, null, 1));
}
await driver.quit().catch(() => {});
fs.rmSync(outDir, { recursive: true, force: true });
fs.writeFileSync(path.join(shots, "report.json"), JSON.stringify(report, null, 1));
console.log("다운로드 폴더:", dlDir);
