// Firefox용 서명: dist/firefox를 AMO(addons.mozilla.org)에 "직접 배포(unlisted)"로 올려
// Mozilla가 서명한 .xpi를 release/에 받는다. 일반 Firefox에 영구 설치할 수 있다.
//
// API 키 (https://addons.mozilla.org/developers/addon/api/key/ 에서 발급):
//   1) 환경 변수 WEB_EXT_API_KEY, WEB_EXT_API_SECRET  또는
//   2) %USERPROFILE%\.vidkeep-amo.json  {"key": "user:12345:67", "secret": "..."}
// 키는 프로젝트 폴더나 배포 파일에 넣지 않는다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COMPANION_FILES } from "../companion/files.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const release = path.join(root, "release");
const credFile = path.join(os.homedir(), ".vidkeep-amo.json");
// --personal: 유튜브(컴패니언) 포함 개인용 빌드를 서명한다
const personal = process.argv.includes("--personal");
const distDir = path.join(root, personal ? "dist-personal" : "dist", "firefox");
const tag = personal ? "personal-firefox" : "firefox";

let key = process.env.WEB_EXT_API_KEY;
let secret = process.env.WEB_EXT_API_SECRET;
if ((!key || !secret) && fs.existsSync(credFile)) {
  const c = JSON.parse(fs.readFileSync(credFile, "utf8"));
  key ||= c.key;
  secret ||= c.secret;
}
if (!key || !secret) {
  console.error(`AMO API 키가 없습니다.\n  발급: https://addons.mozilla.org/developers/addon/api/key/\n  저장: ${credFile}  →  {"key": "user:...", "secret": "..."}`);
  process.exit(2);
}

// 1) 새로 빌드
execFileSync(process.execPath, [path.join(root, "build.mjs"), ...(personal ? ["--personal"] : [])], { stdio: "inherit" });
const { version } = JSON.parse(fs.readFileSync(path.join(distDir, "manifest.json"), "utf8"));

// 2) 검토용 원본 소스 zip (번들·압축된 코드는 AMO가 원본 제출을 요구할 수 있다)
fs.mkdirSync(release, { recursive: true });
const srcZip = path.join(release, `vidkeep-source-${version}.zip`);
fs.rmSync(srcZip, { force: true });
const include = ["src", "public", "scripts", ...COMPANION_FILES.filter((n) => n.endsWith(".mjs")).map((n) => `companion/${n}`), "installer", "companion/install.cmd", "test/make-media.mjs", "test/server.mjs", "build.mjs", "package.json", "package-lock.json", "tsconfig.json", "README.md", "THIRD_PARTY_NOTICES.md"].filter((p) =>
  fs.existsSync(path.join(root, p)),
);
const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:/Windows", "System32", "tar.exe") : "tar";
execFileSync(tar, ["-a", "-c", "-f", srcZip, "-C", root, ...include], { stdio: "inherit" });

// 3) 서명 요청 (자동 검사 후 보통 수 분 안에 서명됨)
const webExt = path.join(root, "node_modules/web-ext/bin/web-ext.js");
execFileSync(
  process.execPath,
  [
    webExt, "sign",
    "--source-dir", distDir,
    "--artifacts-dir", release,
    "--channel", "unlisted",
    "--upload-source-code", srcZip,
    "--approval-timeout", "3600000",
  ],
  { stdio: "inherit", env: { ...process.env, WEB_EXT_API_KEY: key, WEB_EXT_API_SECRET: secret } },
);

// web-ext가 붙인 이름(<해시>-<버전>.xpi)을 알아보기 쉬운 이름으로 바꾼다
const got = fs.readdirSync(release).find((f) => f.endsWith(`-${version}.xpi`) && !f.startsWith("vidkeep-"));
const finalName = `vidkeep-${version}-${tag}-signed.xpi`;
if (got) fs.renameSync(path.join(release, got), path.join(release, finalName));
const ok = fs.existsSync(path.join(release, finalName));
console.log(ok ? `\n서명 완료: ${path.join(release, finalName)}\nFirefox 창에 이 파일을 끌어다 놓으면 영구 설치됩니다.` : "\n.xpi를 찾지 못했습니다. 위 출력을 확인하세요.");
