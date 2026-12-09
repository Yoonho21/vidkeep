// "찾은 영상" 탭의 카드
import type { DetectedMedia, QueueItem } from "../shared/types";
import { formatBytes, formatDuration } from "../shared/util";
import { choicesOf } from "../shared/choices";
import { ui } from "./ctx";
import { call, el, KIND_LABEL, thumb, toast, urlName } from "./dom";

/** 다운로드 단추를 연달아 눌러 같은 작업이 두 번 생기지 않게 막는 시간 */
const DOUBLE_CLICK_GUARD_MS = 800;

export function queuedOf(m: DetectedMedia): { item: QueueItem; pos: number } | undefined {
  const tabId = ui.tabId;
  const q = ui.state?.queue ?? [];
  const i = q.findIndex((x) => x.tabId === tabId && x.mediaId === m.id);
  return i >= 0 ? { item: q[i], pos: i + 1 } : undefined;
}

export function mediaCard(m: DetectedMedia) {
  const tabId = ui.tabId;
  const blocked = m.drm || !!m.blockedReason;
  const queued = queuedOf(m);
  const meta = el(
    "div",
    { class: "meta" },
    m.preferred ? el("span", { class: "badge pick", text: "추천", title: "이 사이트는 yt-dlp로 받는 편이 화질·소리 합치기가 더 좋습니다" }) : undefined,
    el("span", {
      class: "badge",
      text: m.kind === "youtube" && m.site && m.site !== "YouTube" ? `yt-dlp · ${m.site}` : KIND_LABEL[m.kind] + (m.ext && m.kind === "http" ? ` · ${m.ext.toUpperCase()}` : ""),
    }),
    m.live ? el("span", { class: "badge live", text: "LIVE" }) : undefined,
    m.drm ? el("span", { class: "badge drm", text: "DRM" }) : undefined,
    m.duration != null && m.duration >= 0 ? el("span", { text: formatDuration(m.duration) }) : undefined,
    m.size ? el("span", { text: formatBytes(m.size) }) : undefined,
    m.variants.filter((v) => !v.audioOnly).length > 1 ? el("span", { text: `화질 ${m.variants.filter((v) => !v.audioOnly).length}개` }) : undefined,
    queued ? el("span", { class: "badge queued", text: `대기열 ${queued.pos}번` }) : undefined,
  );

  const actions = el("div", { class: "actions" });
  if (!blocked) {
    let select: HTMLSelectElement | undefined;
    // 화질과 음성 형식(음성만 · M4A/MP3)을 한 선택칸에서 고른다
    const choices = choicesOf(m);
    if (choices.length > 1) {
      select = el("select", { class: "variant", "aria-label": "화질·음성 형식 선택" });
      const video = choices.filter((v) => !v.audioFormat);
      const audio = choices.filter((v) => v.audioFormat);
      if (video.length && audio.length) {
        const vg = el("optgroup", { label: "영상" } as any);
        for (const v of video) vg.append(el("option", { value: v.id, text: v.label }));
        const ag = el("optgroup", { label: "음성만" } as any);
        for (const v of audio) ag.append(el("option", { value: v.id, text: v.label }));
        select.append(vg, ag);
      } else for (const v of choices) select.append(el("option", { value: v.id, text: v.label }));
      const keep = ui.chosen.get(m.id) ?? queued?.item.variantId;
      if (keep && choices.some((v) => v.id === keep)) select.value = keep;
      select.onchange = () => {
        ui.chosen.set(m.id, select!.value);
        // 이미 담긴 영상이면 대기열의 화질도 같이 바꾼다
        if (queued) call({ type: "ui.queueSetVariant", qid: queued.item.qid, variantId: select!.value }).catch((e) => toast(e.message));
      };
      actions.append(select);
    }
    const variantId = () => select?.value ?? choices[0]?.id;
    // 이미 녹화 중인 방송은 다시 녹화하지 않는다 (끝내기는 다운로드 탭에서)
    const dl = el("button", {
      class: "btn primary",
      text: m.recording ? "녹화 중" : m.live ? "녹화" : "다운로드",
      title: m.recording ? "이미 녹화하고 있습니다. 끝내려면 다운로드 탭에서 '녹화 끝내기'를 누르세요." : "",
    });
    if (m.recording) dl.disabled = true;
    dl.onclick = async () => {
      dl.disabled = true;
      try {
        const r = await call<{ canceled?: boolean }>({ type: "ui.download", tabId, mediaId: m.id, variantId: variantId() });
        toast(r?.canceled ? "저장 위치 선택을 취소했습니다." : "다운로드 목록에 추가했습니다.");
      } catch (e: any) {
        toast(e.message);
      } finally {
        setTimeout(() => (dl.disabled = false), DOUBLE_CLICK_GUARD_MS);
      }
    };
    actions.append(dl);
    if (!m.live) {
      const q = el("button", {
        class: "btn queue" + (queued ? " on" : ""),
        text: queued ? "대기열 ✓" : "＋ 대기열",
        title: queued ? "대기열에서 빼기" : "대기열에 담아 두었다가 한 번에 받기",
        "aria-pressed": String(!!queued),
      });
      q.onclick = async () => {
        try {
          const r = await call<{ added: boolean; position?: number }>({ type: "ui.queueAdd", tabId, mediaId: m.id, variantId: variantId() });
          toast(r.added ? `대기열 ${r.position}번에 담았습니다.` : "대기열에서 뺐습니다.");
        } catch (e: any) {
          toast(e.message);
        }
      };
      actions.append(q);
    }
  }
  // 숨기기는 다운로드 항목의 ✕와 같은 자리(제목 줄 오른쪽)에 둔다
  const dismiss = el("button", {
    class: "icon-btn item-x",
    text: "✕",
    title: "목록에서 숨기기",
    "aria-label": "목록에서 숨기기",
    onclick: () => call({ type: "ui.dismissMedia", tabId, mediaId: m.id }).catch(() => {}),
  });
  const name = m.title || urlName(m.url);

  return el(
    "li",
    { class: "card" + (blocked ? " blocked" : "") + (queued ? " queued" : "") + (m.live ? " live" : "") },
    thumb(m),
    el("div", { class: "line" }, el("div", { class: "title", title: `${name}
${m.url}`, text: name }), dismiss),
    meta,
    blocked ? el("div", { class: "reason", text: m.drmReason ?? m.blockedReason ?? "받을 수 없습니다" }) : undefined,
    blocked ? undefined : actions,
  );
}
