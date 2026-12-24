// "대기열" 탭의 항목과 요약
import type { QueueItem } from "../shared/types";
import { isDefaultVariantLabel } from "../shared/types";
import { formatBytes, formatDuration } from "../shared/util";
import { ui } from "./ctx";
import { call, el, hostOf, thumb, toast } from "./dom";

export function queueRow(q: QueueItem, i: number, n: number) {
  const tabId = ui.tabId;
  const where = q.tabId === tabId ? "이 탭" : hostOf(q.pageUrl) || "다른 탭";
  const info: string[] = [where];
  if (q.duration != null && q.duration > 0) info.push(formatDuration(q.duration));
  if (q.size) info.push(formatBytes(q.size));

  let control: HTMLElement;
  if (q.variants.length > 1) {
    const s = el("select", { class: "variant small", "aria-label": `${q.title} 화질` });
    for (const v of q.variants) s.append(el("option", { value: v.id, text: v.label }));
    s.value = q.variantId;
    s.onchange = () => call({ type: "ui.queueSetVariant", qid: q.qid, variantId: s.value }).catch((e) => toast(e.message));
    control = s;
  } else control = el("span", { class: "chip", text: !isDefaultVariantLabel(q.variantLabel) ? q.variantLabel : "원본" });

  const btn = (text: string, label: string, fn: () => Promise<unknown>, disabled = false, cls = "icon-btn") => {
    const b = el("button", { class: cls, text, title: label, "aria-label": label });
    b.disabled = disabled;
    b.onclick = () => fn().catch((e) => toast(e.message));
    return b;
  };
  // 찾은 영상·다운로드 항목과 같은 틀: 썸네일 | 제목 줄(순서 번호, 제목, ✕) / 정보 / 화질 + 순서 바꾸기
  return el(
    "li",
    { class: "qitem" + (q.restored ? " restored" : "") },
    thumb(q),
    el(
      "div",
      { class: "line" },
      el("span", { class: "qpos", text: String(i + 1), title: `${i + 1}번째로 받습니다` }),
      el("div", { class: "title", title: q.title, text: q.title }),
      btn("✕", "대기열에서 빼기", () => call({ type: "ui.queueRemove", qid: q.qid }), false, "icon-btn item-x"),
    ),
    el("div", { class: "meta" }, ...info.map((t) => el("span", { text: t }))),
    el(
      "div",
      { class: "actions" },
      control,
      el(
        "span",
        { class: "qmove" },
        btn("↑", "위로", () => call({ type: "ui.queueMove", qid: q.qid, delta: -1 }), i === 0),
        btn("↓", "아래로", () => call({ type: "ui.queueMove", qid: q.qid, delta: 1 }), i === n - 1),
      ),
    ),
    q.restored ? el("div", { class: "warn small", text: "브라우저를 다시 켜서 로그인 정보가 빠졌을 수 있습니다. 실패하면 페이지를 다시 열고 담아 주세요." }) : undefined,
  );
}

/** 대기열 모두 받기. 시작하면 onStarted (다운로드 탭으로 옮기기 등) */
export async function startQueue(btn: HTMLButtonElement, onStarted: () => void) {
  btn.disabled = true;
  try {
    const r = await call<{ started: number; failed: string[]; canceled?: boolean }>({ type: "ui.queueStart", incognito: !!ui.state?.incognito });
    if (r.canceled) toast("폴더 선택을 취소했습니다.");
    else {
      toast(r.failed.length ? `${r.started}개 시작, ${r.failed.length}개 실패: ${r.failed[0]}` : `${r.started}개를 받기 시작했습니다.`);
      onStarted();
    }
  } catch (e: any) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
}

export function queueSummary(q: QueueItem[]) {
  const tabId = ui.tabId;
  const size = q.reduce((n, x) => n + (x.size ?? 0), 0);
  const others = q.filter((x) => x.tabId !== tabId).length;
  const parts: string[] = [];
  if (others) parts.push(`다른 탭 ${others}개 포함`);
  if (size) parts.push(`약 ${formatBytes(size)} 이상`);
  return parts.join(" · ");
}
