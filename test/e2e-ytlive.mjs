// yt-dlp 자동 확인 + yt-dlp 라이브 녹화 시험 (개인용 빌드, Chromium, 등록된 컴패니언 사용)
//  1. 목록 밖 사이트의 영상 페이지 → 컴패니언이 yt-dlp로 받을 수 있는지 확인해 "추천" 항목을 올린다
//  2. 그 생방송을 녹화하면 yt-dlp 녹화기가 브라우저와 따로 녹화한다
//  3. 브라우저를 닫아도 녹화는 이어진다 (.ts 파일이 계속 커짐)
//  4. 브라우저를 다시 켜면 녹화 중으로 다시 보이고, 끝내면 MP4로 저장된다
// 시험 서버의 가짜 라이브는 yt-dlp 범용 처리기로만 읽히므로 VIDKEEP_TEST_GENERIC=1로 시험할 때만 허용한다.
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
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-ytlive-"));
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-ytlive-out-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
const launch = () =>
  chromium.launchPersistentContext(userDir, {
    channel: "chromium",
    headless: true,
    env: { ...process.env, VIDKEEP_TEST_PICK_DIR: outDir, VIDKEEP_TEST_GENERIC: "1" },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
const tsSize = () => fs.readdirSync(outDir).filter((f) => f.endsWith(".ts")).reduce((n, f) => n + fs.statSync(path.join(outDir, f)).size, 0);

async function open(ctx) {
  let [sw] = ctx.serviceWorkers();
  sw ??= await ctx.waitForEvent("serviceworker", { timeout: 60000 });
  const extId = new URL(sw.url()).host;
  const ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${extId}/ui/popup.html`);
  return { ui, extId, send: (m) => ui.evaluate((x) => chrome.runtime.sendMessage(x), m) };
}

let ctx = await launch();
let jobId;
try {
  let { ui, extId, send } = await open(ctx);
  await send({ type: "ui.setSettings", patch: { saveAs: true, autoYtdlp: true } });
  const page = await ctx.newPage();
  await page.goto(`${base}/page/ytlive`, { waitUntil: "load" });
  const tabId = await ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url.startsWith(u))?.id, `${base}/page/ytlive`);
  let m;
  for (let i = 0; i < 60 && !m; i++) {
    m = (await send({ type: "ui.getState", tabId })).result.media.find((x) => x.ytdlpAuto);
    if (!m) await sleep(500);
  }
  check(m && m.preferred && m.live && m.kind === "youtube", "자동 확인: 목록 밖 사이트에 yt-dlp 추천 항목(생방송)", m ? `${m.site} 추천=${m.preferred} 생방송=${m.live} 화질 ${m.variants.length}개` : "없음");
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 420, height: 460 });
  await pop.goto(`chrome-extension://${extId}/ui/popup.html?tab=${tabId}`);
  await sleep(800);
  await pop.screenshot({ path: path.join(root, "test", "screenshots", "ytdlp-auto-live.png") });
  await pop.close();

  const r = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: m.variants[0].id });
  if (!r.ok) throw new Error(r.error);
  jobId = r.result.jobId;
  await sleep(7000);
  const s1 = tsSize();
  const j1 = (await send({ type: "ui.getState", tabId })).result.jobs.find((x) => x.jobId === jobId);
  check(s1 > 0 && j1?.state === "downloading" && j1.live, "yt-dlp 녹화 시작 (.ts에 바로 씀)", `${s1} 바이트, ${j1?.state}`);

  // 브라우저 닫기
  await ctx.close();
  ctx = undefined;
  await sleep(7000);
  const s2 = tsSize();
  check(s2 > s1, "브라우저를 닫아도 녹화가 이어짐", `${s1} → ${s2} 바이트`);

  // 다시 켜기
  ctx = await launch();
  ({ ui, send } = await open(ctx));
  let j2;
  for (let i = 0; i < 20; i++) {
    j2 = (await send({ type: "ui.getState" })).result.jobs.find((x) => x.jobId === jobId);
    if (j2?.state === "downloading" && j2.bytes > s2) break;
    await sleep(500);
  }
  check(j2?.state === "downloading" && j2.bytes > 0, "다시 켜면 녹화 중으로 보임", `${j2?.state} ${j2?.bytes} 바이트 ${j2?.error ?? ""}`);
  await send({ type: "ui.stopLive", jobId });
  let j3;
  for (let i = 0; i < 60; i++) {
    j3 = (await send({ type: "ui.getState" })).result.jobs.find((x) => x.jobId === jobId);
    if (["done", "error", "canceled"].includes(j3?.state)) break;
    await sleep(500);
  }
  let dur = NaN;
  try {
    dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", j3.localPath]).toString().trim());
  } catch {}
  check(j3?.state === "done" && /\.mp4$/i.test(j3.localPath ?? "") && dur > 15 && tsSize() === 0, "녹화 끝내기 → MP4로 저장, .ts 정리", `${j3?.state} ${j3?.error ?? ""} ${j3?.localPath} ${dur.toFixed?.(1)}초`);
  check(j3?.startedAt > 0, "yt-dlp 녹화도 녹화 시작 시각 기록 (녹화 시간 표시)", String(j3?.startedAt ?? "없음"));

  // 로그인이 필요한 방송: yt-dlp는 영상 조각을 받지 못해 실패 → 같은 페이지의 브라우저 녹화로 바꿔 이어서 녹화
  const lp = await ctx.newPage();
  await lp.goto(`${base}/page/ytlive-login`, { waitUntil: "load" });
  const ltab = await ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url.startsWith(u))?.id, `${base}/page/ytlive-login`);
  let lm, bm;
  for (let i = 0; i < 60 && !(lm && bm); i++) {
    const media = (await send({ type: "ui.getState", tabId: ltab })).result.media;
    lm = media.find((x) => x.ytdlpAuto);
    bm = media.find((x) => x.live && x.kind !== "youtube");
    if (!(lm && bm)) await sleep(500);
  }
  check(!!lm && !!bm, "로그인 방송: yt-dlp 추천 항목과 브라우저 항목이 모두 보임", `${lm?.kind ?? "없음"} / ${bm?.kind ?? "없음"}`);
  const lr = await send({ type: "ui.download", tabId: ltab, mediaId: lm.id, variantId: lm.variants[0].id });
  let failed, swapped;
  for (let i = 0; i < 120; i++) {
    const jobs = (await send({ type: "ui.getState", tabId: ltab })).result.jobs;
    failed = jobs.find((x) => x.jobId === lr.result?.jobId);
    swapped = jobs.find((x) => x.tabId === ltab && x.live && x.kind !== "youtube");
    if (failed?.state === "error" && swapped?.state === "downloading") break;
    await sleep(500);
  }
  check(failed?.state === "error" && /브라우저 녹화로 바꿨습니다/.test(failed.error ?? "") && swapped?.state === "downloading", "yt-dlp가 실패하면 브라우저 녹화로 바꿔 이어서 녹화", `${failed?.state}: ${failed?.error ?? ""} | 새 녹화: ${swapped?.state ?? "없음"}`);
  if (swapped) {
    await sleep(4000);
    await send({ type: "ui.stopLive", jobId: swapped.jobId });
    let sj;
    for (let i = 0; i < 60; i++) {
      sj = (await send({ type: "ui.getState", tabId: ltab })).result.jobs.find((x) => x.jobId === swapped.jobId);
      if (["done", "error", "canceled"].includes(sj?.state)) break;
      await sleep(500);
    }
    check(sj?.state === "done", "바꾼 브라우저 녹화도 저장됨", `${sj?.state} ${sj?.error ?? ""}`);
  }
} finally {
  // 녹화기가 남아 있으면 멈춘다
  const recJob = jobId && path.join(process.env.LOCALAPPDATA, "VidKeep", "rec", `${jobId}.job.json`);
  if (recJob && fs.existsSync(recJob)) fs.writeFileSync(recJob.replace(/job\.json$/, "cancel"), "");
  await ctx?.close();
  server.close();
  await sleep(2500);
  fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5 });
  fs.rmSync(userDir, { recursive: true, force: true, maxRetries: 5 });
}
console.log(fails ? `실패 ${fails}개` : "모두 통과");
process.exit(fails ? 1 : 0);
