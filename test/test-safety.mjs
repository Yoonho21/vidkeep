// 안전장치 시험: 파일 열기 제한, 로그 가리기·크기 제한, AI 저장 폴더·쿠키 제한, 웹 페이지발 ui 요청 거부
//   node test/test-safety.mjs
// 다운로드 폴더 아래 VidKeep-safety-test 폴더를 만들었다가 끝나면 지운다.
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkOutFolder, downloadsDir, isOpenableMedia, redactUrls } from "../companion/lib.mjs";
import { startServer } from "./server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let fails = 0;
const check = (ok, name, detail = "") => {
  if (!ok) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
const throws = (fn) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 1) 공통 함수 ----------
check(redactUrls("download https://rr1.example.com/v.m3u8?sig=SECRET&exp=1 끝") === "download https://rr1.example.com/v.m3u8?… 끝", "redactUrls: ? 뒤 토큰을 가림");
check(redactUrls('"https://a.b/c#frag=TOKEN"').includes("TOKEN") === false, "redactUrls: # 뒤도 가림");
check(redactUrls("https://a.b/c d:\\x") === "https://a.b/c d:\\x", "redactUrls: 쿼리 없는 주소와 경로는 그대로");
check(isOpenableMedia("a.mp4") && isOpenableMedia("B.M4A") && isOpenableMedia("x.mkv"), "열기 허용: mp4 / m4a / mkv");
check(!isOpenableMedia("evil.bat") && !isOpenableMedia("x.exe") && !isOpenableMedia("y.cmd") && !isOpenableMedia("z.lnk") && !isOpenableMedia("v.mp4.exe"), "열기 거부: bat / exe / cmd / lnk / mp4.exe");

const home = os.homedir();
const sysRoot = process.env.SystemRoot || "C:\\Windows";
const startup = path.join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
check(checkOutFolder(path.join(home, "Videos", "강의")) === path.join(home, "Videos", "강의"), "저장 폴더 허용: 사용자 폴더 아래");
check(checkOutFolder("D:\\Videos") === "D:\\Videos", "저장 폴더 허용: 다른 드라이브");
check(checkOutFolder(path.join(os.tmpdir(), "vk-x")) === path.join(os.tmpdir(), "vk-x"), "저장 폴더 허용: 사용자 TEMP 아래");
check(throws(() => checkOutFolder(path.join(os.tmpdir(), "..", "Microsoft"))), "저장 폴더 거부: TEMP에서 ..로 빠져나가기");
for (const [p, name] of [
  [sysRoot, "Windows"],
  [path.join(sysRoot, "Temp"), "Windows\\Temp"],
  [process.env.ProgramFiles, "Program Files"],
  [startup, "시작프로그램"],
  [path.join(process.env.LOCALAPPDATA, "VidKeep"), "AppData\\Local"],
  ["C:\\", "C 드라이브 루트"],
  ["C:\\Tools", "C: 사용자 폴더 밖"],
  [path.join(home, "Videos", "..", "AppData", "Roaming"), "..로 돌아 AppData"],
  ["\\\\server\\share", "네트워크 경로"],
  ["Videos", "상대 경로"],
])
  check(throws(() => checkOutFolder(p)), `저장 폴더 거부: ${name}`);

// ---------- 2) 컴패니언: 파일 열기, 로그 ----------
const dl = downloadsDir();
const testDir = path.join(dl, "VidKeep-safety-test");
fs.mkdirSync(testDir, { recursive: true });
const pctFile = path.join(testDir, "100% 실화 %TEMP% & 시험.mp4");
const batFile = path.join(testDir, "evil.bat");
fs.writeFileSync(pctFile, "x");
fs.writeFileSync(batFile, "@echo off\r\necho should-not-run\r\n");
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "vk-safety-"));
const outside = path.join(tmpHome, "밖.mp4");
fs.writeFileSync(outside, "x");
const openLog = path.join(tmpHome, "opened.txt");
// 로그는 TEMP 아래에 쓰므로 시험용 TEMP를 준다. 1MB 넘는 기존 로그를 만들어 넘기기를 확인한다
const logFile = path.join(tmpHome, "vidkeep-companion.log");
fs.writeFileSync(logFile, "x".repeat(1024 * 1024 + 10));

const host = spawn(process.execPath, [path.join(root, "companion", "host.mjs")], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, TEMP: tmpHome, TMP: tmpHome, VIDKEEP_TEST_OPEN_LOG: openLog, VIDKEEP_NO_AUTOUPDATE: "1" },
});
let buf = Buffer.alloc(0);
const waiters = new Map();
host.stdout.on("data", (c) => {
  buf = Buffer.concat([buf, c]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const m = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
    buf = buf.subarray(4 + len);
    if (m.id != null && waiters.has(m.id)) waiters.get(m.id)(m), waiters.delete(m.id);
  }
});
let nid = 1;
const req = (cmd, extra = {}) => {
  const id = nid++;
  const body = Buffer.from(JSON.stringify({ id, cmd, ...extra }));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  host.stdin.write(Buffer.concat([head, body]));
  return new Promise((r) => waiters.set(id, r));
};

const ping = await req("ping");
check(ping.ok && ping.result.version === "1.5.1", "컴패니언 1.5.1", JSON.stringify(ping.result?.version));
const o1 = await req("open", { path: pctFile });
await sleep(200);
const opened = fs.existsSync(openLog) ? fs.readFileSync(openLog, "utf8").trim() : "";
check(o1.ok && opened === pctFile, "열기: 제목에 % & 가 있어도 경로가 그대로 전달됨", opened);
const o2 = await req("open", { path: batFile });
check(!o2.ok && /영상·음성/.test(o2.error), "열기 거부: 다운로드 폴더 안의 .bat", o2.error);
const o3 = await req("open", { path: outside });
check(!o3.ok, "열기 거부: 다운로드 폴더 밖", o3.error);
const o4 = await req("open", { path: "VidKeep-safety-test\\evil.bat" });
check(!o4.ok, "열기 거부: 상대 경로", o4.error);
const o5 = await req("open", { path: testDir });
check(!o5.ok, "열기 거부: 폴더", o5.error);
const linesOpened = fs.readFileSync(openLog, "utf8").trim().split(/\r?\n/);
check(linesOpened.length === 1, "거부된 요청은 아무것도 열지 않음", `열린 수 ${linesOpened.length}`);

