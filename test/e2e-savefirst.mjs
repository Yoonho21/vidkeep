// 개인용 빌드: "다운로드 전에 저장 위치 묻기" 종단 간 시험 (컴패니언 등록 필요)
// 화면에 저장 창을 띄우지 않는다: 브라우저를 VIDKEEP_TEST_PICK_DIR와 함께 띄우면 컴패니언이 창 없이 그 폴더를 고른 것으로 처리한다.
// 확인하는 것: 고른 위치에 저장되는지, 그리고 브라우저 다운로드를 한 번도 쓰지 않는지
//   (Brave처럼 "다운로드 전에 저장 위치 확인"이 켜진 브라우저에서 저장 창이 두 번 뜨던 문제의 회귀 시험)
// 사용: node test/e2e-savefirst.mjs
import { chromium } from "playwright";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";
import { checkRegisteredCompanion } from "./companion-check.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
checkRegisteredCompanion();
const ext = path.join(root, "dist-personal", "chrome");
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-savefirst-"));
const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-sf-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withYouTube = !process.argv.includes("--no-youtube");

// Brave 기본값처럼 "다운로드 전에 각 파일의 저장 위치 확인"을 켠 프로필
fs.mkdirSync(path.join(userDir, "Default"), { recursive: true });
fs.writeFileSync(path.join(userDir, "Default", "Preferences"), JSON.stringify({ download: { prompt_for_download: true } }));

