// Chrome 전용 offscreen 문서: 서비스 워커 대신 엔진 워커와 탭 소리 녹음기를 소유한다.
import type { EngineCommand, EngineEvent, TabAudioCommand, TabAudioEvent } from "../shared/messages";
import { EngineHost } from "../engine/host";
import { TabAudioRecorder } from "./tab-audio";

const toBg = (msg: object) =>
  chrome.runtime.sendMessage({ target: "bg", ...msg }).catch(() => {
    /* 서비스 워커가 잠시 꺼져 있으면 다음 메시지에서 다시 깨어난다 */
  });

const host = new EngineHost((e: EngineEvent) => toBg({ engine: e }));
const audio = __PERSONAL__ ? new TabAudioRecorder((e: TabAudioEvent) => toBg({ tabAudio: e })) : undefined;

chrome.runtime.onMessage.addListener((msg: { target?: string; command?: EngineCommand; audio?: TabAudioCommand }, sender, reply) => {
  // 명령은 백그라운드(서비스 워커)에서만 받는다
  if (sender.tab || !sender.url?.startsWith(chrome.runtime.getURL(""))) return;
  if (msg?.target === "engine" && msg.command) {
    host.handle(msg.command).then(reply, (e) => reply({ error: String(e) }));
    return true;
  }
  if (msg?.target === "tabaudio" && msg.audio && audio) {
    audio.handle(msg.audio).then(
      (result) => reply({ ok: true, result }),
      (e) => reply({ ok: false, error: String(e?.message ?? e) }),
    );
    return true;
  }
});