// 로그: 주소 쿼리 가리기 (유튜브 정보 요청은 기록하지 않으므로 받기를 시작했다가 바로 취소)
const secretUrl = "https://www.youtube.com/watch?v=jNQXAC9IVRw&si=SECRET_TOKEN_123";
const d = await req("download", { jobId: "s1", url: secretUrl, height: 144, subfolder: "VidKeep-safety-test", filename: "로그 시험" });
check(d.ok, "로그 시험용 받기 시작", d.error || "");
await sleep(1500);
await req("cancel", { jobId: "s1" });
await sleep(1500);
const logText = fs.readFileSync(logFile, "utf8");
check(fs.existsSync(logFile + ".old"), "로그: 1MB를 넘으면 .old로 넘김");
check(fs.statSync(logFile).size < 100 * 1024, "로그: 새 로그는 작게 다시 시작", `${fs.statSync(logFile).size} bytes`);
check(logText.includes("youtube.com/watch?…") && !logText.includes("SECRET_TOKEN_123"), "로그: 주소의 토큰이 기록되지 않음");
host.stdin.end();
await sleep(500);

// ---------- 3) MCP: 저장 폴더·쿠키 제한 ----------
const mcp = spawn(process.execPath, [path.join(root, "companion", "mcp.mjs")], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, VIDKEEP_NO_AUTOUPDATE: "1" } });
let mbuf = "";
const mwait = new Map();
let mseq = 1;
mcp.stdout.setEncoding("utf8");
mcp.stdout.on("data", (x) => {
  mbuf += x;
  let i;
  while ((i = mbuf.indexOf("\n")) >= 0) {
    const m = JSON.parse(mbuf.slice(0, i));
    mbuf = mbuf.slice(i + 1);
    mwait.get(m.id)?.(m);
    mwait.delete(m.id);
  }
});
const rpc = (method, params = {}) =>
  new Promise((r) => {
    const id = mseq++;
    mwait.set(id, r);
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
const tool = async (name, args) => {
  const m = await rpc("tools/call", { name, arguments: args });
  return { isError: m.result?.isError === true, text: m.result?.content?.[0]?.text ?? m.error?.message ?? "" };
};
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "safety-test", version: "1" } });
const url = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
for (const [folder, name] of [
  [sysRoot, "Windows"],
  [startup, "시작프로그램"],
  ["C:\\", "C 드라이브 루트"],
]) {
  const r = await tool("url_download", { url, folder });
  check(r.isError && /저장할 수 없습니다|사용자 폴더/.test(r.text), `url_download 거부: ${name} 폴더`, r.text);
}
check(!fs.existsSync(path.join(sysRoot, "jNQXAC9IVRw")), "거부된 폴더에는 아무것도 만들지 않음");
const c1 = await tool("url_download", { url, cookiesFromBrowser: "firefox:C:\\Users\\someone\\profile" });
check(c1.isError && /cookiesFromBrowser/.test(c1.text), "url_download 거부: 쿠키에 프로필 경로 지정", c1.text);
const c2 = await tool("url_info", { url, cookiesFromBrowser: "--exec calc" });
check(c2.isError && /cookiesFromBrowser/.test(c2.text), "url_info 거부: 쿠키에 이상한 값", c2.text);
mcp.stdin.end();

// ---------- 4) 확장: 웹 페이지에서 보낸 ui 요청 거부 ----------
const server = await startServer(0);
const base = `http://127.0.0.1:${server.address().port}`;
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "vk-safety-br-"));
const ext = path.join(root, "dist-personal", "chrome");
const ctx = await chromium.launchPersistentContext(userDir, { channel: "chromium", headless: true, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 15000 });
const extId = new URL(sw.url()).host;
const page = await ctx.newPage();
await page.goto(`${base}/page/hls-ts`);
await sleep(1000);
const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, `${base}/page/hls-ts`);
// 웹 페이지 안(콘텐츠 스크립트와 같은 격리 환경)에서 ui 요청을 보낸다
const fromPage = await sw.evaluate(
  async (id) => (await chrome.scripting.executeScript({ target: { tabId: id }, func: () => chrome.runtime.sendMessage({ type: "ui.getState", tabId: -1 }) }))[0]?.result,
  tabId,
);
check(fromPage && fromPage.ok === false && /허용되지 않은/.test(fromPage.error), "웹 페이지에서 보낸 ui 요청 거부", JSON.stringify(fromPage));
const ui = await ctx.newPage();
await ui.goto(`chrome-extension://${extId}/ui/popup.html`);
const fromUi = await ui.evaluate(() => chrome.runtime.sendMessage({ type: "ui.getState", tabId: -1 }));
check(fromUi && fromUi.ok === true, "확장 페이지(팝업)의 ui 요청은 그대로 동작");
await ctx.close();
server.close();

// ---------- 정리 (이 시험이 만든 것만) ----------
await sleep(500);
for (const p of [testDir, tmpHome, userDir]) {
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    console.log("정리 실패:", p, e.message);
  }
}
console.log(fails ? `\n실패 ${fails}개` : "\n모두 통과");
process.exit(fails ? 1 : 0);
