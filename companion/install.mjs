// VidKeep 컴패니언 등록 (Windows, 현재 사용자만). 관리자 권한 불필요.
//  - companion/vidkeep-host.cmd 생성 (node 경로 고정)
//  - 브라우저별 네이티브 메시징 매니페스트 작성
//  - HKCU 레지스트리에 등록: Chrome, Brave, Brave Origin, Edge, Firefox
// 해제: node companion/install.mjs --uninstall
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromeIdFromKey, readPublicKey } from "./chrome-key.mjs";

const NAME = "com.vidkeep.ytdlp";
const FIREFOX_ID = "vidkeep@local.dev";
const dir = path.dirname(fileURLToPath(import.meta.url));
const uninstall = process.argv.includes("--uninstall");

const REG = {
  chrome: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NAME}`,
  brave: `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NAME}`,
  braveOrigin: `HKCU\\Software\\BraveSoftware\\Brave-Origin\\NativeMessagingHosts\\${NAME}`,
  edge: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NAME}`,
  firefox: `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${NAME}`,
};

if (uninstall) {
  for (const k of Object.values(REG)) {
    try {
      execFileSync("reg", ["delete", k, "/f"], { stdio: "ignore" });
      console.log("삭제:", k);
    } catch {}
  }
  console.log("컴패니언 등록을 해제했습니다.");
  process.exit(0);
}

const cmdPath = path.join(dir, "vidkeep-host.cmd");
fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "%~dp0host.mjs" %*\r\n`);

const chromeId = chromeIdFromKey(readPublicKey());
const manDir = path.join(dir, "manifests");
fs.mkdirSync(manDir, { recursive: true });
const base = { name: NAME, description: "VidKeep companion (yt-dlp)", path: cmdPath, type: "stdio" };
const chromeMan = path.join(manDir, `${NAME}.chrome.json`);
const firefoxMan = path.join(manDir, `${NAME}.firefox.json`);
fs.writeFileSync(chromeMan, JSON.stringify({ ...base, allowed_origins: [`chrome-extension://${chromeId}/`] }, null, 2));
fs.writeFileSync(firefoxMan, JSON.stringify({ ...base, allowed_extensions: [FIREFOX_ID] }, null, 2));

const set = (key, file) => {
  execFileSync("reg", ["add", key, "/ve", "/t", "REG_SZ", "/d", file, "/f"], { stdio: "ignore" });
  console.log("등록:", key);
};
set(REG.chrome, chromeMan);
set(REG.brave, chromeMan);
set(REG.braveOrigin, chromeMan);
set(REG.edge, chromeMan);
set(REG.firefox, firefoxMan);
console.log(`\n완료. Chrome/Brave 확장 ID: ${chromeId}, Firefox: ${FIREFOX_ID}`);
// 통합 설치(setup.mjs)에서 부르면 안내는 setup.mjs가 한다
if (process.argv.includes("--from-setup")) process.exit(0);
console.log(`이 폴더(${dir})를 옮기면 다시 실행하세요.`);

// AI 에이전트(MCP) 연결 안내: 에이전트에 VidKeep MCP 서버를 등록하는 방법
const mcpScript = path.join(dir, "mcp.mjs");
console.log("\n[AI 에이전트 연결 (선택)] AI 에이전트가 VidKeep을 쓰게 하려면:");
console.log('  1) 브라우저의 VidKeep 설정(톱니바퀴) → "AI 에이전트 연결" 켜기');
console.log(`  2) Claude Code: claude mcp add --scope user vidkeep -- node "${mcpScript}"`);
console.log(`     Codex:       codex mcp add vidkeep -- node "${mcpScript}"`);
console.log("     그 밖의 에이전트(Claude Desktop·Gemini CLI·Cursor·LM Studio 등): 설정 파일의 mcpServers에 아래를 추가");
console.log(JSON.stringify({ vidkeep: { command: process.execPath, args: [mcpScript] } }, null, 2).replace(/^/gm, "     "));