const ctx = await chromium.launchPersistentContext(userDir, {
  channel: "chromium",
  headless: true,
  env: { ...process.env, VIDKEEP_TEST_PICK_DIR: outDir },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
try {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 60000 });
  const extId = new URL(sw.url()).host;
  const ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${extId}/ui/popup.html`);
  const send = async (m) => {
    const r = await ui.evaluate((x) => chrome.runtime.sendMessage(x), m);
    if (!r?.ok) throw new Error(`${m.type}: ${r?.error}`);
    return r.result;
  };
  const browserDownloads = () => ui.evaluate(async () => (await chrome.downloads.search({})).map((d) => d.filename || d.url.slice(0, 60)));
  const st0 = (await send({ type: "ui.getState", tabId: -1 })).settings;
  check(st0.saveAs, `기본 설정: 다운로드 전에 저장 위치 묻기 = ${st0.saveAs}`);

  async function detect(url, kind) {
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.evaluate(() => document.querySelector("video")?.play().catch(() => {}));
    const tabId = await ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url.startsWith(u))?.id, url.split("&")[0]);
    for (let i = 0; i < 90; i++) {
      await sleep(i ? 1000 : 1500);
      const m = (await send({ type: "ui.getState", tabId })).media.find((x) => (!kind || x.kind === kind) && !x.blockedReason && x.variants.length);
      if (m) return { page, tabId, m };
    }
    throw new Error(`${url}: 영상 감지 실패`);
  }
  async function waitJob(tabId, jobId) {
    let j;
    for (let i = 0; i < 300; i++) {
      j = (await send({ type: "ui.getState", tabId })).jobs.find((x) => x.jobId === jobId);
      if (["done", "error", "canceled"].includes(j?.state)) break;
      await sleep(1000);
    }
    return j;
  }
  function verify(name, j) {
    const exists = !!j.localPath && fs.existsSync(j.localPath);
    const inOut = exists && path.dirname(j.localPath).toLowerCase() === outDir.toLowerCase();
    let probe = "";
    let decodeOk = false;
    if (exists) {
      probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name:format=duration", "-of", "csv=p=0", j.localPath]).toString().trim().replace(/\r?\n/g, " ");
      decodeOk = !(spawnSync("ffmpeg", ["-v", "error", "-i", j.localPath, "-f", "null", "-"], { encoding: "utf8" }).stderr ?? "").trim();
    }
    check(j.state === "done" && inOut && decodeOk && !j.warnings?.length, name, `상태 ${j.state} ${j.error ?? ""} | 저장 ${j.localPath ?? "-"} | ${probe}${j.warnings?.length ? " | 경고 " + j.warnings.join(" ") : ""}`);
  }

  const low = (vs) => vs.filter((x) => !x.audioOnly).sort((a, b) => (a.height ?? 0) - (b.height ?? 0))[0] ?? vs[0];
  const cases = [
    ["HLS (엔진 변환) → 고른 위치", base + "/page/hls-ts", low],
    ["DASH (영상·음성 병합) → 고른 위치", base + "/page/dash", low],
    ["MP4 단일 파일 → 고른 위치", base + "/page/mp4", (vs) => vs[0]],
  ];
  if (withYouTube) cases.push(["유튜브 → 고른 위치", "https://www.youtube.com/watch?v=jNQXAC9IVRw", low, "youtube"]);
  for (const [name, url, pick, kind] of cases) {
    const { page, tabId, m } = await detect(url, kind);
    const r = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: pick(m.variants).id });
    verify(name, await waitJob(tabId, r.jobId));
    await page.close();
  }

  // 대기열 모두 받기: 폴더 한 번 고르기 + 같은 이름은 번호 붙이기
  const mp4 = await detect(base + "/page/mp4");
  let firstPath;
  for (let round = 1; round <= 2; round++) {
    await send({ type: "ui.queueAdd", tabId: mp4.tabId, mediaId: mp4.m.id, variantId: mp4.m.variants[0].id });
    const s = await send({ type: "ui.queueStart" });
    const jobs = (await send({ type: "ui.getState", tabId: mp4.tabId })).jobs.sort((a, b) => b.createdAt - a.createdAt);
    const j = await waitJob(mp4.tabId, jobs[0].jobId);
    verify(`대기열 모두 받기 ${round}회차 (시작 ${s.started}개)`, j);
    // 앞 시나리오가 페이지 제목을 언제 읽었는지에 따라 첫 번호가 달라지므로, 2회차가 1회차와 다른 번호 붙은 이름인지 본다
    if (round === 1) firstPath = j.localPath;
    else check(/ \(\d+\)\.mp4$/.test(j.localPath ?? "") && j.localPath !== firstPath && fs.existsSync(firstPath ?? ""), "같은 이름이 있으면 덮어쓰지 않고 번호 붙여 저장", `${firstPath} → ${j.localPath}`);
  }

  const dl = await browserDownloads();
  check(dl.length === 0, "브라우저 다운로드를 한 번도 쓰지 않음 (= 브라우저 저장 창이 뜰 일이 없음)", dl.length ? dl.join(", ") : "브라우저 다운로드 0건");
  const parts = fs.readdirSync(outDir).filter((f) => f.endsWith(".part"));
  check(parts.length === 0, "임시 조각 파일이 남지 않음", parts.join(", "));
  console.log("저장 폴더 내용:", fs.readdirSync(outDir).join(", "));
} finally {
  await ctx.close();
  server.close();
  fs.rmSync(userDir, { recursive: true, force: true });
  fs.rmSync(outDir, { recursive: true, force: true });
  // 컴패니언 기록에서 시험 폴더 지우기
  try {
    const f = path.join(process.env.LOCALAPPDATA, "VidKeep", "companion.json");
    const s = JSON.parse(fs.readFileSync(f, "utf8"));
    const bad = (p) => typeof p === "string" && p.toLowerCase().startsWith(outDir.toLowerCase());
    s.targets = (s.targets || []).filter((p) => !bad(p));
    s.folders = (s.folders || []).filter((p) => !bad(p));
    if (bad(s.lastDir)) delete s.lastDir;
    fs.writeFileSync(f, JSON.stringify(s));
  } catch {}
}
console.log(fails ? `실패 ${fails}건` : "모두 통과");
process.exit(fails ? 1 : 0);
