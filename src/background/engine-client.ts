// 백그라운드에서 엔진에 명령을 보내고 이벤트를 받는다.
//  - Chrome: offscreen 문서를 만들고 runtime 메시지로 통신
//  - Firefox: 같은 백그라운드 페이지 안에서 EngineHost를 직접 호출
import type { EngineCommand, EngineEvent } from "../shared/messages";

import { EngineHost } from "../engine/host";

type Listener = (e: EngineEvent) => void;
let listener: Listener = () => {};
let ffHost: EngineHost | undefined;
let creating: Promise<void> | undefined;

export function onEngineEvent(l: Listener) {
  listener = l;
  if (!(__BROWSER__ === "firefox")) {
    chrome.runtime.onMessage.addListener((msg: any, sender) => {
      // 엔진 결과는 확장 자체 문서(offscreen)에서만 받는다. 콘텐츠 스크립트(웹 페이지)가 보낸 것은 무시
      if (sender.tab || !sender.url?.startsWith(chrome.runtime.getURL(""))) return;
      if (msg?.target === "bg" && msg.engine) listener(msg.engine as EngineEvent);
    });
  }
}

export async function ensureOffscreen() {
  const url = chrome.runtime.getURL("offscreen/offscreen.html");
  const ctx = await (chrome.runtime as any).getContexts?.({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [url] });
  if (ctx?.length) return;
  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url,
        reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.BLOBS, ...(__PERSONAL__ ? [chrome.offscreen.Reason.USER_MEDIA] : [])],
        justification: __PERSONAL__ ? "영상 세그먼트를 내려받고 합치는 워커와 탭 소리 녹음기를 실행합니다." : "영상 세그먼트를 내려받고 합치는 워커를 실행합니다.",
      })
      .catch((e) => {
        if (!String(e?.message ?? e).includes("single offscreen")) throw e;
      })
      .finally(() => (creating = undefined));
  }
  await creating;
}

export async function engine(command: EngineCommand): Promise<any> {
  if (__BROWSER__ === "firefox") {
    ffHost ??= new EngineHost((e) => listener(e));
    return ffHost.handle(command);
  } else {
    await ensureOffscreen();
    for (let i = 0; i < 20; i++) {
      try {
        const r = await chrome.runtime.sendMessage({ target: "engine", command });
        if (r !== undefined) return r;
      } catch {
        /* offscreen 문서가 아직 준비 중 */
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error("다운로드 엔진(offscreen 문서)에 연결할 수 없습니다.");
  }
}
