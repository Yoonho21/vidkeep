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
//  3) AI 에이전트 연결: 이 PC에 있는 에이전트(Claude Code·Claude Desktop·Codex·Gemini CLI·Cursor·LM Studio)에 VidKeep MCP 서버 등록
//  4) 브라우저 안내: Chrome 확장 페이지·Firefox 설치 창 열기
//
// 처음에 설치할 항목(확장·컴패니언·도구·AI 에이전트 연결)을 방향키와 Space로 골라 '설치 시작'을 누르면 고른 것만 설치한다.
// 옵션: --yes (묻지 않고 기본값), --dry-run (고르기와 계획만, 바꾸지 않음), --uninstall,
//       --pick web,youtube,ai,all 또는 ext,companion,ytdlp,ffmpeg,deno,node,claude-code,claude-desktop,codex,gemini,cursor,lmstudio (미리 정함),
//       --skip-tools, --no-register, --no-mcp, --no-browser, --dest <폴더> (시험용 설치 위치)
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { emitKeypressEvents } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromeExtensionId, FIREFOX_ID } from "./chrome-key.mjs";
import { COMPANION_FILES } from "./files.mjs";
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

// ---------- 화면 ----------
// 한국어 콘솔에서는 상자 그리기 문자(═, █ 등)가 두 칸으로 그려져 줄이 어긋날 수 있어 #, =, - 만 쓴다
const TTY = !!process.stdout.isTTY;
const ESC = "\x1b[";
const sgr = (code) => (s) => (TTY ? `${ESC}${code}m${s}${ESC}0m` : String(s));
const dim = sgr("90");
const bold = sgr("1");
const cyan = sgr("96");
const green = sgr("92");
const yellow = sgr("93");
const red = sgr("91");
// 가운뎃점·말줄임표·화살표는 한국어 콘솔 글꼴에서 두 칸으로 그려지므로 두 칸으로 센다 (넓게 잡아야 줄이 넘어가지 않는다)
const cw = (c) => (/[ᄀ-ᇿ　-鿿가-힯＀-￯·…←-⇿]/.test(c) ? 2 : 1);
const widthOf = (s) => [...String(s)].reduce((a, c) => a + cw(c), 0);
// 한글은 두 칸으로 센다
const pad = (s, n) => String(s) + " ".repeat(Math.max(1, n - widthOf(s)));
/** 화면 폭 (너무 넓으면 읽기 어려워 96칸까지만) */
const W = () => Math.min(96, Math.max(40, (process.stdout.columns || 100) - 2));
const line = (s = "") => console.log(s);
const title = (s) => {
  if (!TTY) return line(`\n== ${s} ==`);
  line();
  line(`  ${cyan("##")} ${bold(s)} ${dim("#".repeat(Math.max(4, W() - widthOf(s) - 6)))}`);
};
// VIDKEEP 큰 글자 (5줄 점 글꼴). 화면에서는 색 칸(배경색 공백 두 칸 = 점 하나)으로 그린다
const FONT = {
  V: ["#   #", "#   #", "#   #", " # # ", "  #  "],
  I: ["###", " # ", " # ", " # ", "###"],
  D: ["#### ", "#   #", "#   #", "#   #", "#### "],
  K: ["#   #", "#  # ", "###  ", "#  # ", "#   #"],
  E: ["#####", "#    ", "#### ", "#    ", "#####"],
  P: ["#### ", "#   #", "#### ", "#    ", "#    "],
};
// 왼쪽에서 오른쪽으로 하늘색 → 파랑 → 보라
const GRAD = [51, 45, 39, 33, 27, 63, 99, 135, 141];
const SHADOW = 237;
/** 글자 점 지도 (그림자를 위해 한 줄·한 칸 더 크게) */
function logoGrid() {
  const rows = [0, 1, 2, 3, 4].map((r) => [..."VIDKEEP"].map((ch) => FONT[ch][r]).join(" "));
  const cols = rows[0].length + 1;
  const on = (r, c) => r >= 0 && r < 5 && c >= 0 && c < rows[0].length && rows[r][c] === "#";
  return { cols, cell: (r, c) => (on(r, c) ? "on" : on(r - 1, c - 1) ? "shadow" : "off") };
}
/** 로고 줄들과 그 폭(칸) */
function logoLines() {
  const g = logoGrid();
  const lines = [];
  for (let r = 0; r < 6; r++) {
    let s = "";
    for (let c = 0; c < g.cols; c++) {
      const k = g.cell(r, c);
      if (!TTY) s += k === "on" ? "##" : "  ";
      else if (k === "on") s += `${ESC}48;5;${GRAD[Math.floor((c / g.cols) * GRAD.length)]}m  ${ESC}0m`;
      else if (k === "shadow") s += `${ESC}48;5;${SHADOW}m  ${ESC}0m`;
      else s += "  ";
    }
    lines.push(s);
  }
  return { lines: TTY ? lines : lines.slice(0, 5), width: g.cols * 2 };
}
/** 첫 화면 머리말: 테두리 상자 안에 로고와 설치 정보. HEAD는 install()이 채운다 */
let HEAD = { ver: "", sub: "설치", place: "" };
function headerLines() {
  const w = W();
  // 테두리: 화면에서는 로고와 같은 색 띠(위아래 한 줄, 좌우 두 칸), 아니면 + = |
  const inner = w - 4; // "  |" + 안쪽 + "|"
  const edge = (ch) => "  " + cyan("+" + ch.repeat(inner) + "+");
  const row = (s, width) => `  ${cyan("|")}${s}${" ".repeat(Math.max(0, inner - width))}${cyan("|")}`;
  const text = (s, styled = s) => row(`  ${styled}`, 2 + widthOf(s));
  const out = [edge("=")];
  const logo = logoLines();
  if (logo.width + 4 <= inner) {
    const left = Math.floor((inner - logo.width) / 2);
    out.push(row("", 0));
    for (const l of logo.lines) out.push(row(" ".repeat(left) + l, left + logo.width));
    out.push(edge("-"));
  }
  const name = `VidKeep ${HEAD.ver} ${HEAD.sub} 프로그램`;
  const place = clip(HEAD.place, inner - 15);
  out.push(text(name, bold(name)));
  out.push(text(`설치 위치  ${place}`, `${dim("설치 위치")}  ${place}`));
  out.push(edge("="));
  return out;
}
let rl;
async function ask(q, def = true) {
  if (YES || DRY || !process.stdin.isTTY) return def;
  rl ??= readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(`${q} ${def ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
  if (!a) return def;
  return ["y", "yes", "ㅛ", "예", "네", "응"].includes(a);
}

// ---------- 설치 항목 고르기 (방향키·Space·Enter) ----------
/** 지금 고른 줄: 색 막대로 칠한다 (글자는 색 없이 받아 폭에 맞춰 채운다) */
const selBar = (s, bg = 24) => (TTY ? `${ESC}48;5;${bg};97;1m${s}${" ".repeat(Math.max(0, W() - widthOf(s)))}${ESC}0m` : s);
const keyCap = (s) => (TTY ? `${ESC}7m ${s} ${ESC}0m` : `[${s}]`);
/** 창 너비를 넘지 않게 자른다 (줄이 넘어가면 다시 그릴 때 줄 수가 어긋난다) */
function fit(s) {
  return clip(s, Math.max(20, (process.stdout.columns || 100) - 1));
}
/** max칸을 넘으면 잘라 "…"를 붙인다 */
function clip(s, max) {
  if (widthOf(s) <= max) return String(s);
  let w = 0;
  let out = "";
  for (const c of String(s)) {
    if (w + cw(c) > max - 1) return out + "…";
    w += cw(c);
    out += c;
  }
  return out;
}
/** 컴패니언이 있어야 하는 항목(AI 에이전트 연결)을 켜면 컴패니언도 켠다 */
function fixDeps(items) {
  const comp = items.find((x) => x.key === "companion");
  if (comp && !comp.installed && items.some((x) => x.needsCompanion && x.on)) comp.on = true;
}
function toggleItem(items, it) {
  if (it.fixed) return;
  it.on = !it.on;
  const comp = items.find((x) => x.key === "companion");
  if (it.needsCompanion && it.on) fixDeps(items);
  // 컴패니언을 새로 깔지 않으면 AI 에이전트 연결은 등록할 곳이 없다
  if (it === comp && !it.on && !comp.installed) for (const x of items) if (x.needsCompanion) x.on = false;
}
function chooseWarning(items) {
  const on = (k) => items.find((x) => x.key === k);
  const comp = on("companion");
  const yt = on("ytdlp");
  if (!items.some((x) => !x.fixed && x.on)) return "! 아무것도 고르지 않았어요. 하나 이상 켜야 설치할 수 있어요.";
  if (yt && (yt.on || yt.fixed) && comp && !comp.on && !comp.installed) return "! 컴패니언 없이는 확장에서 yt-dlp(유튜브 받기)를 쓸 수 없어요.";
  const ext = on("ext");
  if (ext && !ext.on && !ext.installed) return "! 확장 프로그램을 빼면 브라우저에서 VidKeep 버튼이 생기지 않아요.";
  return "";
}
// AI 에이전트 항목 키 (아래 AGENTS와 같은 순서)
const AGENT_KEYS = ["claude-code", "claude-desktop", "codex", "gemini", "cursor", "lmstudio"];
// 쓰려는 기능 묶음. 누르면 필요한 세부 항목이 한 번에 켜진다/꺼진다
const PRESETS = [
  { key: "web", name: "일반 웹사이트 영상", desc: "일반 영상(MP4·HLS·DASH) 받기", items: ["ext"] },
  { key: "youtube", core: ["ytdlp", "ffmpeg", "deno"], name: "유튜브", desc: "유튜브 등 여러 사이트의 영상을 yt-dlp로 받기 (고화질 합치기 포함)", items: ["ext", "companion", "ytdlp", "ffmpeg", "deno", "node"] },
  { key: "ai", core: AGENT_KEYS, name: "AI 에이전트 연결", desc: "AI 에이전트 MCP 연결", items: ["ext", "companion", "node", ...AGENT_KEYS] },
  { key: "all", hidden: true, name: "전부 (권장)", desc: "위 기능을 모두 설치", items: ["ext", "companion", "ytdlp", "ffmpeg", "deno", "node", ...AGENT_KEYS] },
];
/** 묶음에 든 항목 중 고를 수 있는 것 (이미 충분한 [=] 항목은 뺀다) */
const presetItems = (items, p) => items.filter((x) => !x.fixed && p.items.includes(x.key));
/** 묶음 상태: all(모두 켜짐) / some(일부) / none / na(이 PC에서 할 일이 없음) */
function presetState(items, p) {
  const its = presetItems(items, p);
  if (!its.length) return "na";
  // 다른 기능과 같이 쓰는 항목(확장, 컴패니언 등)은 빼고 그 기능만의 핵심 항목으로 본다
  const core = p.core ? its.filter((x) => p.core.includes(x.key)) : [];
  const use = core.length ? core : its;
  const n = use.filter((x) => x.on).length;
  return n === use.length ? "all" : n ? "some" : "none";
}
function togglePreset(items, p) {
  const its = presetItems(items, p);
  if (!its.length) return;
  if (presetState(items, p) === "all") {
    // 끄기: 다른 켜진 묶음에도 들어 있는 항목은 남긴다
    const keep = new Set(PRESETS.filter((q) => q !== p && q.key !== "all" && presetState(items, q) === "all").flatMap((q) => q.items));
    for (const x of its) if (!keep.has(x.key)) x.on = false;
    if (p.key === "all") for (const x of its) x.on = false;
  } else for (const x of its) x.on = true;
}
/** 설치할 항목을 고른다. true면 설치, false면 취소. --pick으로 미리 정할 수 있다 (항목 키나 묶음 키: web,youtube,ai,all) */
async function chooseItems(items) {
  const pick = optVal("--pick");
  if (pick) {
    const set = new Set(pick.split(",").map((s) => s.trim()));
    for (const p of PRESETS) if (set.has(p.key)) p.items.forEach((k) => set.add(k));
    for (const it of items) if (!it.fixed) it.on = set.has(it.key);
    fixDeps(items);
    return items.some((x) => !x.fixed && x.on);
  }
  if (YES || !process.stdin.isTTY || !process.stdout.isTTY) return true;
  // 두 화면: main(쓰려는 기능만 고르고, 설치될 내용은 요약으로 보여 줌) / detail(항목을 하나씩 켜고 끔)
  let mode = "main";
  const mainPresets = PRESETS.filter((p) => !p.hidden);
  const focusList = () =>
    mode === "main"
      ? [
          ...mainPresets.filter((p) => presetState(items, p) !== "na").map((p) => ({ preset: p })),
          { btn: "start" },
          { btn: "detail" },
          { btn: "cancel" },
        ]
      : [...items.filter((it) => !it.fixed).map((it) => ({ item: it })), { btn: "back" }, { btn: "start" }];
  let pos = 0;
  const count = () => items.filter((x) => !x.fixed && x.on).length;
  const boxOf = (st) => ({ all: ["[v]", green], some: ["[~]", yellow], none: ["[ ]", dim], na: ["[=]", dim], fixed: ["[=]", dim] })[st];
  const actColor = (a) => (/설치|등록/.test(a) ? green : /업데이트|고침|올림/.test(a) ? yellow : dim);
  const BTN = {
    start: () => [`설치 시작 (${count()}개)`, 28],
    detail: () => ["자세히 고르기", 24],
    back: () => ["<- 돌아가기", 24],
    cancel: () => ["취소", 88],
  };
  /** 설치될 내용 요약 (읽기 전용). AI 에이전트 등록은 한 줄로 묶는다 */
  const summary = () => {
    const on = items.filter((x) => !x.fixed && x.on);
    const agents = on.filter((x) => AGENT_KEYS.includes(x.key));
    const out = on.filter((x) => !agents.includes(x)).map((x) => `      ${pad(x.name, 24)}${actColor(x.action)(x.action)}`);
    if (agents.length) out.push(`      ${pad("AI 에이전트 등록", 24)}${green(clip(agents.map((x) => x.name).join(", "), W() - 32))}`);
    return out.length ? out : [`      ${dim("(고른 기능이 없어요)")}`];
  };
  const render = () => {
    const w = W();
    const focus = focusList();
    pos = Math.min(pos, focus.length - 1);
    const cur = focus[pos];
    const body = [];
    const rule = dim("  " + "-".repeat(w - 2));
    if (mode === "main") {
      body.push(`  ${bold("무엇을 다운로드하고 싶으세요?")}   ${dim("Space로 켜고 끄기 (여러 개 고를 수 있어요)")}`, "");
      for (const p of mainPresets) {
        const st = presetState(items, p);
        const [box, col] = boxOf(st);
        const desc = st === "na" ? "이미 설치되어 있어요" : p.desc;
        const plain = fit(`  ${cur.preset === p ? ">" : " "} ${box} ${pad(p.name, 20)}${desc}`);
        if (cur.preset === p) body.push(selBar(plain));
        else body.push(`    ${col(box)} ${st === "none" || st === "na" ? dim(pad(p.name, 20)) : bold(pad(p.name, 20))}${dim(clip(desc, widthOf(plain) - 28))}`);
      }
      body.push("", rule, `  ${cyan("설치될 내용")}  ${dim(`${count()}개`)}`, ...summary(), rule);
    } else {
      body.push(`  ${bold("자세히 고르기")}   ${dim("항목을 하나씩 켜고 끌 수 있어요")}`, "");
      for (const it of items) {
        const [box, col] = it.fixed ? boxOf("fixed") : it.on ? boxOf("all") : boxOf("none");
        const act = it.fixed || it.on ? it.action : "건너뜀";
        const isCur = cur.item === it;
        const plain = fit(`  ${isCur ? ">" : " "} ${box} ${pad(it.name, 23)}${pad(it.now, 16)}-> ${act}`);
        if (isCur) body.push(selBar(plain));
        else {
          const off = it.fixed || !it.on;
          body.push(`    ${col(box)} ${off ? dim(pad(it.name, 23)) : pad(it.name, 23)}${dim(pad(it.now, 16))}${dim("->")} ${off ? dim(act) : actColor(act)(act)}`);
        }
      }
      body.push(rule);
    }
    // 버튼 줄
    const btns = focus.filter((f) => f.btn).map((f) => {
      const [label, bg] = BTN[f.btn]();
      const l = `  ${label}  `;
      if (cur === f) return TTY ? `${ESC}48;5;${bg};97;1m${l}${ESC}0m` : `>${l}<`;
      return f.btn === "start" && !count() ? dim(`[${l}]`) : `[${l}]`;
    });
    body.push(`    ${btns.join("   ")}`);
    const help = cur.item
      ? `설명  ${cur.item.desc}`
      : cur.preset
        ? `포함  ${cur.preset.items.map((k) => items.find((x) => x.key === k && !x.fixed)?.name).filter(Boolean).join(", ")}`
        : {
            start: "위 내용대로 설치해요. 빠진 기능은 나중에 설치.cmd를 다시 실행해 더할 수 있어요.",
            detail: "설치될 항목을 하나씩 보고 켜거나 끌 수 있어요. 대부분은 안 바꿔도 돼요.",
            back: "기능 고르기 화면으로 돌아가요.",
            cancel: "아무것도 설치하지 않고 끝내요.",
          }[cur.btn];
    const warn = chooseWarning(items);
    body.push("", `  ${dim(fit(help))}`, warn ? `  ${yellow(fit(warn))}` : "");
    body.push(`  ${keyCap("↑↓")} 이동   ${keyCap("Space")} 켜기·끄기   ${keyCap("Enter")} 선택   ${keyCap("Esc")} ${mode === "main" ? "취소" : "돌아가기"}`);
    // 창 높이가 되면 큰 글자 머리말까지, 모자라면 한 줄 머리말만 그린다
    const rowsN = process.stdout.rows || 40;
    const head = headerLines();
    const small = [`  ${cyan("##")} ${bold(`VidKeep ${HEAD.ver} ${HEAD.sub}`)}  ${dim(fit(HEAD.place))}`, cyan("  " + "=".repeat(w - 2))];
    const out = [...(head.length + body.length + 1 < rowsN ? head : small), "", ...body];
    if (out.length >= rowsN) process.stdout.write(`${ESC}2J${ESC}3J${ESC}H`);
    else process.stdout.write(`${ESC}H`);
    process.stdout.write(out.map((l) => l + `${ESC}K`).join("\n") + `\n${ESC}J`);
  };
  // 이 화면은 창 맨 위부터 그린다 (확인 중 글자 등은 지운다)
  process.stdout.write(`${ESC}2J${ESC}3J${ESC}H`);
  return await new Promise((resolve) => {
    emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write(`${ESC}?25l`);
    const done = (v) => {
      process.stdin.off("keypress", onKey);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write(`${ESC}?25h`);
      resolve(v);
    };
    const go = (m) => {
      mode = m;
      // 돌아가면 "자세히 고르기" 버튼에, 들어가면 첫 항목에 둔다
      pos = m === "main" ? focusList().findIndex((f) => f.btn === "detail") : 0;
      process.stdout.write(`${ESC}2J${ESC}3J${ESC}H`);
    };
    const onKey = (str, key = {}) => {
      if (key.ctrl && key.name === "c") return done(false);
      if (key.name === "escape") {
        if (mode === "detail") go("main");
        else return done(false);
        return render();
      }
      const n = focusList().length;
      if (key.name === "up" || key.name === "left") pos = (pos - 1 + n) % n;
      else if (key.name === "down" || key.name === "right" || key.name === "tab") pos = (pos + 1) % n;
      else if (key.name === "space" || key.name === "return" || key.name === "enter") {
        const f = focusList()[pos];
        if (f.btn === "start") {
          if (count()) return done(true);
        } else if (f.btn === "cancel") return done(false);
        else if (f.btn === "detail") go("detail");
        else if (f.btn === "back") go("main");
        else if (f.preset) togglePreset(items, f.preset);
        else toggleItem(items, f.item);
      }
      render();
    };
    process.stdin.on("keypress", onKey);
    render();
  });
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
/** PATH 등에서 CLI 실행 파일(이름.exe / 이름.cmd)을 찾는다 */
function findCli(name) {
  const cands = [];
  for (const d of (process.env.PATH || "").split(path.delimiter)) if (d) cands.push(path.join(d, `${name}.exe`), path.join(d, `${name}.cmd`));
  cands.push(path.join(os.homedir(), ".local", "bin", `${name}.exe`), path.join(APPDATA_DIR, "npm", `${name}.cmd`));
  return cands.find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}
function runCli(cli, args) {
  // .cmd는 셸을 거쳐야 실행된다. 인자는 모두 큰따옴표로 감싼다.
  // cmd는 큰따옴표 안에서도 %이름%을 바꾸므로 %·큰따옴표·줄바꿈이 든 인자는 셸로 넘기지 않는다
  const q = (s) => `"${String(s)}"`;
  if (cli.toLowerCase().endsWith(".cmd") && [cli, ...args].some((a) => /[%"\r\n]/.test(String(a))))
    return { ok: false, out: "경로에 % 또는 큰따옴표가 있어 자동 등록을 건너뜁니다. 사용법.txt의 방법으로 직접 등록하세요." };
  const r = cli.toLowerCase().endsWith(".cmd")
    ? spawnSync([q(cli), ...args.map(q)].join(" "), { shell: true, encoding: "utf8", windowsHide: true, timeout: 120000 })
    : spawnSync(cli, args, { encoding: "utf8", windowsHide: true, timeout: 120000 });
  return { ok: r.status === 0, out: `${r.stdout || ""}${r.stderr || ""}`.trim() };
}
const HOME = os.homedir();
const APPDATA_DIR = process.env.APPDATA || path.join(HOME, "AppData", "Roaming");
const LOCALAPPDATA_DIR = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
const CLAUDE_JSON = path.join(HOME, ".claude.json");
const DESKTOP_JSON = path.join(APPDATA_DIR, "Claude", "claude_desktop_config.json");
const CODEX_TOML = path.join(HOME, ".codex", "config.toml");
const mcpScriptOf = (entry) => (Array.isArray(entry?.args) ? entry.args.find((a) => /mcp\.mjs$/i.test(String(a))) : undefined);
const lastLine = (s) => String(s).trim().split(/\r?\n/).pop();

// ---------- AI 에이전트 (MCP 등록 대상) ----------
// 모두 같은 MCP 서버(node mcp.mjs)를 등록한다. 형식 출처: 각 도구 공식 문서
//  - Claude Code: claude mcp add / Codex: codex mcp add (~/.codex/config.toml의 [mcp_servers.vidkeep])
//  - Claude Desktop·Gemini CLI·Cursor·LM Studio: 설정 JSON의 "mcpServers"
/** 설정 JSON의 mcpServers에 넣는 에이전트 */
function jsonAgent({ key, name, file, needFile = false, cli, note }) {
  return {
    key,
    name,
    // needFile: 설정 파일이 있어야 쓰는 중으로 본다. 아니면 설정 폴더만 있어도 쓰는 중으로 본다
    // cli: 그 명령이 있으면 설정 파일이 아직 없어도 쓰는 중으로 본다
    present: () => (cli && !!findCli(cli)) || fs.existsSync(needFile ? file : path.dirname(file)),
    current() {
      if (!fs.existsSync(file)) return { ok: true };
      const cfg = readJson(file);
      if (!cfg || typeof cfg !== "object") return { ok: false };
      return { ok: true, script: mcpScriptOf(cfg.mcpServers?.vidkeep) };
    },
    async add(script) {
      const exists = fs.existsSync(file);
      const cfg = exists ? readJson(file) : {};
      if (!cfg) return { ok: false, msg: "설정 파일을 읽지 못해 건드리지 않았어요" };
      if (exists) fs.copyFileSync(file, file + ".vidkeep-backup");
      else fs.mkdirSync(path.dirname(file), { recursive: true });
      cfg.mcpServers = { ...(cfg.mcpServers || {}), vidkeep: { command: process.execPath, args: [script] } };
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
      return { ok: true, msg: `등록함 (${note})` };
    },
    remove() {
      const cfg = readJson(file);
      if (!cfg?.mcpServers?.vidkeep) return { ok: true };
      delete cfg.mcpServers.vidkeep;
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
      return { ok: true };
    },
  };
}
/** Codex 설정(TOML)에서 [mcp_servers.vidkeep] 표를 찾는다 */
function codexSection(txt) {
  return txt.match(/^\[mcp_servers\.vidkeep\][ \t]*\r?\n[\s\S]*?(?=^\[|(?![\s\S]))/m);
}
function codexScript() {
  let txt;
  try {
    txt = fs.readFileSync(CODEX_TOML, "utf8");
  } catch {
    return undefined;
  }
  const sec = codexSection(txt)?.[0];
  if (!sec) return undefined;
  const arr = sec.match(/^\s*args\s*=\s*(\[.*\])\s*$/m)?.[1];
  try {
    return mcpScriptOf({ args: JSON.parse(arr) });
  } catch {
    return sec.match(/["']([^"']*mcp\.mjs)["']/i)?.[1];
  }
}
const AGENTS = [
  {
    key: "claude-code",
    name: "Claude Code",
    present: () => !!findCli("claude"),
    current: () => ({ ok: true, script: mcpScriptOf(readJson(CLAUDE_JSON)?.mcpServers?.vidkeep) }),
    async add(script, had) {
      const cli = findCli("claude");
      if (had) runCli(cli, ["mcp", "remove", "vidkeep", "-s", "user"]);
      const r = runCli(cli, ["mcp", "add", "--scope", "user", "vidkeep", "--", process.execPath, script]);
      return r.ok ? { ok: true, msg: "등록함" } : { ok: false, msg: `등록 실패: ${lastLine(r.out)}` };
    },
    remove: () => {
      const r = runCli(findCli("claude"), ["mcp", "remove", "vidkeep", "-s", "user"]);
      return { ok: r.ok, msg: r.out };
    },
  },
  jsonAgent({ key: "claude-desktop", name: "Claude Desktop", file: DESKTOP_JSON, needFile: true, note: "Claude Desktop을 다시 켜면 적용" }),
  {
    key: "codex",
    name: "Codex",
    present: () => !!findCli("codex") || fs.existsSync(path.dirname(CODEX_TOML)),
    current: () => ({ ok: true, script: codexScript() }),
    async add(script, had) {
      const cli = findCli("codex");
      if (cli) {
        if (had) runCli(cli, ["mcp", "remove", "vidkeep"]);
        const r = runCli(cli, ["mcp", "add", "vidkeep", "--", process.execPath, script]);
        return r.ok ? { ok: true, msg: "등록함 (Codex를 다시 켜면 적용)" } : { ok: false, msg: `등록 실패: ${lastLine(r.out)}` };
      }
      // CLI가 없으면 설정 파일에 직접 쓴다 (TOML 기본 문자열은 JSON 문자열과 같은 방식으로 이스케이프한다)
      let txt = "";
      try {
        txt = fs.readFileSync(CODEX_TOML, "utf8");
        fs.copyFileSync(CODEX_TOML, CODEX_TOML + ".vidkeep-backup");
      } catch {}
      const sec = codexSection(txt);
      if (sec) txt = txt.slice(0, sec.index) + txt.slice(sec.index + sec[0].length);
      txt = `${txt.replace(/\s*$/, "")}\n\n[mcp_servers.vidkeep]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(script)}]\n`;
      fs.mkdirSync(path.dirname(CODEX_TOML), { recursive: true });
      fs.writeFileSync(CODEX_TOML, txt.replace(/^\n+/, ""));
      return { ok: true, msg: "등록함 (Codex를 다시 켜면 적용)" };
    },
    remove() {
      const cli = findCli("codex");
      if (cli) {
        const r = runCli(cli, ["mcp", "remove", "vidkeep"]);
        return { ok: r.ok, msg: r.out };
      }
      const txt = fs.readFileSync(CODEX_TOML, "utf8");
      const sec = codexSection(txt);
      if (sec) fs.writeFileSync(CODEX_TOML, txt.slice(0, sec.index) + txt.slice(sec.index + sec[0].length));
      return { ok: true };
    },
  },
  // ~/.gemini 폴더는 다른 Google 도구(Antigravity 등)도 만들므로 gemini 명령이나 settings.json이 있을 때만 본다
  jsonAgent({ key: "gemini", name: "Gemini CLI", file: path.join(HOME, ".gemini", "settings.json"), needFile: true, cli: "gemini", note: "Gemini CLI를 다시 켜면 적용" }),
  jsonAgent({ key: "cursor", name: "Cursor", file: path.join(HOME, ".cursor", "mcp.json"), note: "Cursor를 다시 켜면 적용" }),
  jsonAgent({ key: "lmstudio", name: "LM Studio", file: path.join(HOME, ".lmstudio", "mcp.json"), note: "LM Studio를 다시 켜고, 도구 호출을 지원하는 모델로 쓰세요" }),
];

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
// 확장 ID는 공개키(chrome-key.pub.b64)에서 계산한다: 키를 바꿔도 이 값이 어긋나지 않게
const EXT_ID = chromeExtensionId();
function chromiumBrowsers() {
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], LOCALAPPDATA_DIR].filter(Boolean);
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
    const ud = path.join(LOCALAPPDATA_DIR, b.data);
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
  const dir = path.join(APPDATA_DIR, "Mozilla", "Firefox", "Profiles");
  const found = [];
  try {
    for (const prof of fs.readdirSync(dir)) {
      const a = readJson(path.join(dir, prof, "extensions.json"))?.addons?.find((x) => x.id === FIREFOX_ID);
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

function copyApp(src, { ext = true, companion = true } = {}) {
  fs.mkdirSync(APP, { recursive: true });
  // 컴패니언: 등록 파일(vidkeep-host.cmd, manifests)은 install.mjs가 다시 만든다.
  // 제거.cmd가 컴패니언의 setup.mjs를 실행하므로, 컴패니언을 고르지 않아도 처음 설치면 이 파일들은 둔다
  const comp = path.join(APP, "companion");
  if (companion || !fs.existsSync(path.join(comp, "setup.mjs"))) syncDir(here, comp, { files: COMPANION_FILES, keep: ["vidkeep-host.cmd", "manifests"] });
  const chrome = path.join(APP, "chrome");
  const ffDir = path.join(APP, "firefox");
  if (ext) {
    // Chrome 확장 폴더 (브라우저를 다시 켜면 새 버전을 읽는다)
    syncDir(src.chrome, chrome);
    // Firefox 설치 파일
    if (src.xpi) syncDir(path.dirname(src.xpi), ffDir, { files: [path.basename(src.xpi)] });
    else fs.rmSync(ffDir, { recursive: true, force: true });
  }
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
  const xpi = src.xpi && fs.existsSync(path.join(ffDir, path.basename(src.xpi))) ? path.join(ffDir, path.basename(src.xpi)) : undefined;
  return { comp, chrome, xpi };
}

function register(comp) {
  execFileSync(process.execPath, [path.join(comp, "install.mjs"), "--from-setup"], { stdio: "inherit" });
}

/** 이 PC에 있는 AI 에이전트마다 등록 계획을 만든다 (없는 에이전트는 목록에 넣지 않는다) */
function mcpPlan(script) {
  const items = [];
  for (const ag of AGENTS) {
    if (!ag.present()) continue;
    const cur = ag.current();
    const base = { key: ag.key, name: ag.name };
    if (!cur.ok) items.push({ ...base, now: "설정 파일을 읽지 못함", action: "건너뜀" });
    else if (samePath(cur.script, script)) items.push({ ...base, now: "등록됨", action: "그대로" });
    else
      items.push({
        ...base,
        now: cur.script ? "다른 경로로 등록됨" : "등록 안 됨",
        action: cur.script ? "새 경로로 고침" : "등록",
        run: () => ag.add(script, !!cur.script),
      });
  }
  return items;
}

function showPlan(items) {
  for (const p of items) line(`  ${pad(p.name, 23)}${pad(p.now, 22)}→ ${p.action}`);
}
async function runPlan(items, results) {
  for (const p of items) {
    if (!p.run) continue;
    process.stdout.write(`  ${pad(p.name, 23)}${p.action} 중...`);
    let r;
    try {
      r = await p.run();
    } catch (e) {
      r = { ok: false, msg: String(e?.message ?? e) };
    }
    process.stdout.write(` ${r.ok ? green("완료") : red("실패")}: ${r.msg}\n`);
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
  // 설치 기록에 컴패니언이 null이면 제거용으로만 복사해 둔 것이다 (등록 안 함)
  const oldComp = state && state.companion === null ? undefined : hostVersion(path.join(APP, "companion"));
  const newComp = hostVersion(here);

  HEAD = { ver: src.version, sub: first ? "설치" : "업데이트", place: APP };
  if (TTY) {
    for (const l of headerLines()) line(l);
    line();
    line(`  ${dim("설치된 도구와 브라우저를 확인하는 중이에요...")}`);
  } else {
    line(`VidKeep ${src.version} ${first ? "설치" : "업데이트"}`);
    line(`설치 위치: ${APP}`);
    title("확인 중");
  }
  const wingetOn = hasWinget();
  const tools = has("--skip-tools") ? undefined : detectTools();
  // 고를 항목 (맨 위가 확장 프로그램). 할 일이 없는 항목(이미 충분함)은 [=]로 보여만 준다
  const extNow = state?.version && fs.existsSync(path.join(APP, "chrome", "manifest.json")) ? state.version : undefined;
  const items = [
    {
      key: "ext",
      name: "VidKeep 확장 프로그램",
      desc: "브라우저(Chrome·Edge·Brave·Firefox)에 넣는 본체. 영상 찾기·받기 버튼",
      now: extNow ? `v${extNow}` : "없음",
      action: extNow === src.version ? `v${src.version} 다시 설치` : `v${src.version} 설치`,
      installed: !!extNow,
      on: true,
    },
    {
      key: "companion",
      name: "VidKeep 컴패니언",
      desc: "확장이 yt-dlp를 쓰고, 저장 위치를 고르고, AI와 연결할 때 필요한 연결 프로그램",
      now: oldComp ? `v${oldComp}` : "없음",
      action: oldComp === newComp ? `v${newComp} 다시 설치` : `v${newComp} 설치`,
      installed: !!oldComp,
      on: true,
    },
  ];
  const TOOL = {
    "yt-dlp": ["ytdlp", "유튜브 등 여러 사이트에서 영상 받기 (컴패니언이 사용)"],
    ffmpeg: ["ffmpeg", "화질 좋은 영상과 소리를 하나로 합치기·형식 바꾸기"],
    deno: ["deno", "yt-dlp가 유튜브를 받을 때 쓰는 보조 도구"],
    "Node.js": ["node", "컴패니언을 실행하는 프로그램"],
  };
  if (tools)
    for (const p of toolPlan(tools, wingetOn).sort((a, b) => (a.name === "Node.js") - (b.name === "Node.js"))) {
      const [key, desc] = TOOL[p.name];
      items.push({ ...p, key, desc, fixed: !p.run, on: !!p.run });
    }
  const script = path.join(APP, "companion", "mcp.mjs");
  if (!has("--no-mcp"))
    for (const p of mcpPlan(script))
      items.push({ ...p, desc: `AI 에이전트(${p.name})가 VidKeep으로 영상을 찾고 받게 연결`, needsCompanion: true, fixed: !p.run, on: !!p.run });

  const interactive = !optVal("--pick") && !YES && process.stdin.isTTY && process.stdout.isTTY;
  if (!interactive) showPlan(items);
  if (tools && !wingetOn && items.some((p) => p.action === "설치")) line("\n  ! winget이 없어 빠진 도구를 설치할 수 없어요. Microsoft Store에서 '앱 설치 관리자'를 설치한 뒤 다시 실행하세요.");
  if (!(await chooseItems(items))) {
    line(items.some((x) => !x.fixed && x.on) ? "\n취소했어요." : "\n고른 항목이 없어 아무것도 설치하지 않았어요.");
    return 0;
  }
  const sel = (k) => !!items.find((x) => x.key === k && !x.fixed && x.on);
  const chosen = items.filter((x) => !x.fixed && x.on);
  title("고른 항목");
  for (const p of chosen) line(`  ${pad(p.name, 23)}→ ${p.action}`);
  const skipped = items.filter((x) => !x.fixed && !x.on);
  if (skipped.length) line(`  건너뜀: ${skipped.map((x) => x.name).join(", ")}`);
  if (DRY) {
    line("\n  브라우저에 설치된 VidKeep:");
    const target = path.join(APP, "chrome");
    for (const b of chromiumBrowsers())
      for (const w of b.installs) line(`   - ${b.name} (${w.profile}): ${samePath(w.path, target) ? "설치 폴더" : w.path}`);
    for (const a of firefoxInstalls()) line(`   - Firefox (${a.profile}): v${a.version}${a.active ? "" : " (꺼짐)"}`);
    line("\n(--dry-run: 계획만 보여 줬어요. 아무것도 바꾸지 않았어요)");
    return 0;
  }

  const results = [];
  const toolItems = chosen.filter((p) => ["node", "ytdlp", "ffmpeg", "deno"].includes(p.key));
  if (toolItems.length) {
    title("도구");
    line("  (winget 설치·업데이트는 몇 분 걸릴 수 있어요)");
    await runPlan(toolItems, results);
    if (sel("ytdlp") && !detectTools().ytdlp) line("  ! yt-dlp가 없어 유튜브 받기와 '브라우저 없이 받기'는 동작하지 않아요.");
  }

  let placed;
  if (sel("ext") || sel("companion")) {
    title("VidKeep 파일");
    placed = copyApp(src, { ext: sel("ext"), companion: sel("companion") });
    line(`  복사함: ${APP}${sel("ext") ? "" : " (확장 프로그램 제외)"}${sel("companion") ? "" : " (컴패니언 제외)"}`);
    if (copyWarnings.length) {
      line("  ! 다른 프로그램이 쓰고 있어 바꾸지 못한 파일이 있어요 (브라우저를 모두 끄고 설치.cmd를 다시 실행하세요):");
      for (const w of copyWarnings) line(`     ${w}`);
      results.push({ name: "파일 복사", ok: false, msg: `${copyWarnings.length}개 파일을 바꾸지 못함` });
    }
    if (sel("companion") && !has("--no-register")) {
      register(placed.comp);
      results.push({ name: "브라우저 등록", ok: true });
    }
    fs.writeFileSync(
      path.join(APP, "install.json"),
      JSON.stringify({ version: sel("ext") ? src.version : (state?.version ?? null), companion: sel("companion") ? newComp : (oldComp ?? null), at: new Date().toISOString() }, null, 2),
    );
  }

  const mcpChosen = chosen.filter((p) => p.needsCompanion);
  if (mcpChosen.length) {
    title("AI 에이전트 연결 (MCP)");
    await runPlan(mcpChosen, results);
  }

  // ---------- 브라우저 ----------
  const updated = !first && state.version !== src.version;
  if (sel("ext") && !has("--no-browser")) {
    title("브라우저");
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
    line(`  ${yellow("아래 항목은 실패했지만 나머지는 설치했어요:")}`);
    for (const f of failed) line(`   ${red("x")} ${f.name}: ${f.msg}`);
  } else line(`  ${green(bold("모두 완료했어요."))}`);
  if (mcpChosen.length) line("  - AI 에이전트 연결: 브라우저의 VidKeep 설정(톱니바퀴) → 'AI 에이전트 연결 (MCP)'을 켜야 에이전트가 VidKeep을 쓸 수 있어요.");
  if (sel("companion")) line("  - yt-dlp는 컴패니언이 하루 한 번, 받는 작업이 없을 때 알아서 최신으로 올려요.");
  if (skipped.length) line("  - 건너뛴 항목은 나중에 설치.cmd를 다시 실행해 고르면 설치돼요.");
  if (placed) line(`  - 지우기: ${path.join(APP, "제거.cmd")}`);
  if (TTY) line(cyan("  " + "=".repeat(W() - 2)));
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
  // AI 에이전트 연결 해제 (이 설치를 가리키는 등록만)
  if (!has("--no-mcp")) {
    for (const ag of AGENTS) {
      if (!ag.present() || !samePath(ag.current().script, script)) continue;
      let r;
      try {
        r = ag.remove();
      } catch (e) {
        r = { ok: false, msg: e.message };
      }
      line(r.ok ? `  ${ag.name}에서 VidKeep 등록을 지웠어요.` : `  ${ag.name} 등록 해제 실패: ${r.msg}`);
    }
  }
  // 파일 삭제. 기본 위치면 설정·토큰 등 VidKeep 기록 폴더 전체를 지운다
  const target = CUSTOM_DEST ? APP : STORE_DIR;
  // --dest로 다른 폴더를 줬을 때는 VidKeep 설치 폴더가 맞을 때만 지운다 (잘못 준 경로를 통째로 지우지 않게)
  if (CUSTOM_DEST && !fs.existsSync(path.join(APP, "install.json"))) {
    line(`  ${APP}에는 VidKeep 설치 기록(install.json)이 없어 지우지 않았어요.`);
    return 1;
  }
  // 컴패니언 기록(임시 폴더)도 지운다
  for (const f of ["vidkeep-companion.log", "vidkeep-companion.log.old"]) {
    try {
      fs.rmSync(path.join(os.tmpdir(), f), { force: true });
    } catch {}
  }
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
