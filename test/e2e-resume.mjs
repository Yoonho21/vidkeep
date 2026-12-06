// 이어받기 종단 간 시험 (Chromium, 임시 프로필): 단일 파일을 받는 도중 브라우저를 껐다 켠 뒤 이어받는다
//   node test/e2e-resume.mjs                (공개 빌드)
//   VK_DIST=dist-personal/chrome node test/e2e-resume.mjs
//   VK_CONC=1 node test/e2e-resume.mjs      (나눠 받지 않고 연결 하나로 받는 경우)
// 확인하는 것: 다시 켜면 작업이 "멈춤(이어받기 가능)"으로 남음, 이어받으면 남은 부분만 받음, 결과 파일이 원본과 같음,
//             목록에서 지우면 받다 만 임시 파일도 지워짐
import { chromium } from "playwright";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BIG, startServer } from "./server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ext = process.env.VK_DIST ? path.resolve(process.env.VK_DIST) : path.join(root, "dist", "chrome");
const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-res-"));
const browserDl = fs.mkdtempSync(path.join(os.tmpdir(), "vk-resdl-"));
const pickDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-respick-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex").slice(0, 16);
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};

async function launch() {
  const ctx = await chromium.launchPersistentContext(userDir, {
    channel: "chromium",
    headless: true,
    env: { ...process.env, VIDKEEP_TEST_PICK_DIR: pickDir },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
    viewport: { width: 1000, height: 800 },
  });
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
  return { ctx, ui, send };
}

let ctx;
try {
  // 1) 받기 시작 → 30% 쯤에서 브라우저 끄기
  let b = await launch();
  ctx = b.ctx;
  const page = await ctx.newPage();
  await page.goto(`${base}/page/big`);
  const tabId = await b.ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, `${base}/page/big`);
  let m;
  for (let i = 0; i < 40 && !m; i++) {
    await sleep(500);
    m = (await b.send({ type: "ui.getState", tabId })).media.find((x) => x.kind === "http" && x.variants.length);
  }
  if (!m) throw new Error("큰 파일 감지 실패");
  if (process.env.VK_CONC) await b.send({ type: "ui.setSettings", patch: { segmentConcurrency: Number(process.env.VK_CONC) } });
  const { jobId } = await b.send({ type: "ui.download", tabId, mediaId: m.id, variantId: m.variants[0].id });
  // 목록에서 지울 작업 하나 더 (지우면 받다 만 임시 파일도 지워져야 함)
  const { jobId: dropId } = await b.send({ type: "ui.download", tabId, mediaId: m.id, variantId: m.variants[0].id });
  let pct = 0;
  for (let i = 0; i < 120 && pct < 30; i++) {
    await sleep(250);
    pct = (await b.send({ type: "ui.getState", tabId: -1 })).jobs.find((j) => j.jobId === jobId)?.percent ?? 0;
  }
  check(pct >= 30 && pct < 90, "받는 도중(30% 이상)에 브라우저 끄기", `${pct.toFixed(1)}%`);
  await sleep(800); // 진행 기록이 디스크에 저장될 시간
  await ctx.close();
  const sentBefore = server.stats.bigBytes;

  // 2) 다시 켜면 멈춘 작업이 이어받기 가능으로 남아 있어야 한다
  b = await launch();
  ctx = b.ctx;
  let j;
  for (let i = 0; i < 20 && !j; i++) {
    j = (await b.send({ type: "ui.getState", tabId: -1 })).jobs.find((x) => x.jobId === jobId);
    if (!j) await sleep(300);
  }
  check(j?.state === "error" && j?.interrupted === "resume", "다시 켜면 '멈춤(이어받기)'으로 남음", `${j?.state} / ${j?.interrupted} / ${j?.error}`);
  const opfs = await b.ui.evaluate(async () => {
    const out = [];
    for await (const [name] of (await navigator.storage.getDirectory()).entries()) out.push(name);
    return out;
  });
  check(opfs.some((n) => n.startsWith(`vkr-${jobId}`)), "받던 임시 파일이 남아 있음", opfs.join(", "));
  await b.send({ type: "ui.removeJob", jobId: dropId });
  let gone = false;
  for (let i = 0; i < 20 && !gone; i++) {
    await sleep(300);
    gone = !(await b.ui.evaluate(async () => {
      const out = [];
      for await (const [name] of (await navigator.storage.getDirectory()).entries()) out.push(name);
      return out;
    })).some((n) => n.startsWith(`vkr-${dropId}`));
  }
  check(gone, "멈춘 작업을 목록에서 지우면 받다 만 임시 파일도 지움");

  // 3) 이어받기 → 남은 부분만 받고, 결과가 원본과 같아야 한다
  const r = await b.send({ type: "ui.retry", jobId });
  check(r === jobId, "이어받기는 같은 작업 번호로 이어짐", String(r));
  for (let i = 0; i < 160; i++) {
    j = (await b.send({ type: "ui.getState", tabId: -1 })).jobs.find((x) => x.jobId === jobId);
    if (j && ["done", "error", "canceled"].includes(j.state)) break;
    await sleep(250);
  }
  const sentAfter = server.stats.bigBytes - sentBefore;
  check(j?.state === "done", "이어받기 완료", `${j?.state} ${j?.error ?? ""}`);
  check(sentAfter < BIG.length * 0.85, "남은 부분만 받음 (처음부터 다시 받지 않음)", `다시 켠 뒤 보낸 양 ${(sentAfter / 1048576).toFixed(1)}MB / 전체 ${(BIG.length / 1048576).toFixed(0)}MB`);
  let file = j?.localPath;
  if (!file && j?.downloadId != null) file = (await b.ui.evaluate((id) => chrome.downloads.search({ id }), j.downloadId))[0]?.filename;
  const data = file && fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
  check(data.length === BIG.length && sha(data) === sha(BIG), "결과 파일이 원본과 같음 (크기·해시)", `${file} · ${data.length}B`);
  await sleep(500);
  const opfs2 = await b.ui.evaluate(async () => {
    const out = [];
    for await (const [name] of (await navigator.storage.getDirectory()).entries()) out.push(name);
    return out;
  });
  check(!opfs2.some((n) => n.startsWith("vkr-")), "끝나면 임시 파일을 지움", opfs2.join(", ") || "없음");
  const unfinished = (await b.ui.evaluate(() => chrome.storage.local.get("unfinished"))).unfinished ?? [];
  check(!unfinished.some((x) => x.jobId === jobId), "끝난 작업은 '끝나지 않은 작업' 기록에서 빠짐");
} catch (e) {
  fails++;
  console.log("FAIL  예외:", e?.stack || e);
} finally {
  await ctx?.close().catch(() => {});
  server.close();
  for (const d of [userDir, browserDl, pickDir]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
}
console.log(fails ? `\n실패 ${fails}개` : "\n모두 통과");
process.exit(fails ? 1 : 0);
