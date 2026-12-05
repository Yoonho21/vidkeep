#!/usr/bin/env node
// VidKeep 통합 설치·업데이트·제거 (Windows, 현재 사용자만, 관리자 권한 불필요).
// 배포 압축 파일의 "설치.cmd"/"제거.cmd"가 이 파일을 실행한다.
//
//  1) 도구 확인: 없는 것만 winget으로 설치하고, 있는 것은 필요한 만큼만 올린다
//       yt-dlp  없으면 설치 / 있으면 항상 최신으로 (자체 업데이트 → 안 되면 winget)
//       ffmpeg  없을 때만 설치 (병합에만 쓰여 버전 영향이 거의 없음)
//       deno    없으면 설치 / 있으면 최신으로
//       Node.js 최소 버전보다 낮을 때만 올림 (다른 프로젝트도 쓰므로)
//  2) 컴패니언·Chrome 확장 폴더를 %LOCALAPPDATA%\VidKeep\app에 복사하고 브라우저에 등록
//     (압축을 푼 폴더를 지워도 계속 동작한다. 업데이트는 덮어쓰기)
//  3) AI 연결: Claude Code(claude mcp add), Claude Desktop 설정 파일에 VidKeep MCP 서버 등록
//  4) 브라우저 안내: Chrome 확장 페이지·Firefox 설치 창 열기
//
// 옵션: --yes (묻지 않고 기본값), --dry-run (계획만 보여 줌), --uninstall,
//       --skip-tools, --no-register, --no-mcp, --no-browser, --dest <폴더> (시험용 설치 위치)
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { STORE_DIR, findExe, runQuiet, updateYtdlp, wingetOk } from "./lib.mjs";

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const optVal = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};
const YES = has("--yes");
const DRY = has("--dry-run");
const MIN_NODE = 18;

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const APP = path.resolve(optVal("--dest") || path.join(STORE_DIR, "app"));
const CUSTOM_DEST = !!optVal("--dest");
const COMPANION_FILES = ["host.mjs", "lib.mjs", "mcp.mjs", "install.mjs", "setup.mjs", "chrome-key.mjs", "chrome-key.pub.b64"];

