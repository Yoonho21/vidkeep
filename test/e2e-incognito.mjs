// 시크릿 창 분리 종단 간 시험 (Chromium, 임시 프로필)
//   node test/e2e-incognito.mjs                (공개 빌드)
//   VK_DIST=dist-personal/chrome node test/e2e-incognito.mjs
// 확인하는 것: 시크릿 창과 일반 창의 대기열·작업 목록이 서로 보이지 않음, 디스크 기록에 시크릿 작업이 없음,
//             시크릿 창을 모두 닫으면 시크릿 목록과 브라우저 다운로드 기록이 지워짐
import { chromium } from "playwright";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ext = process.env.VK_DIST ? path.resolve(process.env.VK_DIST) : path.join(root, "dist", "chrome");
const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-inc-"));
const browserDl = fs.mkdtempSync(path.join(os.tmpdir(), "vk-incdl-"));
// 개인용 빌드: 컴패니언이 저장 창을 띄우지 않고 이 폴더를 고른 것으로 처리한다
const pickDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-incpick-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};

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

  // 1) 확장 관리 페이지에서 "시크릿 모드에서 허용" 켜기 (켜면 확장이 다시 시작된다)
  const mgr = await ctx.newPage();
  await mgr.goto(`chrome://extensions/?id=${extId}`);
  await mgr.locator("#allow-incognito").click();
  await sleep(1500);
  await mgr.close();

  const ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${extId}/ui/popup.html`);
  const cdp = await ctx.newCDPSession(ui);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: browserDl, eventsEnabled: true });
  const send = async (m) => {
    const r = await ui.evaluate((x) => chrome.runtime.sendMessage(x), m);
    if (!r?.ok) throw new Error(`${m.type}: ${r?.error}`);
    return r.result;
  };
  const getState = (tabId) => send({ type: "ui.getState", tabId });
  const allowed = await ui.evaluate(() => chrome.extension.isAllowedIncognitoAccess());
  check(allowed, "시험 준비: 시크릿 모드 허용 켬");

  // 2) 일반 탭과 시크릿 창에서 같은 종류의 영상 감지
  const normal = await ctx.newPage();
  await normal.goto(`${base}/page/mp4`);
  await normal.evaluate(() => document.querySelector("video")?.play().catch(() => {}));
  const privWin = await ui.evaluate((u) => chrome.windows.create({ incognito: true, url: u }).then((w) => w.id), `${base}/page/mp4?p=1`);
  const tabIdOf = (u, incognito) => ui.evaluate(async ([u, inc]) => (await chrome.tabs.query({})).find((t) => t.url === u && t.incognito === inc)?.id, [u, incognito]);
  const detect = async (tabId) => {
    for (let i = 0; i < 40; i++) {
      const s = await getState(tabId);
      const m = s.media.find((x) => !x.blockedReason && x.variants.length);
      if (m) return { s, m };
      await sleep(500);
    }
    throw new Error(`탭 ${tabId}: 감지 실패`);
  };
  let normalTab, privTab;
  for (let i = 0; i < 20 && !(normalTab && privTab); i++) {
    normalTab = await tabIdOf(`${base}/page/mp4`, false);
    privTab = await tabIdOf(`${base}/page/mp4?p=1`, true);
    if (!(normalTab && privTab)) await sleep(500);
  }
  check(normalTab && privTab, "일반 탭과 시크릿 탭 열기", `${normalTab} / ${privTab}`);
  const n = await detect(normalTab);
  const p = await detect(privTab);
  check(n.s.incognito === false && p.s.incognito === true, "팝업 상태: 시크릿 창 여부를 구분", `${n.s.incognito} / ${p.s.incognito}`);

  // 3) 대기열: 각자 하나씩 담으면 서로 보이지 않는다
  await send({ type: "ui.queueAdd", tabId: normalTab, mediaId: n.m.id, variantId: n.m.variants[0].id });
  const pr = await send({ type: "ui.queueAdd", tabId: privTab, mediaId: p.m.id, variantId: p.m.variants[0].id });
  const qn = (await getState(normalTab)).queue;
  const qp = (await getState(privTab)).queue;
  check(qn.length === 1 && !qn[0].incognito, "일반 창 대기열에는 일반 항목만", JSON.stringify(qn.map((q) => q.title)));
  check(qp.length === 1 && qp[0].incognito && pr.position === 1, "시크릿 창 대기열에는 시크릿 항목만 (순번도 따로)", JSON.stringify(qp.map((q) => q.title)));
  await sleep(600);
  const diskQueue = (await ui.evaluate(() => chrome.storage.local.get("queue"))).queue ?? [];
  check(diskQueue.length === 1 && !diskQueue[0].incognito, "디스크 대기열에 시크릿 항목이 없음", `${diskQueue.length}개`);
  await send({ type: "ui.queueClear", incognito: true });
  check((await getState(privTab)).queue.length === 0 && (await getState(normalTab)).queue.length === 1, "시크릿 창에서 대기열 비우기는 일반 대기열을 건드리지 않음");
  await send({ type: "ui.queueClear", incognito: false });

  // 4) 받기: 시크릿 작업은 일반 창 목록·디스크 기록에 없다
  const pj = await send({ type: "ui.download", tabId: privTab, mediaId: p.m.id, variantId: p.m.variants[0].id });
  const nj = await send({ type: "ui.download", tabId: normalTab, mediaId: n.m.id, variantId: n.m.variants[0].id });
  for (let i = 0; i < 60; i++) {
    const all = [...(await getState(normalTab)).jobs, ...(await getState(privTab)).jobs];
    if ([pj.jobId, nj.jobId].every((id) => all.find((j) => j.jobId === id)?.state === "done")) break;
    await sleep(500);
  }
  const jn = (await getState(normalTab)).jobs;
  const jp = (await getState(privTab)).jobs;
  check(jn.some((j) => j.jobId === nj.jobId && j.state === "done") && !jn.some((j) => j.jobId === pj.jobId), "일반 창 다운로드 목록에 시크릿 작업이 없음", jn.map((j) => `${j.jobId}:${j.state}`).join(", "));
  check(jp.some((j) => j.jobId === pj.jobId && j.state === "done") && !jp.some((j) => j.jobId === nj.jobId), "시크릿 창 다운로드 목록에는 시크릿 작업만", jp.map((j) => `${j.jobId}:${j.state}`).join(", "));
  await sleep(600);
  const history = (await ui.evaluate(() => chrome.storage.local.get("history"))).history ?? [];
  check(history.some((j) => j.jobId === nj.jobId) && !history.some((j) => j.jobId === pj.jobId), "디스크 기록(끝난 작업)에 시크릿 작업이 없음", history.map((j) => j.jobId).join(", "));

  // 4-2) 쿠키: 확장은 일반 프로필로 요청하므로, 시크릿 작업이 일반 창의 쿠키를 보내거나 받은 쿠키를 일반 창에 저장하면 안 된다
  await normal.evaluate(() => (document.cookie = "who=normal; path=/"));
  const openPrivTab = async (pathq) => {
    await ui.evaluate(([w, u]) => chrome.tabs.create({ windowId: w, url: u }), [privWin, `${base}${pathq}`]);
    let id;
    for (let i = 0; i < 20 && !id; i++) {
      await sleep(400);
      id = await tabIdOf(`${base}${pathq}`, true);
    }
    return id;
  };
  const downloadAndWait = async (tabId, m) => {
    const { jobId } = await send({ type: "ui.download", tabId, mediaId: m.id, variantId: m.variants[0].id });
    for (let i = 0; i < 60; i++) {
      const j = (await getState(tabId)).jobs.find((x) => x.jobId === jobId);
      if (j && ["done", "error", "canceled"].includes(j.state)) return j;
      await sleep(500);
    }
  };
  const extReqs = (tag) => server.stats.requests.filter((r) => r.tag === tag && r.dest !== "video");
  // 시크릿 탭에 쿠키가 없는 경우: 일반 창의 who=normal이 붙으면 안 됨
  const cTab = await openPrivTab("/page/mp4c");
  const cm = (await detect(cTab)).m;
  const cj = await downloadAndWait(cTab, cm);
  const cr = extReqs("c");
  check(cj?.state === "done" && cr.length > 0 && !cr.some((r) => r.cookie.includes("who=normal")), "시크릿 받기에 일반 창 쿠키가 붙지 않음", `${cj?.state} · 확장 요청 ${cr.length}개 · ${cr.map((r) => r.cookie || "(없음)").join(" | ")}`);
  const normalJar = await normal.evaluate(() => document.cookie);
  check(normalJar.includes("who=normal") && !normalJar.includes("leak"), "시크릿 받기에서 받은 쿠키가 일반 창에 저장되지 않음", normalJar);
  // 시크릿 탭에 쿠키가 있는 경우: 시크릿 쿠키는 그대로 다시 붙어야 함 (로그인이 필요한 사이트)
  const bTab = await openPrivTab("/page/mp4b");
  const bm = (await detect(bTab)).m;
  const bj = await downloadAndWait(bTab, bm);
  const br = extReqs("b");
  check(bj?.state === "done" && br.length > 0 && br.every((r) => r.cookie.includes("who=private")) && !br.some((r) => r.cookie.includes("who=normal")), "시크릿 탭의 쿠키는 그대로 다시 붙음 (일반 창 쿠키 없이)", `${bj?.state} · ${br.map((r) => r.cookie || "(없음)").join(" | ")}`);

  // 5) 시크릿 창을 모두 닫으면 시크릿 목록·브라우저 다운로드 기록이 지워진다 (파일은 남음)
  const privDl = jp.find((j) => j.jobId === pj.jobId)?.downloadId;
  // 받은 파일의 출처 표시(Zone.Identifier)에 사이트 주소가 없어야 한다
  const privJob = jp.find((j) => j.jobId === pj.jobId);
  let privFile = privJob?.localPath;
  if (!privFile && privDl != null) privFile = (await ui.evaluate((id) => chrome.downloads.search({ id }), privDl))[0]?.filename;
  let zone = "";
  try {
    zone = fs.readFileSync(`${privFile}:Zone.Identifier`, "utf8");
  } catch {}
  console.log(`      (참고) 시크릿 파일 출처 표시: ${zone.replace(/\r?\n/g, " ").trim() || "없음"}`);
  check(privFile && !zone.includes("127.0.0.1"), "시크릿 파일의 출처 표시에 사이트 주소가 없음", privFile);
  await ui.evaluate((id) => chrome.windows.remove(id), privWin);
  let sess;
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    sess = (await ui.evaluate(() => chrome.storage.session.get("jobs"))).jobs ?? [];
    if (!sess.some((j) => j.incognito)) break;
  }
  check(!sess.some((j) => j.incognito) && sess.some((j) => j.jobId === nj.jobId), "시크릿 창을 닫으면 시크릿 작업이 지워지고 일반 작업은 남음", `${sess.length}개`);
  const dls = await ui.evaluate(() => chrome.downloads.search({}));
  check(privDl == null || !dls.some((d) => d.id === privDl), "브라우저 다운로드 기록에서도 시크릿 다운로드가 지워짐", `남은 기록 ${dls.length}개`);
  // 개인용 빌드는 "저장 위치 묻기"가 기본으로 켜져 컴패니언이 직접 저장하므로 브라우저 다운로드 기록이 원래 없다
  if (!/personal/.test(ext)) check(dls.some((d) => d.exists !== false && /mp4/i.test(d.filename)), "일반 다운로드 기록은 남음");
} catch (e) {
  fails++;
  console.log("FAIL  예외:", e?.stack || e);
} finally {
  await ctx.close().catch(() => {});
  server.close();
  for (const d of [userDir, browserDl, pickDir]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
}
console.log(fails ? `\n실패 ${fails}개` : "\n모두 통과");
process.exit(fails ? 1 : 0);
