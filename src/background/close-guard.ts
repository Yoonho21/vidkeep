// 라이브 녹화 중에 브라우저(또는 녹화하던 탭)를 닫으려 하면 브라우저의 "사이트에서 나가시겠습니까?" 확인창이 뜨게 한다.
//  - 확장은 브라우저 종료 자체를 막을 수 없으므로, 녹화하던 탭의 페이지에 beforeunload 처리기를 붙이는 방식이다
//  - 문구는 브라우저가 정한 기본 문구만 나온다 (사이트가 바꿀 수 없게 막혀 있음)
//  - 브라우저 규칙상 사용자가 그 페이지를 한 번이라도 누른 적이 있어야 창이 뜬다
//  - 녹화가 끝나면(끝내기·방송 종료·취소·오류) 바로 뗀다
import { api } from "../shared/util";
import { onChange, state } from "./store";

let guarded = new Set<number>();

function wanted(): Set<number> {
  const out = new Set<number>();
  for (const j of state.jobs.values()) {
    // yt-dlp 녹화(kind youtube)는 브라우저와 따로 돌아 브라우저를 닫아도 이어지므로 묻지 않는다
    if (j.live && j.kind !== "youtube" && (j.state === "preparing" || j.state === "downloading") && j.tabId >= 0) out.add(j.tabId);
  }
  return out;
}

function send(tabId: number, on: boolean) {
  try {
    const p: any = api.tabs.sendMessage(tabId, { type: "vk.guard", on }, { frameId: 0 });
    p?.catch?.(() => {});
  } catch {
    /* 탭이 닫혔거나 콘텐츠 스크립트가 없음 */
  }
}

function sync() {
  const want = wanted();
  for (const t of want) if (!guarded.has(t)) send(t, true);
  for (const t of guarded) if (!want.has(t)) send(t, false);
  guarded = want;
}

export function installCloseGuard() {
  onChange(sync);
  // 녹화 중에 페이지를 새로 읽으면 처리기가 사라지므로 다시 붙인다
  api.tabs.onUpdated.addListener((tabId, info) => {
    if (info.status === "complete" && guarded.has(tabId)) send(tabId, true);
  });
  api.tabs.onRemoved.addListener((tabId) => guarded.delete(tabId));
}