// ---------- 화면 ----------
const line = (s = "") => console.log(s);
const title = (s) => line(`\n== ${s} ==`);
const pad = (s, n) => {
  // 한글은 두 칸으로 센다
  const w = [...String(s)].reduce((a, c) => a + (/[ᄀ-ᇿ　-鿿가-힯＀-￯]/.test(c) ? 2 : 1), 0);
  return String(s) + " ".repeat(Math.max(1, n - w));
};
let rl;
async function ask(q, def = true) {
  if (YES || DRY || !process.stdin.isTTY) return def;
  rl ??= readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${q} ${def ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
  if (!a) return def;
  return ["y", "yes", "ㅛ", "예", "네", "응"].includes(a);
}

// ---------- 공통 ----------
const outOf = (exe, args) => {
  try {
    return execFileSync(exe, args, { encoding: "utf8", windowsHide: true, timeout: 30000, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    return `${e.stdout || ""}${e.stderr || ""}`;
  }
};
const samePath = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const inside = (p, dir) => {
  const r = path.relative(path.resolve(dir), path.resolve(p));
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
};
function readJson(f) {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return undefined;
  }
}
function hostVersion(dir) {
  try {
    return fs.readFileSync(path.join(dir, "host.mjs"), "utf8").match(/const VERSION = "([^"]+)"/)?.[1];
  } catch {
    return undefined;
  }
}
const hasWinget = () => spawnSync("winget", ["--version"], { encoding: "utf8", windowsHide: true }).status === 0;
const wingetArgs = (verb, id) => [verb, "--id", id, "-e", "--silent", "--disable-interactivity", "--accept-source-agreements", "--accept-package-agreements"];
async function winget(verb, id) {
  const r = await runQuiet("winget", wingetArgs(verb, id), 15 * 60e3);
  return { ok: wingetOk(r.code), code: r.code, out: r.out };
}
const wingetManaged = (id) => {
  const r = spawnSync("winget", ["list", "--id", id, "-e", "--accept-source-agreements", "--disable-interactivity"], { encoding: "utf8", windowsHide: true, timeout: 60000 });
  return r.status === 0 && r.stdout.toLowerCase().includes(id.toLowerCase());
};
const appPath = (exe) => {
  for (const hive of ["HKCU", "HKLM"]) {
    const o = outOf("reg", ["query", `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`, "/ve"]);
    const m = o.match(/REG_SZ\s+(.+?)\s*$/m);
    if (m && fs.existsSync(m[1].replace(/"/g, ""))) return m[1].replace(/"/g, "");
  }
  return undefined;
};
function claudeCli() {
  const cands = [];
  for (const d of (process.env.PATH || "").split(path.delimiter)) if (d) cands.push(path.join(d, "claude.exe"), path.join(d, "claude.cmd"));
  cands.push(path.join(os.homedir(), ".local", "bin", "claude.exe"), path.join(process.env.APPDATA || "", "npm", "claude.cmd"));
  return cands.find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}
function runClaude(cli, args) {
  // .cmd는 셸을 거쳐야 실행된다. 인자는 모두 큰따옴표로 감싼다
  const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;
  const r = cli.toLowerCase().endsWith(".cmd")
    ? spawnSync([q(cli), ...args.map(q)].join(" "), { shell: true, encoding: "utf8", windowsHide: true, timeout: 120000 })
    : spawnSync(cli, args, { encoding: "utf8", windowsHide: true, timeout: 120000 });
  return { ok: r.status === 0, out: `${r.stdout || ""}${r.stderr || ""}`.trim() };
}
const CLAUDE_JSON = path.join(os.homedir(), ".claude.json");
const DESKTOP_JSON = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
const mcpScriptOf = (entry) => (Array.isArray(entry?.args) ? entry.args.find((a) => /mcp\.mjs$/i.test(String(a))) : undefined);

// ---------- 배포 파일 찾기 ----------
function sources() {
  const chrome = [path.join(root, "chrome"), path.join(root, "dist-personal", "chrome")].find((d) => fs.existsSync(path.join(d, "manifest.json")));
  const version = chrome ? readJson(path.join(chrome, "manifest.json"))?.version : undefined;
  const xpiName = `vidkeep-${version}-personal-firefox-signed.xpi`;
  const xpi = [path.join(root, "firefox", xpiName), path.join(root, "release", xpiName)].find((f) => fs.existsSync(f));
  return { chrome, version, xpi };
}

// ---------- 도구 계획 ----------
function detectTools() {
  const yt = findExe("yt-dlp");
  const ff = findExe("ffmpeg");
  const de = findExe("deno");
  return {
    node: process.versions.node,
    ytdlp: yt && { path: yt, ver: outOf(yt, ["--version"]).trim().split(/\r?\n/)[0] || "있음" },
    ffmpeg: ff && { path: ff, ver: outOf(ff, ["-version"]).match(/ffmpeg version (\S+)/)?.[1] || "있음" },
    deno: de && { path: de, ver: outOf(de, ["--version"]).match(/deno (\S+)/)?.[1] || "있음" },
  };
}

function toolPlan(t, wingetOn) {
  const plan = [];
  const need = (label, id) => ({
    label,
    run: async () => {
      if (!wingetOn) return { ok: false, msg: "winget이 없어 설치하지 못했어요 (Microsoft Store의 '앱 설치 관리자' 필요)" };
      const r = await winget("install", id);
      return r.ok ? { ok: true, msg: "설치함" } : { ok: false, msg: `설치 실패 (winget 코드 ${r.code >>> 0})` };
    },
  });

  // Node.js: 이 설치 프로그램이 돌고 있으니 있다. 너무 낮을 때만 올린다
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor >= MIN_NODE) plan.push({ name: "Node.js", now: `v${t.node}`, action: `그대로 (${MIN_NODE} 이상이면 충분)` });
  else
    plan.push({
      name: "Node.js",
      now: `v${t.node}`,
      action: "LTS로 올림",
      run: async () => {
        if (!wingetOn || !wingetManaged("OpenJS.NodeJS.LTS")) return { ok: false, msg: "직접 설치한 Node라 올리지 못했어요. https://nodejs.org 에서 LTS를 설치하세요" };
        const r = await winget("upgrade", "OpenJS.NodeJS.LTS");
        return r.ok ? { ok: true, msg: "올림 (이 창을 닫고 다시 실행하면 새 버전을 써요)" } : { ok: false, msg: `업데이트 실패 (winget 코드 ${r.code >>> 0})` };
      },
    });

  // yt-dlp: 항상 최신
  if (!t.ytdlp) plan.push({ name: "yt-dlp", now: "없음", action: "설치", ...need("yt-dlp", "yt-dlp.yt-dlp") });
  else
    plan.push({
      name: "yt-dlp",
      now: t.ytdlp.ver,
      action: "최신으로 업데이트",
      run: async () => {
        const r = await updateYtdlp();
        if (!r.ok) return { ok: false, msg: `업데이트 실패, 지금 버전 사용 (${r.error || "원인 불명"})` };
        return { ok: true, msg: r.before === r.after ? `이미 최신 (${r.after})` : `${r.before} → ${r.after}` };
      },
    });

  // ffmpeg: 없을 때만
  if (!t.ffmpeg) plan.push({ name: "ffmpeg", now: "없음", action: "설치", ...need("ffmpeg", "Gyan.FFmpeg") });
  else plan.push({ name: "ffmpeg", now: t.ffmpeg.ver.replace(/-full_build.*|-essentials.*/, ""), action: "그대로 (없을 때만 설치)" });

  // deno: 최신으로
  if (!t.deno) plan.push({ name: "deno", now: "없음", action: "설치", ...need("deno", "DenoLand.Deno") });
  else
    plan.push({
      name: "deno",
      now: t.deno.ver,
      action: "최신으로 업데이트",
      run: async () => {
        if (wingetOn && wingetManaged("DenoLand.Deno")) {
          const r = await winget("upgrade", "DenoLand.Deno");
          if (r.ok) {
            const after = outOf(findExe("deno") || t.deno.path, ["--version"]).match(/deno (\S+)/)?.[1];
            return { ok: true, msg: after && after !== t.deno.ver ? `${t.deno.ver} → ${after}` : `이미 최신 (${t.deno.ver})` };
          }
          return { ok: false, msg: `업데이트 실패, 지금 버전 사용 (winget 코드 ${r.code >>> 0})` };
        }
        const r = await runQuiet(t.deno.path, ["upgrade"], 10 * 60e3);
        if (r.code !== 0) return { ok: false, msg: "직접 설치한 deno라 자체 업데이트를 시도했지만 실패했어요. 지금 버전 사용" };
        const after = outOf(t.deno.path, ["--version"]).match(/deno (\S+)/)?.[1];
        return { ok: true, msg: after && after !== t.deno.ver ? `${t.deno.ver} → ${after}` : `이미 최신 (${t.deno.ver})` };
      },
    });
  return plan;
}

// ---------- 이미 설치된 브라우저 확장 찾기 ----------
// Chromium 계열은 프로필의 Preferences에 압축 해제 확장의 폴더 경로가 남는다 (읽기만 한다)
const EXT_ID = "cmojmnjkkojgjgelepmbfnoplljnmhhk";
function chromiumBrowsers() {
  const L = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], L].filter(Boolean);
  const list = [
    { name: "Chrome", data: "Google/Chrome/User Data", exe: "Google/Chrome/Application/chrome.exe", page: "chrome://extensions/" },
    { name: "Brave", data: "BraveSoftware/Brave-Browser/User Data", exe: "BraveSoftware/Brave-Browser/Application/brave.exe", page: "brave://extensions/" },
    { name: "Brave Origin", data: "BraveSoftware/Brave-Origin/User Data", exe: "BraveSoftware/Brave-Origin/Application/brave.exe", page: "brave://extensions/" },
    { name: "Edge", data: "Microsoft/Edge/User Data", exe: "Microsoft/Edge/Application/msedge.exe", page: "edge://extensions/" },
  ];
  const out = [];
  for (const b of list) {
    const exe = roots.map((r) => path.join(r, b.exe)).find((p) => fs.existsSync(p));
    if (!exe) continue;
    const ud = path.join(L, b.data);
    const installs = [];
    let profiles = [];
    try {
      profiles = fs.readdirSync(ud).filter((d) => d === "Default" || /^Profile \d+$/.test(d));
    } catch {}
    for (const prof of profiles) {
      for (const f of ["Secure Preferences", "Preferences"]) {
        const e = readJson(path.join(ud, prof, f))?.extensions?.settings?.[EXT_ID];
        if (e?.path) {
          installs.push({ profile: prof, path: e.path });
          break;
        }
      }
    }
    out.push({ ...b, exe, installs });
  }
  return out;
}
function firefoxInstalls() {
  const dir = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Mozilla", "Firefox", "Profiles");
  const found = [];
  try {
    for (const prof of fs.readdirSync(dir)) {
      const a = readJson(path.join(dir, prof, "extensions.json"))?.addons?.find((x) => x.id === "vidkeep@local.dev");
      if (a) found.push({ profile: prof, version: a.version, active: a.active });
    }
  } catch {}
  return found;
}

