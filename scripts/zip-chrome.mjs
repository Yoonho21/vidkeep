// dist/chrome을 release/vidkeep-chrome-<버전>.zip으로 묶는다 (Chrome 웹 스토어 업로드·보관용).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const out = path.join(root, "release", `vidkeep-chrome-${version}.zip`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.rmSync(out, { force: true });
// Windows 10 이상에 기본으로 있는 tar(bsdtar)로 zip을 만든다.
const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:/Windows", "System32", "tar.exe") : "tar";
execFileSync(tar, ["-a", "-c", "-f", out, "-C", path.join(root, "dist", "chrome"), "."], { stdio: "inherit" });
console.log("만듦:", out);
