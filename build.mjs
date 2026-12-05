// VidKeep 빌드 스크립트: 같은 소스로 dist/chrome(MV3)과 dist/firefox(MV2)를 만든다.
import * as esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeIcons } from "./scripts/icons.mjs";
import { readPublicKey } from "./companion/chrome-key.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const watch = process.argv.includes("--watch");
// --personal: 유튜브(컴패니언 yt-dlp 연동)를 넣은 개인용 빌드 → dist-personal/
const personal = process.argv.includes("--personal");
const targets = process.argv.includes("--chrome") ? ["chrome"] : process.argv.includes("--firefox") ? ["firefox"] : ["chrome", "firefox"];

function manifest(browser) {
  const contentScripts = [
    {
      matches: ["<all_urls>"],
      js: ["content/isolated.js"],
      run_at: "document_start",
      all_frames: true,
    },
    {
      matches: ["<all_urls>"],
      js: ["content/main-hook.js"],
      run_at: "document_start",
      all_frames: true,
      world: "MAIN",
    },
  ];
  const common = {
    name: "__MSG_extName__",
    short_name: "VidKeep",
    description: "__MSG_extDesc__",
    version: pkg.version,
    default_locale: "ko",
    icons: { 16: "icons/16.png", 32: "icons/32.png", 48: "icons/48.png", 128: "icons/128.png" },
    content_scripts: contentScripts,
    commands: {
      _execute_action: { suggested_key: { default: "Alt+Shift+V" } },
    },
  };
  if (browser === "chrome") {
    return {
      manifest_version: 3,
      ...common,
      minimum_chrome_version: "116",
      background: { service_worker: "background.js", type: "module" },
      action: { default_popup: "ui/popup.html", default_icon: common.icons, default_title: "VidKeep" },
      side_panel: { default_path: "ui/panel.html" },
      permissions: [
        "storage",
        "unlimitedStorage",
        "downloads",
        "webRequest",
        "declarativeNetRequestWithHostAccess",
        "offscreen",
        "sidePanel",
        "scripting",
        "tabs",
        "notifications",
      ],
      host_permissions: ["<all_urls>"],
      content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
      // 개인용: 고정 확장 ID(컴패니언 연결 허용 대상) + 네이티브 메시징
      ...(personal ? { key: readPublicKey() } : {}),
    };
  }
  // Firefox: MV2 상시 백그라운드 페이지(긴 다운로드 중에 꺼지지 않음) + blocking webRequest
  const mv2 = {
    manifest_version: 2,
    ...common,
    browser_specific_settings: { gecko: { id: "vidkeep@local.dev", strict_min_version: "142.0", data_collection_permissions: { required: ["none"] } } },
    background: { page: "background.html", persistent: true },
    browser_action: { default_popup: "ui/popup.html", default_icon: common.icons, default_title: "VidKeep" },
    sidebar_action: { default_panel: "ui/panel.html", default_icon: common.icons, default_title: "VidKeep", open_at_install: false },
    permissions: [
      "storage",
      "unlimitedStorage",
      "downloads",
      "webRequest",
      "webRequestBlocking",
      "tabs",
      "notifications",
      "<all_urls>",
    ],
    content_security_policy: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
  };
  mv2.commands = { _execute_browser_action: { suggested_key: { default: "Alt+Shift+V" } } };
  if (personal) mv2.permissions.push("nativeMessaging");
  return mv2;
}

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

async function build(browser) {
  const out = path.join(root, personal ? "dist-personal" : "dist", browser);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });

  const entryPoints = {
    background: "src/background/index.ts",
    "engine/worker": "src/engine/worker.ts",
    "content/isolated": "src/content/isolated.ts",
    "content/main-hook": "src/content/main-hook.ts",
    "ui/popup": "src/ui/popup.ts",
  };
  if (browser === "chrome") entryPoints["offscreen/offscreen"] = "src/offscreen/offscreen.ts";

  const common = {
    bundle: true,
    sourcemap: "linked",
    target: browser === "chrome" ? "chrome116" : "firefox128",
    define: { __BROWSER__: JSON.stringify(browser), __VERSION__: JSON.stringify(pkg.version), __PERSONAL__: JSON.stringify(personal) },
    logLevel: "warning",
    // 빌드 시점 상수(__BROWSER__)로 다른 브라우저 전용 코드를 제거
    minifySyntax: true,
    legalComments: "linked",
    absWorkingDir: root,
  };
  // 백그라운드·워커·UI는 ESM, 콘텐츠 스크립트는 IIFE(모듈 미지원)
  await esbuild.build({
    ...common,
    entryPoints: Object.fromEntries(Object.entries(entryPoints).filter(([k]) => !k.startsWith("content/"))),
    outdir: out,
    format: "esm",
    splitting: false,
  });
  await esbuild.build({
    ...common,
    entryPoints: Object.fromEntries(Object.entries(entryPoints).filter(([k]) => k.startsWith("content/"))),
    outdir: out,
    format: "iife",
  });

  // 정적 파일
  const man = manifest(browser);
  if (personal && browser === "chrome") man.permissions.push("nativeMessaging");
  fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(man, null, 2));
  copyDir(path.join(root, "public"), out);
  fs.copyFileSync(path.join(root, "src/ui/popup.html"), path.join(out, "ui/popup.html"));
  fs.copyFileSync(path.join(root, "src/ui/popup.html"), path.join(out, "ui/panel.html"));
  fs.copyFileSync(path.join(root, "src/ui/popup.css"), path.join(out, "ui/popup.css"));
  if (browser === "chrome") fs.copyFileSync(path.join(root, "src/offscreen/offscreen.html"), path.join(out, "offscreen/offscreen.html"));
  else fs.writeFileSync(path.join(out, "background.html"), '<!doctype html><meta charset="utf-8"><script type="module" src="background.js"></script>\n');

  // libav.js remux-cli (WASM 빌드만)
  const libSrc = path.join(root, "node_modules/@imput/libav.js-remux-cli/dist");
  const libDst = path.join(out, "vendor/libav");
  fs.mkdirSync(libDst, { recursive: true });
  for (const f of fs.readdirSync(libSrc)) {
    if (f === "libav-remux-cli.mjs" || /\.wasm\.(mjs|wasm)$/.test(f)) fs.copyFileSync(path.join(libSrc, f), path.join(libDst, f));
  }
  fs.copyFileSync(path.join(root, "THIRD_PARTY_NOTICES.md"), path.join(out, "THIRD_PARTY_NOTICES.md"));
  makeIcons(path.join(out, "icons"));
  console.log(`[build] ${browser} → ${path.relative(root, out)}`);
}

for (const b of targets) await build(b);
if (watch) console.log("watch 모드는 지원하지 않습니다. 수정 후 다시 빌드하세요.");