// ---------- 설치 ----------
/** 내용이 같으면 건너뛰고, 다르면 덮어쓴다. 다른 프로그램이 잡고 있어 못 쓰면 경고만 모은다 */
const copyWarnings = [];
function copyIfChanged(s, d) {
  try {
    const a = fs.readFileSync(s);
    try {
      if (fs.statSync(d).size === a.length && fs.readFileSync(d).equals(a)) return;
    } catch {}
    fs.writeFileSync(d, a);
  } catch (e) {
    copyWarnings.push(`${d} (${e.code || e.message})`);
  }
}

/**
 * dst를 src와 같게 맞춘다. 폴더 자체는 지우지 않는다: 브라우저가 켜져 있으면 컴패니언이
 * 이 폴더를 작업 폴더로 쓰고 있어 폴더 삭제가 EPERM으로 실패하기 때문이다. 파일은 덮어쓴다.
 * keep: dst에만 있어도 지우지 않을 이름 (install.mjs가 만드는 등록 파일 등)
 */
function syncDir(src, dst, { files, keep = [] } = {}) {
  fs.mkdirSync(dst, { recursive: true });
  const names = files || fs.readdirSync(src);
  for (const n of names) {
    const s = path.join(src, n);
    const d = path.join(dst, n);
    if (fs.statSync(s).isDirectory()) syncDir(s, d);
    else copyIfChanged(s, d);
  }
  for (const n of fs.readdirSync(dst)) {
    if (names.includes(n) || keep.includes(n)) continue;
    try {
      fs.rmSync(path.join(dst, n), { recursive: true, force: true });
    } catch {}
  }
}

