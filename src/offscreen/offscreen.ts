// Chrome 전용 offscreen 문서: 서비스 워커 대신 엔진 워커를 소유한다.
import type { EngineCommand, EngineEvent } from "../shared/messages";
import { EngineHost } from "../engine/host";

const host = new EngineHost((e: EngineEvent) => {
  chrome.runtime.sendMessage({ target: "bg", engine: e }).catch(() => {
    /* 서비스 워커가 잠시 꺼져 있으면 다음 메시지에서 다시 깨어난다 */
  });
});

chrome.runtime.onMessage.addListener((msg: { target?: string; command?: EngineCommand }, _s, reply) => {
  if (msg?.target !== "engine" || !msg.command) return;
  host.handle(msg.command).then(reply, (e) => reply({ error: String(e) }));
  return true;
});
