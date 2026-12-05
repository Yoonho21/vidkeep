// AI(MCP) 연결 종단 간 시험 (개인용 빌드, Chromium 임시 프로필, 컴패니언 등록 필요)
//   node test/e2e-mcp.mjs
// 1) 브라우저 없이: mcp.mjs를 띄워 initialize, tools/list, url_info, url_download
// 2) 브라우저 연동: 확장 설정에서 AI 연결을 켜고 list_tabs → list_media → download_media → get_job, 대기열, 설정
// 3) AI 연결을 끄면 브라우저 도구가 거절되는지
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ext = path.join(root, "dist-personal", "chrome");
const shots = path.join(root, "test", "screenshots");
const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-mcp-"));
const browserDl = fs.mkdtempSync(path.join(os.tmpdir(), "vk-mcpdl-"));
const directDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-mcpdirect-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};

// ---------- MCP 클라이언트 (stdio) ----------
function startMcp() {
  const proc = spawn(process.execPath, [path.join(root, "companion", "mcp.mjs")], { stdio: ["pipe", "pipe", "pipe"] });
  const waiters = new Map();
  let buf = "";
  let seq = 1;
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiters.get(m.id)?.(m);
      waiters.delete(m.id);
    }
  });
  proc.stderr.on("data", () => {});
  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = seq++;
      const t = setTimeout(() => reject(new Error(`${method} 시간 초과`)), 90_000);
      waiters.set(id, (m) => {
        clearTimeout(t);
        resolve(m);
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  /** 도구를 부르고 {ok, data, text}로 돌려준다 */
  const tool = async (name, args = {}) => {
    const m = await request("tools/call", { name, arguments: args });
    if (m.error) return { ok: false, text: m.error.message };
    const text = m.result.content?.[0]?.text ?? "";
    let data;
    try {
      data = JSON.parse(text);
    } catch {}
    return { ok: !m.result.isError, data, text };
  };
  return { proc, request, tool, notify: (method) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n") };
}

const mcp = startMcp();
let ctx;
try {
  // ---------- 1) 프로토콜과 브라우저 없이 받기 ----------
  const init = await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "0" } });
  check(init.result?.serverInfo?.name === "vidkeep" && init.result.protocolVersion === "2025-06-18", "initialize", JSON.stringify(init.result?.serverInfo));
  mcp.notify("notifications/initialized");
  const list = await mcp.request("tools/list");
  const names = list.result.tools.map((t) => t.name);
  check(names.length >= 25 && names.includes("download_media") && names.includes("url_download"), `tools/list (${names.length}개)`, names.join(", "));
  check(list.result.tools.every((t) => t.inputSchema?.type === "object" && t.description), "모든 도구에 설명과 입력 형식이 있음");
  const unknown = await mcp.request("nope/method");
  check(unknown.error?.code === -32601, "없는 메서드는 -32601");

  const st0 = await mcp.tool("vidkeep_status");
  check(st0.ok && st0.data.direct.ytdlp === true, "vidkeep_status: yt-dlp 찾음", `브라우저 연결: ${st0.data?.browser?.connected}`);

  const info = await mcp.tool("url_info", { url: `${base}/page/mp4` });
  check(info.ok && info.data && !info.data.playlist, "url_info (브라우저 없이)", info.ok ? `${info.data.title} · ${info.data.site}` : info.text);
  const bad = await mcp.tool("url_download", { url: "file:///C:/Windows/win.ini" });
  check(!bad.ok && /http/.test(bad.text), "url_download: http(s)가 아니면 거절", bad.text);
  const dl = await mcp.tool("url_download", { url: `${base}/page/mp4`, folder: directDir, filename: "direct-clip" });
  check(dl.ok && dl.data?.id, "url_download 시작", dl.text.slice(0, 200));
  let dj;
  for (let i = 0; i < 60; i++) {
    dj = (await mcp.tool("url_jobs", { id: dl.data?.id })).data;
    if (dj && dj.state !== "downloading") break;
    await sleep(500);
  }
  const df = dj?.files?.[0];
  check(dj?.state === "done" && df && fs.existsSync(df) && fs.statSync(df).size > 10000, "url_download 완료 (브라우저 없이)", df ? `${df} (${fs.existsSync(df) ? fs.statSync(df).size : 0} B)` : JSON.stringify(dj));

  // ---------- 2) 브라우저 연동 ----------
  ctx = await chromium.launchPersistentContext(userDir, {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
    viewport: { width: 1000, height: 800 },
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 30000 });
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
  // 꺼진 상태에서는 브라우저 도구가 연결 오류
  await send({ type: "ui.setSettings", patch: { saveAs: false } });
  const off = await mcp.tool("list_tabs");
  check(!off.ok && /AI 연결/.test(off.text), "AI 연결이 꺼져 있으면 브라우저 도구 거절", off.text.slice(0, 120));

  await send({ type: "ui.setSettings", patch: { aiControl: true } });
  let ai;
  for (let i = 0; i < 40; i++) {
    ai = (await send({ type: "ui.getState", tabId: -1 })).ai;
    if (ai?.listening) break;
    await sleep(250);
  }
  check(ai?.listening === true, "AI 연결 켜기 → 컴패니언이 통로를 엶", JSON.stringify(ai));

  const page = await ctx.newPage();
  await page.goto(`${base}/page/hls-ts`);
  await page.evaluate(() => document.querySelector("video")?.play().catch(() => {}));
  await page.bringToFront();
  const tabs = await mcp.tool("list_tabs");
  const tab = tabs.data?.find?.((t) => t.url === `${base}/page/hls-ts`);
  check(tabs.ok && tab, "list_tabs", tabs.ok ? `${tabs.data.length}개, 대상 탭 ${tab?.tabId}` : tabs.text);
  let media;
  for (let i = 0; i < 30; i++) {
    media = await mcp.tool("list_media", { tabId: tab?.tabId });
    if (media.data?.media?.some((m) => m.downloadable)) break;
    await sleep(500);
  }
  const mm = media.data?.media?.find((m) => m.downloadable);
  check(!!mm && mm.variants.length >= 2, "list_media: 영상과 화질 목록", mm ? `${mm.title} · ${mm.variants.map((v) => v.label).join(" / ")}` : media.text);

  const d1 = await mcp.tool("download_media", { tabId: tab?.tabId, mediaId: mm?.mediaId, maxHeight: 400 });
  check(d1.ok && /360p/.test(d1.data?.variant), "download_media (maxHeight 400 → 360p)", d1.text.slice(0, 200));
  let job;
  for (let i = 0; i < 120; i++) {
    job = (await mcp.tool("get_job", { jobId: d1.data?.jobId })).data;
    if (job && ["done", "error", "canceled"].includes(job.state)) break;
    await sleep(500);
  }
  check(job?.state === "done" && job.byAi === true && job.path && fs.existsSync(job.path), "get_job: 완료, AI 표시, 저장 경로", `${job?.state} · ${job?.path} · ${job?.error ?? ""}`);
  const uiJob = (await send({ type: "ui.getState", tabId: -1 })).jobs.find((j) => j.jobId === d1.data?.jobId);
  check(uiJob?.byAi === true, "팝업 상태에도 AI 표시(byAi)가 전달됨");

  // 대기열
  const q1 = await mcp.tool("queue_add", { tabId: tab?.tabId, mediaId: mm?.mediaId });
  const q2 = await mcp.tool("queue_add", { tabId: tab?.tabId, mediaId: mm?.mediaId });
  check(q1.ok && q1.data.added && q2.ok && q2.data.alreadyQueued, "queue_add: 담기, 두 번 불러도 빠지지 않음");
  const ql = await mcp.tool("queue_list");
  check(ql.ok && ql.data.length === 1, "queue_list", JSON.stringify(ql.data?.map((q) => q.title)));
  const qs = await mcp.tool("queue_start");
  check(qs.ok && qs.data.started === 1, "queue_start (폴더 창 없이)", qs.text.slice(0, 120));
  for (let i = 0; i < 120; i++) {
    const a = (await mcp.tool("list_jobs", { state: "active" })).data;
    if (a && !a.length) break;
    await sleep(500);
  }
  const done = (await mcp.tool("list_jobs", { state: "done" })).data;
  check(done?.length === 2, "list_jobs: 두 작업 완료", done?.map((j) => j.filename).join(" | "));

  // 설정
  const s1 = await mcp.tool("set_settings", { maxConcurrent: 2 });
  check(s1.ok && s1.data.maxConcurrent === 2, "set_settings: 동시 다운로드 수");
  const s2 = await mcp.tool("set_settings", { saveAs: true });
  check(!s2.ok && /바꿀 수 없는/.test(s2.text), "set_settings: 저장 위치 묻기는 AI가 못 바꿈", s2.text.slice(0, 100));
  const s3 = await mcp.tool("set_settings", { aiControl: false });
  check(!s3.ok, "set_settings: AI 연결 자체는 AI가 못 끔");
  const st1 = await mcp.tool("vidkeep_status");
  check(st1.data?.browser?.connected === true && st1.data.browser.browser === "chrome", "vidkeep_status: 브라우저 연결됨", JSON.stringify(st1.data?.browser));

  // 설정 화면 캡처 (AI 연결 켜짐)
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 420, height: 900 });
  await pop.goto(`chrome-extension://${extId}/ui/popup.html?view=jobs`);
  await sleep(600);
  await pop.click("#btn-settings");
  await sleep(300);
  fs.mkdirSync(shots, { recursive: true });
  await pop.screenshot({ path: path.join(shots, "ai-settings.png"), fullPage: true });

  // ---------- 3) 끄기 ----------
  await send({ type: "ui.setSettings", patch: { aiControl: false } });
  await sleep(500);
  const off2 = await mcp.tool("list_tabs");
  check(!off2.ok, "AI 연결을 끄면 연결이 끊기고 거절됨", off2.text.slice(0, 120));
} catch (e) {
  fails++;
  console.log("FAIL  예외:", e?.stack || e);
} finally {
  mcp.proc.kill();
  await ctx?.close().catch(() => {});
  server.close();
  for (const d of [userDir, browserDl, directDir]) fs.rmSync(d, { recursive: true, force: true });
}
console.log(fails ? `\n실패 ${fails}개` : "\n모두 통과");
process.exit(fails ? 1 : 0);