function copyApp(src) {
  fs.mkdirSync(APP, { recursive: true });
  // 컴패니언: 등록 파일(vidkeep-host.cmd, manifests)은 install.mjs가 다시 만든다
  const comp = path.join(APP, "companion");
  syncDir(here, comp, { files: COMPANION_FILES, keep: ["vidkeep-host.cmd", "manifests"] });
  // Chrome 확장 폴더 (브라우저를 다시 켜면 새 버전을 읽는다)
  const chrome = path.join(APP, "chrome");
  syncDir(src.chrome, chrome);
  // Firefox 설치 파일
  const ffDir = path.join(APP, "firefox");
  if (src.xpi) syncDir(path.dirname(src.xpi), ffDir, { files: [path.basename(src.xpi)] });
  else fs.rmSync(ffDir, { recursive: true, force: true });
  // 압축을 푼 폴더 없이도 지울 수 있게 제거 파일을 둔다.
  // 실행 중에 이 폴더가 지워지므로, 먼저 TEMP에 복사본을 만들어 그쪽에서 실행한다 (경로는 고정으로 적어 둔다)
  const uninstallCmd = [
    "@echo off",
    "chcp 65001 >nul",
    `if not "%~1"=="--copied" copy /y "%~f0" "%TEMP%\\vidkeep-uninstall.cmd" >nul & "%TEMP%\\vidkeep-uninstall.cmd" --copied`,
    "title VidKeep 제거",
    'cd /d "%TEMP%"',
    `"${process.execPath}" "${path.join(APP, "companion", "setup.mjs")}" --uninstall${CUSTOM_DEST ? ` --dest "${APP}"` : ""}`,
    "echo.",
    "pause",
    "",
  ].join("\r\n");
  fs.writeFileSync(path.join(APP, "제거.cmd"), uninstallCmd);
  return { comp, chrome, xpi: src.xpi ? path.join(ffDir, path.basename(src.xpi)) : undefined };
}

function register(comp) {
  execFileSync(process.execPath, [path.join(comp, "install.mjs"), "--from-setup"], { stdio: "inherit" });
}

