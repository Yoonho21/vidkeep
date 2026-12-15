// 대기열: 여러 탭·사이트에서 영상을 담아 두었다가 한 번에 받는다
import type { DetectedMedia, QueueItem } from "../shared/types";
import { COMPANION_LONG_TIMEOUT_MS, COMPANION_MISSING, companionCall } from "./companion";
import { enqueue, pickMedia, suggestSave } from "./jobs";
import { choicesOf, resolveChoice } from "../shared/choices";
import { changed, isPrivateTab, QueueInternal, sameSpace, state, tabMedia } from "./store";

function newQid() {
  return `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function variantList(m: DetectedMedia) {
  return choicesOf(m).map((v) => ({ id: v.id, label: v.label, audioOnly: v.audioOnly }));
}

/** UI로 보낼 모양 (헤더 등 내부 정보 제외). 일반 창과 시크릿 창은 각자 자기 대기열만 본다 */
export function queueView(incognito = false): QueueItem[] {
  return state.queue.filter((q) => sameSpace(q, incognito)).map(({ src, ...q }) => q);
}

/** 대기열 항목 (qid로) */
export function findQueueItem(qid: string) {
  return state.queue.find((q) => q.qid === qid);
}

export function findQueued(tabId: number, mediaId: string) {
  return state.queue.find((q) => q.tabId === tabId && q.mediaId === mediaId);
}

function makeItem(tabId: number, m: DetectedMedia, variantId: string, audioOnly: boolean): QueueInternal {
  const v = resolveChoice(m, variantId)!;
  const title = m.title || state.meta.get(tabId)?.title || "video";
  return {
    qid: newQid(),
    tabId,
    mediaId: m.id,
    variantId: v.id,
    variantLabel: audioOnly && !v.audioOnly ? "음성만" : v.label,
    audioOnly: audioOnly || !!v.audioOnly,
    title,
    kind: m.kind,
    thumbnail: m.thumbnail,
    pageUrl: m.pageUrl,
    duration: m.duration,
    size: m.size,
    live: m.live,
    variants: variantList(m),
    addedAt: Date.now(),
    incognito: isPrivateTab(tabId) || undefined,
    src: structuredClone({ ...m, title }),
  };
}

/** 담기. 이미 담긴 영상이면 빼고 false를 돌려준다(버튼 하나로 담기/빼기) */
export function queueAdd(tabId: number, mediaId: string, variantId: string, audioOnly = false): { added: boolean; position?: number } {
  const ex = findQueued(tabId, mediaId);
  if (ex) {
    queueRemove(ex.qid);
    return { added: false };
  }
  const { m } = pickMedia(tabId, mediaId, variantId);
  if (m.live) throw new Error("생방송 녹화는 대기열에 담을 수 없습니다. 바로 녹화를 눌러 주세요.");
  state.queue.push(makeItem(tabId, m, variantId, audioOnly));
  changed();
  return { added: true, position: queueView(isPrivateTab(tabId)).length };
}

/** 이 페이지에서 받을 수 있는 영상을 모두 담는다 (기본 화질) */
export function queueAddAll(tabId: number): { added: number } {
  let added = 0;
  for (const m of tabMedia(tabId).values()) {
    if (m.drm || m.blockedReason || m.live || !m.variants.length || findQueued(tabId, m.id)) continue;
    state.queue.push(makeItem(tabId, m, m.variants[0].id, false));
    added++;
  }
  if (added) changed();
  return { added };
}

export function queueRemove(qid: string) {
  const i = state.queue.findIndex((q) => q.qid === qid);
  if (i >= 0) {
    state.queue.splice(i, 1);
    changed();
  }
  return true;
}

export function queueMove(qid: string, delta: number) {
  const i = state.queue.findIndex((q) => q.qid === qid);
  const to = i + Math.sign(delta);
  if (i < 0 || to < 0 || to >= state.queue.length) return false;
  const [it] = state.queue.splice(i, 1);
  state.queue.splice(to, 0, it);
  changed();
  return true;
}

export function queueSetVariant(qid: string, variantId: string) {
  const q = state.queue.find((x) => x.qid === qid);
  if (!q) throw new Error("대기열 항목을 찾을 수 없습니다.");
  if (!choicesOf(q.src).some((x) => x.id === variantId)) throw new Error("없는 화질입니다.");
  const v = resolveChoice(q.src, variantId)!;
  q.variantId = v.id;
  q.variantLabel = v.label;
  q.audioOnly = !!v.audioOnly;
  changed();
  return true;
}

export function queueClear(incognito = false) {
  state.queue = state.queue.filter((q) => !sameSpace(q, incognito));
  changed();
  return true;
}

let starting = false;

/**
 * 모두 받기. 개인용 빌드에서 "저장 위치 묻기"가 켜져 있으면 폴더를 한 번만 고른다.
 * 담긴 항목은 다운로드 목록(작업)으로 옮겨지고, 동시 다운로드 수 설정에 따라 차례로 받는다.
 */
/**
 * 대기열을 모두 받기 시작한다.
 * opts.byAi: AI(MCP)가 부른 경우. 폴더 선택 창을 띄우지 않고 기본 폴더에 받는다.
 */
export async function queueStart(opts: { byAi?: boolean; incognito?: boolean } = {}): Promise<{ started: number; failed: string[]; canceled?: boolean }> {
  const incognito = !!opts.incognito;
  const mine = () => state.queue.filter((q) => sameSpace(q, incognito));
  if (starting) throw new Error("이미 시작하는 중입니다.");
  if (!mine().length) throw new Error("대기열이 비어 있습니다.");
  starting = true;
  try {
    let folder: string | undefined;
    if (__PERSONAL__ && state.settings.saveAs && !opts.byAi) {
      try {
        const r = await companionCall<{ path?: string }>("pickFolder", { count: mine().length, private: incognito }, COMPANION_LONG_TIMEOUT_MS);
        if (!r?.path) return { started: 0, failed: [], canceled: true };
        folder = r.path;
      } catch (e: any) {
        // 컴패니언이 없으면 기본 다운로드 폴더에 받는다
        if (String(e?.message) !== COMPANION_MISSING) throw e;
      }
    }
    const sep = folder?.includes("\\") ? "\\" : "/";
    const used = new Set<string>();
    const items = mine();
    let started = 0;
    const failed: string[] = [];
    for (const q of items) {
      try {
        let targetPath: string | undefined;
        if (folder) {
          const s = suggestSave(q.tabId, q.mediaId, q.variantId, q.audioOnly, q.src);
          // 같은 묶음 안에서 이름이 겹치면 번호를 붙인다 (폴더에 이미 있는 파일은 컴패니언이 처리)
          let name = s.filename;
          for (let n = 2; used.has(`${name}.${s.ext}`.toLowerCase()); n++) name = `${s.filename} (${n})`;
          used.add(`${name}.${s.ext}`.toLowerCase());
          targetPath = `${folder.replace(/[\\/]+$/, "")}${sep}${name}.${s.ext}`;
        }
        enqueue(q.tabId, q.mediaId, q.variantId, q.audioOnly, { targetPath, snapshot: q.src, uniqueTarget: true, byAi: opts.byAi, incognito: !!q.incognito });
        started++;
        queueRemove(q.qid);
      } catch (e: any) {
        failed.push(`${q.title}: ${String(e?.message ?? e)}`);
      }
    }
    changed();
    return { started, failed };
  } finally {
    starting = false;
  }
}
