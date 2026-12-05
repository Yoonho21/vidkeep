// 격리된 콘텐츠 스크립트: 페이지 제목·썸네일, <video>/<audio> 주소를 모아 백그라운드에 보낸다.
import type { ContentMessage, DomMediaItem } from "../shared/messages";

const api: typeof chrome = (globalThis as any).browser ?? (globalThis as any).chrome;
const isTop = window === window.top;
const send = (m: ContentMessage) => {
  try {
    api.runtime.sendMessage(m)?.catch?.(() => {});
  } catch {
    /* 확장 프로그램이 다시 로드됨 */
  }
};

function absolute(u: string | null | undefined): string | undefined {
  if (!u) return undefined;
  try {
    return new URL(u, location.href).href;
  } catch {
    return undefined;
  }
}

function pageMeta() {
  const q = (sel: string, attr: string) => absolute(document.querySelector(sel)?.getAttribute(attr));
  const ogTitle = document.querySelector<HTMLMetaElement>('meta[property="og:title" i], meta[name="og:title" i], meta[name="twitter:title" i]')?.content;
  // og:title은 보통 "영상 제목"만 담고, document.title은 "영상 제목 | 사이트" 또는 사이트 이름만인 경우가 많다
  const doc = (document.title || "").trim();
  const og = (ogTitle || "").trim();
  const picked = og && (!doc || doc.includes(og) || og.length >= 8) ? og : doc || og;
  // "제목 : 네이버 블로그", "제목 | 사이트" 처럼 끝에 붙은 사이트 이름을 뗀다
  const site = document.querySelector<HTMLMetaElement>('meta[property="og:site_name" i]')?.content?.trim();
  const SITE_SUFFIX = /\s*[:|·\-–—]\s*(?:동영상\s+)?(네이버\s?블로그|네이버\s?카페|네이버\s?TV|NAVER|Daum|티스토리|YouTube|Vimeo|Dailymotion)\s*$/i;
  let title = picked.replace(SITE_SUFFIX, "");
  if (site && site.length < 40) {
    const esc = site.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    title = title.replace(new RegExp(`\\s*[:|·\\-–—]\\s*${esc}\\s*$`, "i"), "");
  }
  if (!title.trim()) title = picked;
  const thumbnail =
    q('meta[property="og:image" i], meta[name="og:image" i]', "content") ??
    q('meta[name="twitter:image" i]', "content") ??
    q('link[rel="image_src" i]', "href") ??
    absolute(document.querySelector("video[poster]")?.getAttribute("poster"));
  return { title, thumbnail };
}

let lastMeta = "";
function sendMeta() {
  if (!isTop) return;
  const m = pageMeta();
  const key = m.title + "|" + m.thumbnail;
  if (key === lastMeta) return;
  lastMeta = key;
  send({ type: "page.meta", title: m.title, thumbnail: m.thumbnail, pageUrl: location.href });
}

const seen = new Set<string>();
function scanMedia() {
  const items: DomMediaItem[] = [];
  const els = document.querySelectorAll<HTMLMediaElement | HTMLSourceElement>("video, audio, video > source, audio > source");
  for (const el of els) {
    const candidates = el instanceof HTMLMediaElement ? [el.currentSrc, el.getAttribute("src")] : [el.getAttribute("src")];
    for (const c of candidates) {
      const u = absolute(c);
      if (!u || !/^https?:/i.test(u) || seen.has(u)) continue;
      seen.add(u);
      const media = el instanceof HTMLMediaElement ? el : el.parentElement;
      items.push({
        url: u,
        tag: el instanceof HTMLSourceElement ? "source" : (el.tagName.toLowerCase() as "video" | "audio"),
        poster: media instanceof HTMLVideoElement ? absolute(media.getAttribute("poster")) : undefined,
      });
    }
  }
  if (items.length) {
    const m = pageMeta();
    send({ type: "page.media", items, title: isTop ? m.title : "", thumbnail: m.thumbnail, pageUrl: location.href });
  }
}

let scanTimer: any;
function scheduleScan(delay = 800) {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(() => {
    scanMedia();
    sendMeta();
  }, delay);
}

// 페이지 스크립트(MAIN world)에서 온 관찰 결과. 실제로 페이지가 받은 리소스인지 확인한다.
function loadedByPage(url: string): boolean {
  try {
    return performance.getEntriesByName(url).length > 0;
  } catch {
    return false;
  }
}
window.addEventListener("message", (e) => {
  if (e.source !== window || !e.data || e.data.__vidkeep__ !== true) return;
  const d = e.data;
  if (d.type === "eme" && typeof d.keySystem === "string") {
    send({ type: "page.eme", keySystem: d.keySystem.slice(0, 100), pageUrl: location.href });
  } else if (d.type === "sniff" && typeof d.url === "string" && (d.kind === "hls" || d.kind === "dash")) {
    const url = absolute(d.url);
    if (!url || !/^https?:/i.test(url)) return;
    const report = () => send({ type: "page.sniff", url, kind: d.kind, pageUrl: location.href });
    if (loadedByPage(url)) report();
    else setTimeout(() => loadedByPage(url) && report(), 1500);
  }
});

// 미디어 요소가 새로 로드될 때 (loadstart는 버블링되지 않으므로 캡처 단계에서 받는다)
document.addEventListener("loadstart", () => scheduleScan(300), true);
document.addEventListener("DOMContentLoaded", () => {
  sendMeta(); // 제목은 DOM 변화로 미뤄지는 검사와 따로 즉시 보낸다
  scheduleScan(200);
});
if (document.readyState !== "loading") sendMeta();
window.addEventListener("load", () => scheduleScan(500));
new MutationObserver(() => scheduleScan(1200)).observe(document, { childList: true, subtree: true });
if (isTop) {
  // SPA 제목 변경
  const titleObs = new MutationObserver(() => {
    lastMeta = "";
    scheduleScan(500);
  });
  const watchTitle = () => {
    const t = document.querySelector("title");
    if (t) titleObs.observe(t, { childList: true, characterData: true, subtree: true });
  };
  document.addEventListener("DOMContentLoaded", watchTitle);
}