function mcpPlan(script) {
  const items = [];
  const cli = claudeCli();
  if (cli) {
    const cur = mcpScriptOf(readJson(CLAUDE_JSON)?.mcpServers?.vidkeep);
    if (samePath(cur, script)) items.push({ name: "Claude Code", now: "등록됨", action: "그대로" });
    else
      items.push({
        name: "Claude Code",
        now: cur ? "다른 경로로 등록됨" : "등록 안 됨",
        action: cur ? "새 경로로 고침" : "등록",
        run: async () => {
          if (cur) runClaude(cli, ["mcp", "remove", "vidkeep", "-s", "user"]);
          const r = runClaude(cli, ["mcp", "add", "--scope", "user", "vidkeep", "--", process.execPath, script]);
          return r.ok ? { ok: true, msg: "등록함" } : { ok: false, msg: `등록 실패: ${r.out.split(/\r?\n/).pop()}` };
        },
      });
  }
  if (fs.existsSync(DESKTOP_JSON)) {
    const cfg = readJson(DESKTOP_JSON);
    const cur = mcpScriptOf(cfg?.mcpServers?.vidkeep);
    if (!cfg) items.push({ name: "Claude Desktop", now: "설정 파일을 읽지 못함", action: "건너뜀" });
    else if (samePath(cur, script)) items.push({ name: "Claude Desktop", now: "등록됨", action: "그대로" });
    else
      items.push({
        name: "Claude Desktop",
        now: cur ? "다른 경로로 등록됨" : "등록 안 됨",
        action: cur ? "새 경로로 고침" : "등록",
        run: async () => {
          fs.copyFileSync(DESKTOP_JSON, DESKTOP_JSON + ".vidkeep-backup");
          cfg.mcpServers = { ...(cfg.mcpServers || {}), vidkeep: { command: process.execPath, args: [script] } };
          fs.writeFileSync(DESKTOP_JSON, JSON.stringify(cfg, null, 2));
          return { ok: true, msg: "등록함 (Claude Desktop을 다시 켜면 적용)" };
        },
      });
  }
  return items;
}

function showPlan(items) {
  for (const p of items) line(`  ${pad(p.name, 18)}${pad(p.now, 22)}→ ${p.action}`);
}
async function runPlan(items, results) {
  for (const p of items) {
    if (!p.run) continue;
    process.stdout.write(`  ${pad(p.name, 18)}${p.action} 중...`);
    let r;
    try {
      r = await p.run();
    } catch (e) {
      r = { ok: false, msg: String(e?.message ?? e) };
    }
    process.stdout.write(` ${r.ok ? "완료" : "실패"}: ${r.msg}\n`);
    results.push({ name: p.name, ...r });
  }
}

function openDetached(exe, args) {
  try {
    spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: false }).unref();
    return true;
  } catch {
    return false;
  }
}
function toClipboard(text) {
  spawnSync("powershell.exe", ["-NoProfile", "-Command", "Set-Clipboard -Value $env:VIDKEEP_CLIP"], { env: { ...process.env, VIDKEEP_CLIP: text }, windowsHide: true });
}

