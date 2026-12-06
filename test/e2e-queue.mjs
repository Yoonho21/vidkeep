// 대기열 종단 간 시험 (Chromium, 임시 프로필)
//   공개 빌드:   node test/e2e-queue.mjs
//   개인용 빌드: VK_DIST=dist-personal/chrome node test/e2e-queue.mjs  (컴패니언 등록 필요, 폴더 선택 창은 띄우지 않음)
import { chromium } from "playwright";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ext = process.env.VK_DIST ? path.resolve(process.env.VK_DIST) : path.join(root, "dist", "chrome");
const personal = /personal/.test(ext);
const shots = path.join(root, "test", "screenshots");
const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-q-"));
const browserDl = fs.mkdtempSync(path.join(os.tmpdir(), "vk-qdl-"));
const pickDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-qpick-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};

// 개인용: 컴패니언이 폴더 선택 창을 띄우지 않고 pickDir을 고른 것으로 처리한다 (화면에 창이 뜨지 않음)
const ctx = await chromium.launchPersistentContext(userDir, {
  channel: "chromium",
  headless: true,
  env: { ...process.env, VIDKEEP_TEST_PICK_DIR: pickDir },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  viewport: { width: 1000, height: 800 },
});
try {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 60000 });
  const extId = new URL(sw.url()).host;
  const ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${extId}/ui/popup.html`);
  const cdp = await ctx.newCDPSession(ui);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: browserDl, eventsEnabled: true });
  const send = async (m) => {
    const r = await ui.evaluate((x) => chrome.runtime.sendMessage(x), m);
    if (!r?.ok) throw new Error(`${m.type}: ${r?.error}`);
    return r.result;
  };
  const getState = (tabId = -1) => send({ type: "ui.getState", tabId });

  // 1) 세 탭에서 영상 감지
  const pages = {};
  for (const p of ["hls-ts", "dash", "mp4"]) {
    const page = await ctx.newPage();
    await page.goto(`${base}/page/${p}`);
    await page.evaluate(() => document.querySelector("video")?.play().catch(() => {}));
    const tabId = await ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, `${base}/page/${p}`);
    let m;
    for (let i = 0; i < 30 && !m; i++) {
      await sleep(500);
      m = (await getState(tabId)).media.find((x) => !x.blockedReason && x.variants.length);
    }
    if (!m) throw new Error(`${p}: 감지 실패`);
    pages[p] = { page, tabId, m };
  }

  // 2) 담기 (HLS는 가장 낮은 화질), 토글, 순서, 화질 바꾸기
  const hls = pages["hls-ts"];
  const low = [...hls.m.variants].filter((v) => !v.audioOnly).sort((a, b) => (a.height ?? 0) - (b.height ?? 0))[0];
  let r = await send({ type: "ui.queueAdd", tabId: hls.tabId, mediaId: hls.m.id, variantId: hls.m.variants[0].id });
  check(r.added && r.position === 1, "HLS 담기 → 1번");
  r = await send({ type: "ui.queueAdd", tabId: pages.dash.tabId, mediaId: pages.dash.m.id, variantId: pages.dash.m.variants[0].id });
  r = await send({ type: "ui.queueAdd", tabId: pages.mp4.tabId, mediaId: pages.mp4.m.id, variantId: pages.mp4.m.variants[0].id });
  check(r.position === 3, "다른 탭 영상 2개 더 담기 → 3개");
  r = await send({ type: "ui.queueAdd", tabId: pages.mp4.tabId, mediaId: pages.mp4.m.id, variantId: pages.mp4.m.variants[0].id });
  check(r.added === false && (await getState()).queue.length === 2, "같은 영상 다시 누르면 빠짐 (토글)");
  await send({ type: "ui.queueAdd", tabId: pages.mp4.tabId, mediaId: pages.mp4.m.id, variantId: pages.mp4.m.variants[0].id });
  let q = (await getState()).queue;
  await send({ type: "ui.queueMove", qid: q[2].qid, delta: -1 });
  q = (await getState()).queue;
  check(q.map((x) => x.kind).join(",") === "hls,http,dash", "순서 바꾸기 (MP4를 위로)", q.map((x) => x.kind).join(","));
  await send({ type: "ui.queueSetVariant", qid: q[0].qid, variantId: low.id });
  q = (await getState()).queue;
  check(q[0].variantId === low.id, `HLS 화질 바꾸기 → ${low.label}`);
  const added = await send({ type: "ui.queueAddAll", tabId: hls.tabId });
  check(added.added === 0, "모두 담기: 이미 담긴 영상은 다시 담지 않음");

  // 3) 화면 캡처: 찾은 영상(담음 표시, 아래 막대) / 대기열 탭
  for (const [view, file, tab] of [["media", "queue-media", hls.tabId], ["queue", "queue-list", hls.tabId]]) {
    const pop = await ctx.newPage();
    await pop.setViewportSize({ width: 420, height: 560 });
    await pop.goto(`chrome-extension://${extId}/ui/popup.html?tab=${tab}&view=${view}`);
    await sleep(900);
    await pop.screenshot({ path: path.join(shots, `${file}.png`) });
    await pop.close();
  }

  // 4) 모두 받기
  const start = await send({ type: "ui.queueStart" });
  check(start.started === 3 && !start.failed.length && (await getState()).queue.length === 0, "모두 받기 → 작업 3개 시작, 대기열 비워짐", JSON.stringify(start));
  let jobs;
  for (let i = 0; i < 240; i++) {
    jobs = (await getState()).jobs;
    if (jobs.length >= 3 && jobs.every((j) => ["done", "error", "canceled"].includes(j.state))) break;
    await sleep(1000);
  }
  for (const j of jobs) {
    let file = j.localPath;
    if (!file && j.downloadId != null) file = await ui.evaluate(async (id) => (await chrome.downloads.search({ id }))[0]?.filename, j.downloadId);
    let probe = "";
    let decodeOk = false;
    if (file && fs.existsSync(file)) {
      probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name:format=duration", "-of", "csv=p=0", file]).toString().trim().replace(/\r?\n/g, " ");
      const errs = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"], { encoding: "utf8" }).stderr ?? "";
      decodeOk = !errs.trim();
    }
    const inPick = !personal || (file && path.dirname(file).toLowerCase() === pickDir.toLowerCase());
    check(j.state === "done" && decodeOk && inPick && !j.warnings?.length, `받기 완료: ${j.filename}`, `${j.state} ${j.error ?? ""} | ${file ?? "-"} | ${probe}${j.warnings?.length ? " | 경고 " + j.warnings.join(" ") : ""}`);
  }
  // 5) 같은 영상을 다시 담아 같은 폴더로 받으면 번호가 붙어야 함 (개인용)
  if (personal) {
    await send({ type: "ui.queueAdd", tabId: pages.mp4.tabId, mediaId: pages.mp4.m.id, variantId: pages.mp4.m.variants[0].id });
    await send({ type: "ui.queueStart" });
    let j;
    for (let i = 0; i < 60; i++) {
      j = (await getState()).jobs.sort((a, b) => b.createdAt - a.createdAt)[0];
      if (["done", "error"].includes(j.state)) break;
      await sleep(1000);
    }
    check(j.state === "done" && / \(2\)\.mp4$/.test(j.localPath ?? ""), "같은 이름이 있으면 번호 붙여 저장", j.localPath ?? j.error);
    console.log("저장 폴더:", fs.readdirSync(pickDir).join(", "));
  }
  // 6) 다운로드 탭 캡처
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 420, height: 600 });
  await pop.goto(`chrome-extension://${extId}/ui/popup.html?tab=${hls.tabId}&view=jobs`);
  await sleep(900);
  await pop.screenshot({ path: path.join(shots, "queue-jobs.png") });
  if (personal) {
    const dl = await ui.evaluate(async () => (await chrome.downloads.search({})).length);
    check(dl === 0, "브라우저 다운로드를 쓰지 않음 (브라우저 저장 창 없음)", `브라우저 다운로드 ${dl}건`);
  }
} finally {
  await ctx.close();
  server.close();
  for (const d of [userDir, browserDl, pickDir]) fs.rmSync(d, { recursive: true, force: true });
  // 컴패니언 기록에서 시험 폴더 지우기
  try {
    const f = path.join(process.env.LOCALAPPDATA, "VidKeep", "companion.json");
    const s = JSON.parse(fs.readFileSync(f, "utf8"));
    const bad = (p) => typeof p === "string" && p.toLowerCase().startsWith(pickDir.toLowerCase());
    s.targets = (s.targets || []).filter((p) => !bad(p));
    s.folders = (s.folders || []).filter((p) => !bad(p));
    fs.writeFileSync(f, JSON.stringify(s));
  } catch {}
}
console.log(fails ? `실패 ${fails}건` : "모두 통과");
process.exit(fails ? 1 : 0);
