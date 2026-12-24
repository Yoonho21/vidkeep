// 설정 창과 AI 에이전트 연결(개인용 빌드) 안내
import type { Settings } from "../shared/types";
import { SETTING_LIMITS } from "../shared/types";
import { ui } from "./ctx";
import { $, call, toast } from "./dom";

/** 등록 방법을 보여 줄 에이전트: 명령으로 등록하는 것(claude, codex)과 설정 파일에 넣는 것(json) */
type AgentKind = "claude" | "codex" | "json";
const AGENT_KEY = "vk-ai-agent";
const agentSelect = () => $("ai-agent") as HTMLSelectElement;
function agentKind(): AgentKind {
  const v = agentSelect().value;
  return v === "codex" || v === "json" ? v : "claude";
}

/** 지금 고른 에이전트에 VidKeep MCP 서버를 등록하는 명령(또는 설정 JSON) */
export function aiCommand() {
  const script = ui.state?.ai?.script;
  if (!script) return "";
  switch (agentKind()) {
    case "codex":
      return `codex mcp add vidkeep -- node "${script}"`;
    case "json":
      return JSON.stringify({ mcpServers: { vidkeep: { command: "node", args: [script] } } }, null, 2);
    default:
      return `claude mcp add --scope user vidkeep -- node "${script}"`;
  }
}
/** 복사한 뒤 띄울 안내 */
export function aiCopiedMessage() {
  return agentKind() === "json"
    ? "설정 JSON을 복사했습니다. 에이전트 설정 파일의 mcpServers에 vidkeep 부분을 넣으세요."
    : "등록 명령을 복사했습니다. 터미널에 붙여 넣어 실행하세요.";
}
function aiHint() {
  switch (agentKind()) {
    case "codex":
      return "터미널에서 한 번만 실행하면 됩니다. Codex를 다시 켜면 적용됩니다.";
    case "json":
      return "Claude Desktop, Gemini CLI(~/.gemini/settings.json), Cursor(~/.cursor/mcp.json), LM Studio(~/.lmstudio/mcp.json)처럼 MCP를 지원하는 에이전트의 설정 파일에 넣습니다. 로컬 모델은 도구 호출(tool calling)을 잘하는 모델이어야 합니다.";
    default:
      return "터미널에서 한 번만 실행하면 됩니다.";
  }
}

let agentReady = false;
function initAgentSelect() {
  if (agentReady) return;
  agentReady = true;
  const sel = agentSelect();
  try {
    const saved = localStorage.getItem(AGENT_KEY);
    if (saved && [...sel.options].some((o) => o.value === saved)) sel.value = saved;
  } catch {}
  sel.addEventListener("change", () => {
    try {
      localStorage.setItem(AGENT_KEY, sel.value);
    } catch {}
    renderAi();
  });
}

export function renderAi() {
  const ai = ui.state?.ai;
  $("ai-group").hidden = !ai;
  if (!ai) return;
  initAgentSelect();
  const st = $("ai-status");
  let text: string;
  let cls = "";
  if (!ai.on) text = "꺼져 있습니다. 켜면 이 PC의 AI 에이전트(Claude, Codex, 로컬 모델 등)가 찾은 영상 보기, 다운로드, 대기열, 설정 일부를 다룰 수 있습니다.";
  else if (ai.listening) {
    text = "연결 준비됨. 설치 프로그램이 이 PC의 에이전트에 자동으로 등록해 둡니다. 직접 등록하려면 아래 방법을 쓰세요.";
    cls = "ok";
  } else {
    text = ai.error || "컴패니언에 연결하는 중입니다…";
    cls = ai.error ? "err" : "";
  }
  st.textContent = text;
  st.className = `ai-status ${cls}`;
  const cmd = aiCommand();
  $("ai-cmd-box").hidden = !ai.on || !cmd;
  $("ai-cmd").textContent = cmd;
  $("ai-hint").textContent = aiHint();
}

let settingsFilled = false;
export function fillSettings(s: Settings) {
  if (settingsFilled) return;
  settingsFilled = true;
  $("auto-ytdlp-row").hidden = !__PERSONAL__;
  for (const input of document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-key]")) {
    const key = input.dataset.key as keyof Settings;
    const v = s[key];
    // 숫자 칸의 범위는 백그라운드가 저장할 때 쓰는 범위와 같게
    const limits = (SETTING_LIMITS as Record<string, readonly [number, number]>)[key];
    if (limits && input instanceof HTMLInputElement) [input.min, input.max] = limits.map(String);
    if (input instanceof HTMLInputElement && input.type === "checkbox") input.checked = !!v;
    else input.value = String(v ?? "");
    input.addEventListener("change", async () => {
      let val: any;
      if (input instanceof HTMLInputElement && input.type === "checkbox") val = input.checked;
      else if (input instanceof HTMLInputElement && input.type === "number") val = Number(input.value);
      else val = input.value.trim();
      try {
        const ns = await call<Settings>({ type: "ui.setSettings", patch: { [key]: val } });
        if (!(input instanceof HTMLInputElement && input.type === "checkbox")) input.value = String(ns[key]);
        toast("설정을 저장했습니다.");
      } catch (e: any) {
        toast(e.message);
      }
    });
  }
}