async function install() {
  const src = sources();
  if (!src.chrome) {
    line("설치할 확장 폴더(chrome)를 찾지 못했어요. 압축 파일을 다시 풀어 주세요.");
    return 1;
  }
  if (inside(here, APP)) {
    line("이미 설치된 폴더에서는 설치할 수 없어요. 새로 받은 압축 파일을 풀고 그 안의 설치.cmd를 실행하세요.");
    return 1;
  }
  const state = readJson(path.join(APP, "install.json"));
  const first = !state;
  const oldComp = hostVersion(path.join(APP, "companion"));
  const newComp = hostVersion(here);

  line(`VidKeep ${src.version} ${first ? "설치" : "업데이트"}`);
  line(`설치 위치: ${APP}`);

  title("확인 중");
  const wingetOn = hasWinget();
  const tools = has("--skip-tools") ? undefined : detectTools();
  const items = [];
  if (tools) items.push(...toolPlan(tools, wingetOn));
  items.push({ name: "VidKeep 컴패니언", now: oldComp ? `v${oldComp}` : "없음", action: oldComp === newComp ? `v${newComp} 다시 설치` : `v${newComp} 설치` });
  items.push({ name: "확장 파일", now: state?.version ? `v${state.version}` : "없음", action: `v${src.version} 복사` });
  const script = path.join(APP, "companion", "mcp.mjs");
  const mcpItems = has("--no-mcp") ? [] : mcpPlan(script);
  items.push(...mcpItems);
  showPlan(items);
  if (tools && !wingetOn && items.some((p) => p.action === "설치")) line("\n  ! winget이 없어 빠진 도구를 설치할 수 없어요. Microsoft Store에서 '앱 설치 관리자'를 설치한 뒤 다시 실행하세요.");
  if (DRY) {
    line("\n  브라우저에 설치된 VidKeep:");
    const target = path.join(APP, "chrome");
    for (const b of chromiumBrowsers())
      for (const w of b.installs) line(`   - ${b.name} (${w.profile}): ${samePath(w.path, target) ? "설치 폴더" : w.path}`);
    for (const a of firefoxInstalls()) line(`   - Firefox (${a.profile}): v${a.version}${a.active ? "" : " (꺼짐)"}`);
    line("\n(--dry-run: 계획만 보여 줬어요)");
    return 0;
  }
  if (!(await ask("\n이대로 진행할까요?"))) {
    line("취소했어요.");
    return 0;
  }

  const results = [];
  if (tools) {
    title("도구");
    line("  (winget 설치·업데이트는 몇 분 걸릴 수 있어요)");
    await runPlan(items.filter((p) => ["Node.js", "yt-dlp", "ffmpeg", "deno"].includes(p.name)), results);
    const after = detectTools();
    if (!after.ytdlp) line("  ! yt-dlp가 없어 유튜브 받기와 '브라우저 없이 받기'는 동작하지 않아요.");
  }

  title("VidKeep 파일");
  const placed = copyApp(src);
  line(`  복사함: ${APP}`);
  if (copyWarnings.length) {
    line("  ! 다른 프로그램이 쓰고 있어 바꾸지 못한 파일이 있어요 (브라우저를 모두 끄고 설치.cmd를 다시 실행하세요):");
    for (const w of copyWarnings) line(`     ${w}`);
    results.push({ name: "파일 복사", ok: false, msg: `${copyWarnings.length}개 파일을 바꾸지 못함` });
  }
  if (!has("--no-register")) {
    register(placed.comp);
    results.push({ name: "브라우저 등록", ok: true });
  }

  if (mcpItems.some((p) => p.run)) {
    title("AI 연결 (MCP)");
    await runPlan(mcpItems, results);
  }
  fs.writeFileSync(path.join(APP, "install.json"), JSON.stringify({ version: src.version, companion: newComp, at: new Date().toISOString() }, null, 2));

  // ---------- 브라우저 ----------
  title("브라우저");
  const updated = !first && state.version !== src.version;
  if (!has("--no-browser")) {
    const chromium = chromiumBrowsers();
    let copied = false;
    const guide = (b, replace) => {
      if (!copied) toClipboard(placed.chrome), (copied = true);
      openDetached(b.exe, [b.page]);
      line("   1) 오른쪽 위 '개발자 모드'를 켭니다.");
      line("   2) '압축해제된 확장 프로그램을 로드합니다'를 누릅니다.");
      line("   3) 폴더 선택 창의 주소 칸에 Ctrl+V(폴더 경로를 복사해 뒀어요) → '폴더 선택'.");
      line(`      폴더: ${placed.chrome}`);
      if (replace) line("   기존 VidKeep은 지우지 말고 새 폴더를 고르세요. 같은 확장이라 새 폴더로 바뀌고 보통 설정·기록도 남아요. VidKeep이 두 개 보이면 옛 것을 지우세요.");
    };
    for (const b of chromium) {
      const where = b.installs;
      if (!where.length) continue;
      const elsewhere = where.filter((w) => !samePath(w.path, placed.chrome));
      if (!elsewhere.length) {
        line(`  ${b.name}: 설치 폴더에서 불러오는 중이에요. 브라우저를 완전히 껐다 켜면 v${src.version}이 적용돼요.`);
        continue;
      }
      line(`  ${b.name}: 다른 폴더에서 불러오는 중이에요 (${elsewhere.map((w) => `${w.profile} ← ${w.path}`).join(", ")}).`);
      line("   이 폴더는 설치 프로그램이 업데이트하지 않아요. 설치 폴더로 바꾸면 앞으로 껐다 켜기만 해도 업데이트돼요.");
      if (await ask(`  ${b.name} 확장 관리 페이지를 열어 설치 폴더로 바꿀까요?`, true)) guide(b, true);
    }
    if (!chromium.some((b) => b.installs.length)) {
      const b = chromium.find((x) => x.name === "Chrome") || chromium[0];
      if (b && (await ask(`  ${b.name}에 확장을 설치하도록 확장 관리 페이지를 열까요?`, first))) {
        guide(b, false);
        line("   Edge·Brave도 각 브라우저의 확장 관리 페이지에서 같은 폴더로 설치할 수 있어요.");
      }
    }
    const firefoxExe = appPath("firefox.exe");
    if (firefoxExe && placed.xpi) {
      const ff = firefoxInstalls();
      if (ff.length && ff.every((a) => a.version === src.version && a.active)) line(`  Firefox: 이미 v${src.version}이 설치되어 있어요.`);
      else {
        if (ff.length) line(`  Firefox: v${ff.map((a) => a.version).join(", ")} 설치되어 있어요. 설치 창에서 '추가'를 누르면 v${src.version}으로 바뀌어요.`);
        if (await ask("  Firefox에 확장 설치 창을 열까요?", first || updated || ff.length > 0)) {
          openDetached(firefoxExe, [placed.xpi]);
          line("   Firefox 창에서 '추가'를 누르세요.");
        }
      }
    }
  }

  title("끝");
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    line("  아래 항목은 실패했지만 나머지는 설치했어요:");
    for (const f of failed) line(`   - ${f.name}: ${f.msg}`);
  } else line("  모두 완료했어요.");
  line("  - AI 연결: 브라우저의 VidKeep 설정(톱니바퀴) → 'AI 연결 (MCP)'을 켜면 AI 도구가 VidKeep을 쓸 수 있어요.");
  line("  - yt-dlp는 컴패니언이 하루 한 번, 받는 작업이 없을 때 알아서 최신으로 올려요.");
  line(`  - 지우기: ${path.join(APP, "제거.cmd")}`);
  return failed.length ? 2 : 0;
}

