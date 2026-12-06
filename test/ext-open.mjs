// e2e 시험용: 확장의 서비스 워커가 뜰 때까지 기다렸다가 팝업 페이지를 열고, 메시지를 보낼 함수를 돌려준다.
// PC가 바쁘면 서비스 워커가 20초 넘게 걸릴 때가 있어 넉넉히(60초) 기다린다.
export const SW_TIMEOUT = 60000;

export async function waitServiceWorker(ctx) {
  let [sw] = ctx.serviceWorkers();
  sw ??= await ctx.waitForEvent("serviceworker", { timeout: SW_TIMEOUT });
  return sw;
}

export async function openExtension(ctx) {
  const sw = await waitServiceWorker(ctx);
  const extId = new URL(sw.url()).host;
  const ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${extId}/ui/popup.html`);
  return { ui, extId, send: (m) => ui.evaluate((x) => chrome.runtime.sendMessage(x), m) };
}
