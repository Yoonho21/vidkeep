// 개인용 통합 배포 압축 파일 만들기: release/VidKeep-<버전>.zip
//
//  VidKeep-<버전>\
//    설치.cmd  제거.cmd  사용법.txt
//    files\companion\   컴패니언 + MCP 서버 + 설치 프로그램(setup.mjs)
//    files\chrome\      Chrome·Edge·Brave용 확장 폴더 (dist-personal/chrome)
//    files\firefox\     서명된 Firefox .xpi (release/에 있어야 함: npm run sign:personal)
//
// 먼저: npm run build:personal, npm run sign:personal
// 서명이 아직 안 나왔으면 --no-firefox로 Firefox 파일 없이 만든다 (설치 프로그램은 Firefox 단계를 건너뜀)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COMPANION_FILES } from "../companion/files.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const chromeSrc = path.join(root, "dist-personal", "chrome");
const xpi = path.join(root, "release", `vidkeep-${version}-personal-firefox-signed.xpi`);
const noFirefox = process.argv.includes("--no-firefox");
const fail = (m) => {
  console.error(m);
  process.exit(1);
};

const built = JSON.parse(fs.readFileSync(path.join(chromeSrc, "manifest.json"), "utf8")).version;
if (built !== version) fail(`dist-personal/chrome 버전(${built})이 package.json(${version})과 다릅니다. npm run build:personal을 먼저 실행하세요.`);
if (!noFirefox && !fs.existsSync(xpi)) fail(`서명된 Firefox 파일이 없습니다: ${xpi}\nnpm run sign:personal을 먼저 실행하거나, Firefox 없이 만들려면 --no-firefox를 붙이세요.`);

const name = `VidKeep-${version}`;
const stage = path.join(root, "release", name);
const zip = path.join(root, "release", `${name}.zip`);
fs.rmSync(stage, { recursive: true, force: true });
fs.rmSync(zip, { force: true });
const files = path.join(stage, "files");

// 컴패니언 (등록 시 만들어지는 vidkeep-host.cmd, manifests, 시험 파일은 넣지 않는다)
const comp = path.join(files, "companion");
fs.mkdirSync(comp, { recursive: true });
for (const f of COMPANION_FILES) fs.copyFileSync(path.join(root, "companion", f), path.join(comp, f));
fs.cpSync(chromeSrc, path.join(files, "chrome"), { recursive: true });
if (!noFirefox) {
  fs.mkdirSync(path.join(files, "firefox"));
  fs.copyFileSync(xpi, path.join(files, "firefox", path.basename(xpi)));
}
fs.copyFileSync(path.join(root, "THIRD_PARTY_NOTICES.md"), path.join(files, "THIRD_PARTY_NOTICES.md"));

// 설치 파일: cmd는 CRLF여야 goto/레이블이 안정적으로 동작한다
const crlf = (s) => s.replace(/\r?\n/g, "\r\n");
for (const f of ["설치.cmd", "제거.cmd"]) fs.writeFileSync(path.join(stage, f), crlf(fs.readFileSync(path.join(root, "installer", f), "utf8")));
// 메모장이 한글을 바로 읽도록 BOM을 붙인다
const guide = fs.readFileSync(path.join(root, "installer", "사용법.txt"), "utf8").replaceAll("{VERSION}", version);
fs.writeFileSync(path.join(stage, "사용법.txt"), "﻿" + crlf(guide));

// zip: .NET ZipFile은 한글 이름을 UTF-8(플래그 포함)로 적어 Windows 탐색기에서 깨지지 않는다
const ps = ["pwsh.exe", "powershell.exe"].find((p) => {
  try {
    execFileSync(p, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
});
execFileSync(
  ps,
  [
    "-NoProfile",
    "-Command",
    "Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:VK_SRC, $env:VK_ZIP, [IO.Compression.CompressionLevel]::Optimal, $true)",
  ],
  { stdio: "inherit", env: { ...process.env, VK_SRC: stage, VK_ZIP: zip } },
);
console.log(`만듦: ${zip} (${(fs.statSync(zip).size / 1048576).toFixed(1)} MB)`);