// ---------- 제거 ----------
async function uninstall() {
  line("VidKeep 제거");
  line(`  대상: ${APP}`);
  line("  yt-dlp, ffmpeg, deno, Node.js는 다른 프로그램도 쓸 수 있어 지우지 않아요.");
  if (DRY) return 0;
  if (!(await ask("\n제거할까요?", true))) {
    line("취소했어요.");
    return 0;
  }
  const comp = path.join(APP, "companion");
  const script = path.join(comp, "mcp.mjs");
  // 브라우저 등록 해제 (이 설치가 등록한 경우만)
  const ours = (() => {
    const o = outOf("reg", ["query", "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.vidkeep.ytdlp", "/ve"]);
    return o.toLowerCase().includes(path.resolve(APP).toLowerCase());
  })();
  if (ours && fs.existsSync(path.join(comp, "install.mjs"))) {
    execFileSync(process.execPath, [path.join(comp, "install.mjs"), "--uninstall"], { stdio: "inherit" });
  } else line("  브라우저 등록은 다른 위치를 가리키고 있어 그대로 뒀어요.");
  // AI 연결 해제 (이 설치를 가리키는 등록만)
  if (!has("--no-mcp")) {
    const cli = claudeCli();
    if (cli && samePath(mcpScriptOf(readJson(CLAUDE_JSON)?.mcpServers?.vidkeep), script)) {
      const r = runClaude(cli, ["mcp", "remove", "vidkeep", "-s", "user"]);
      line(r.ok ? "  Claude Code에서 VidKeep 등록을 지웠어요." : `  Claude Code 등록 해제 실패: ${r.out}`);
    }
    const cfg = readJson(DESKTOP_JSON);
    if (cfg && samePath(mcpScriptOf(cfg.mcpServers?.vidkeep), script)) {
      delete cfg.mcpServers.vidkeep;
      fs.writeFileSync(DESKTOP_JSON, JSON.stringify(cfg, null, 2));
      line("  Claude Desktop 설정에서 VidKeep을 지웠어요.");
    }
  }
  // 파일 삭제. 기본 위치면 설정·토큰 등 VidKeep 기록 폴더 전체를 지운다
  const target = CUSTOM_DEST ? APP : STORE_DIR;
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    line(`  지웠어요: ${target}`);
  } catch (e) {
    line(`  일부 파일을 지우지 못했어요 (브라우저가 쓰는 중일 수 있어요. 브라우저를 끄고 다시 실행하세요): ${e.message}`);
  }
  line("\n브라우저에서도 VidKeep 확장을 지워 주세요 (Chrome: 확장 관리 페이지, Firefox: 부가 기능 관리).");
  return 0;
}

const code = await (has("--uninstall") ? uninstall() : install()).catch((e) => {
  line(`\n오류: ${e?.stack || e}`);
  return 1;
});
rl?.close();
process.exitCode = code;
