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
  const declared =
    q('meta[property="og:image" i], meta[name="og:image" i]', "content") ??
    q('meta[name="twitter:image" i]', "content") ??
    q('link[rel="image_src" i]', "href");
  const thumbnail = freshImage(declared) ?? absolute(document.querySelector("video[poster]")?.getAttribute("poster")) ?? videoFrame();
  return { title, thumbnail };
}

// 페이지를 새로 읽지 않고 주소만 바뀌는 사이트(치지직 등)는 대표 이미지(og:image)를 처음 페이지 것 그대로 두는 경우가 많다.
// 대표 이미지가 처음 보인 주소와 지금 주소가 다른데 이미지가 그대로면 지난 페이지 것으로 보고 쓰지 않는다
let ogSeen: { url: string; img: string } | undefined;
function freshImage(img: string | undefined): string | undefined {
  if (!img) return undefined;
  if (!ogSeen || ogSeen.img !== img) {
    ogSeen = { url: location.href, img };
    return img;
  }
  return ogSeen.url === location.href ? img : undefined;
}

// 대표 이미지를 쓸 수 없으면 재생 중인 영상의 한 장면을 작게 떠서 쓴다 (주소마다 한 번)
const frames = new Map<string, string>();
function videoFrame(): string | undefined {
  const cached = frames.get(location.href);
  if (cached) return cached;
  const v = [...document.querySelectorAll("video")]
    .filter((x) => x.readyState >= 2 && x.videoWidth > 0 && !x.paused)
    .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  if (!v) return undefined;
  try {
    const c = document.createElement("canvas");
    c.width = 320;
    c.height = Math.max(1, Math.round((320 * v.videoHeight) / v.videoWidth));
    c.getContext("2d")!.drawImage(v, 0, 0, c.width, c.height);
    const url = c.toDataURL("image/jpeg", 0.7);
    if (url.length < 100) return undefined;
    frames.set(location.href, url);
    return url;
  } catch {
    return undefined; // 다른 사이트 영상(교차 출처)이라 장면을 읽을 수 없음
  }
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
      if (!u || !/^https?:/i.test(u) || seen.has(u) || JUNK_MEDIA.test(u)) continue;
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

// Suno가 미리 넣어 두는 무음 파일·접근 막힘 표시용 파일은 곡이 아니다
const JUNK_MEDIA = /^https:\/\/(?:cdn-o\.suno\.com\/sil-\d+\.mp3|studio-api[^/]*\.suno\.com\/api\/forbidden\.webm)/i;

/** 페이지 변화 뒤 미디어 검사까지 기다리는 시간(ms). 변화가 잦을수록 길게 묶는다 */
const SCAN_DELAY_MS = { default: 800, domReady: 200, loadstart: 300, load: 500, mutation: 1200 } as const;
/** 재생 시작 뒤 썸네일 장면을 다시 보내기까지 */
const META_AFTER_PLAY_MS = 1500;
/** 페이지가 실제로 불러갔는지 다시 확인하기까지 */
const SNIFF_RECHECK_MS = 1500;
/** 미리 받은 다음 영상 후보 검사 주기와 최대 개수 */
const NVOD_CHECK_INTERVAL_MS = 2000;
const NVOD_WAITING_MAX = 60;

let scanTimer: any;
function scheduleScan(delay: number = SCAN_DELAY_MS.default) {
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
// 네이버 영상 플레이어 후보(JSON에서 찾은 것). 페이지가 실제로 그 조각/파일을 받기 시작하면 하나씩 보고한다
interface NvodCandidate {
  title?: string;
  mp4s: { url: string; height?: number }[];
  keys: string[];
}
const nvodWaiting: NvodCandidate[] = [];
const nvodSent = new Set<string>();
let nvodTimer: ReturnType<typeof setInterval> | undefined;
function checkNvod() {
  if (!nvodWaiting.length) {
    if (nvodTimer) clearInterval(nvodTimer);
    nvodTimer = undefined;
    return;
  }
  let names: string[];
  try {
    names = performance.getEntriesByType("resource").map((e) => e.name);
  } catch {
    return;
  }
  for (let i = nvodWaiting.length - 1; i >= 0; i--) {
    const c = nvodWaiting[i];
    if (!names.some((n) => c.keys.some((k) => n.startsWith(k)))) continue;
    nvodWaiting.splice(i, 1);
    const id = c.mp4s[0].url.split("?")[0];
    if (nvodSent.has(id)) continue;
    nvodSent.add(id);
    send({ type: "page.nvod", title: c.title?.slice(0, 300), mp4s: c.mp4s.slice(0, 8), pageUrl: location.href });
  }
}
function addNvod(items: unknown) {
  if (!Array.isArray(items)) return;
  for (const it of items.slice(0, 40) as any[]) {
    const mp4s = (Array.isArray(it?.mp4s) ? it.mp4s : [])
      .filter((m: any) => typeof m?.url === "string" && /^https:\/\//i.test(m.url))
      .map((m: any) => ({ url: String(m.url), height: Number(m.height) || undefined }));
    const keys = (Array.isArray(it?.keys) ? it.keys : []).filter((k: unknown) => typeof k === "string" && /^https:\/\//i.test(k as string)) as string[];
    if (!mp4s.length || !keys.length || nvodSent.has(mp4s[0].url.split("?")[0])) continue;
    if (nvodWaiting.some((w) => w.keys[0] === keys[0])) continue;
    nvodWaiting.push({ title: typeof it.title === "string" ? it.title : undefined, mp4s, keys });
  }
  // 받아 둔 다음 영상(미리 받은 목록)은 재생될 때까지 기다린다. 오래된 후보는 버린다
  if (nvodWaiting.length > NVOD_WAITING_MAX) nvodWaiting.splice(0, nvodWaiting.length - NVOD_WAITING_MAX);
  checkNvod();
  nvodTimer ??= setInterval(checkNvod, NVOD_CHECK_INTERVAL_MS);
}

window.addEventListener("message", (e) => {
  if (e.source !== window || !e.data || e.data.__vidkeep__ !== true) return;
  const d = e.data;
  if (d.type === "nvod") return addNvod(d.items);
  if (d.type === "eme" && typeof d.keySystem === "string") {
    send({ type: "page.eme", keySystem: d.keySystem.slice(0, 100), pageUrl: location.href });
  } else if (d.type === "sniff" && typeof d.url === "string" && (d.kind === "hls" || d.kind === "dash")) {
    const url = absolute(d.url);
    if (!url || !/^https?:/i.test(url)) return;
    const report = () => send({ type: "page.sniff", url, kind: d.kind, pageUrl: location.href });
    if (loadedByPage(url)) report();
    else setTimeout(() => loadedByPage(url) && report(), SNIFF_RECHECK_MS);
  }
});

// 미디어 요소가 새로 로드될 때 (loadstart는 버블링되지 않으므로 캡처 단계에서 받는다)
document.addEventListener("loadstart", () => scheduleScan(SCAN_DELAY_MS.loadstart), true);
// 대표 이미지가 없거나 지난 페이지 것이면 영상이 재생된 뒤 장면으로 썸네일을 다시 보낸다
document.addEventListener("playing", () => setTimeout(sendMeta, META_AFTER_PLAY_MS), true);
document.addEventListener("DOMContentLoaded", () => {
  sendMeta(); // 제목은 DOM 변화로 미뤄지는 검사와 따로 즉시 보낸다
  scheduleScan(SCAN_DELAY_MS.domReady);
});
if (document.readyState !== "loading") sendMeta();
window.addEventListener("load", () => scheduleScan(SCAN_DELAY_MS.load));
new MutationObserver(() => scheduleScan(SCAN_DELAY_MS.mutation)).observe(document, { childList: true, subtree: true });
if (isTop) {
  // SPA 제목 변경
  const titleObs = new MutationObserver(() => {
    lastMeta = "";
    scheduleScan(SCAN_DELAY_MS.load);
  });
  const watchTitle = () => {
    const t = document.querySelector("title");
    if (t) titleObs.observe(t, { childList: true, characterData: true, subtree: true });
  };
  document.addEventListener("DOMContentLoaded", watchTitle);
}

// 라이브 녹화 중 닫기 확인 (백그라운드가 녹화를 시작하면 켜고 끝나면 끈다, close-guard.ts)
if (isTop) {
  let guardOn = false;
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    e.returnValue = ""; // 옛 브라우저용
  };
  api.runtime.onMessage.addListener((m: any) => {
    if (m?.type !== "vk.guard") return;
    const on = !!m.on;
    if (on && !guardOn) window.addEventListener("beforeunload", onBeforeUnload);
    else if (!on && guardOn) window.removeEventListener("beforeunload", onBeforeUnload);
    guardOn = on;
  });
}
