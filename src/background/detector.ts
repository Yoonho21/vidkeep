// 영상 자동 감지
//  1) 네트워크: 모든 응답 헤더를 보고 HLS/DASH/영상 파일을 판별 (webRequest, 읽기 전용)
//  2) 페이지 DOM: <video>/<audio>/<source>의 http(s) 주소 (콘텐츠 스크립트)
//  3) 페이지 응답 검사: fetch/XHR 응답 내용이 #EXTM3U 또는 <MPD 로 시작하면 보고 (MAIN world 스크립트)
import type { ContentMessage } from "../shared/messages";
import type { DetectedMedia, HeaderList, MediaKind, Variant } from "../shared/types";
import { parseDash, parseHls, isHlsText, isMpdText } from "../shared/manifest";
import {
  api,
  extFromMime,
  extFromUrl,
  hashString,
  isDashHint,
  isHlsHint,
  isSegmentUrl,
  MEDIA_EXTS,
  safeUrl,
  splitHeaders,
  unsupportedHost,
} from "../shared/util";
import { addHeaderRules, hostsOf, removeHeaderRules } from "./headers";
import { changed, state, tabChildren, tabMedia } from "./store";

// ---------- 요청 헤더 보관 (2분) ----------
const byRequest = new Map<string, { t: number; h: HeaderList }>();
const byUrl = new Map<string, { t: number; h: HeaderList }>();
const TTL = 120_000;
function prune(now: number) {
  for (const [k, v] of byRequest) if (now - v.t > TTL) byRequest.delete(k);
  for (const [k, v] of byUrl) if (now - v.t > TTL) byUrl.delete(k);
}
let lastPrune = 0;

export function headersForUrl(url: string): HeaderList {
  return byUrl.get(url)?.h ?? [];
}

const extOrigin = api.runtime.getURL("").replace(/\/$/, "");
function isOwnRequest(d: any): boolean {
  const o: string = d.initiator || d.originUrl || d.documentUrl || "";
  return o.startsWith(extOrigin) || /^(chrome|moz)-extension:/.test(o);
}

// ---------- 분석 중복 방지 ----------
const analyzing = new Map<string, Promise<void>>();

export async function fetchText(url: string, headers: HeaderList): Promise<string> {
  const { rule, fetch: fh } = splitHeaders(headers);
  const key = `probe-${hashString(url + Math.random())}`;
  await addHeaderRules(key, hostsOf([url]), rule);
  try {
    const h = new Headers();
    for (const [k, v] of fh) {
      try {
        h.set(k, v);
      } catch {
        /* 무시 */
      }
    }
    const res = await fetch(url, { headers: h, credentials: "include", cache: "no-store", signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > 20_000_000) throw new Error("매니페스트가 너무 큽니다");
    return text;
  } finally {
    await removeHeaderRules(key);
  }
}

function titleFor(tabId: number, url?: string): string | undefined {
  const m = state.meta.get(tabId);
  if (m?.title) return m.title;
  const u = safeUrl(url);
  if (u) {
    const last = decodeURIComponent(u.pathname.split("/").pop() || "").replace(/\.[a-z0-9]{2,5}$/i, "");
    if (last && !/^(index|master|playlist|manifest|video|media|chunklist.*|\d+)$/i.test(last)) return last;
  }
  return undefined;
}

function upsert(m: DetectedMedia) {
  const map = tabMedia(m.tabId);
  const prev = map.get(m.id);
  map.set(m.id, prev ? { ...prev, ...m, detectedAt: prev.detectedAt } : m);
  changed(m.tabId);
}

/** HLS/DASH 매니페스트를 받아 분석한 뒤 목록에 올린다 */
export function analyzeManifest(tabId: number, url: string, kind: "hls" | "dash" | "unknown", headers: HeaderList, pageUrl?: string, source: DetectedMedia["source"] = "network") {
  const id = `m-${hashString(url)}`;
  if (tabMedia(tabId).has(id) || tabChildren(tabId).has(url)) return;
  const key = `${tabId}|${url}`;
  if (analyzing.has(key)) return;
  const p = (async () => {
    let text: string;
    try {
      text = await fetchText(url, headers);
    } catch (e) {
      console.debug("[VidKeep] 매니페스트를 받을 수 없음", url, e);
      return;
    }
    const realKind: MediaKind | undefined = isHlsText(text) ? "hls" : isMpdText(text) ? "dash" : undefined;
    if (!realKind) return;
    const base: DetectedMedia = {
      id,
      tabId,
      kind: realKind,
      url,
      pageUrl: pageUrl ?? state.meta.get(tabId)?.pageUrl,
      title: titleFor(tabId),
      thumbnail: state.meta.get(tabId)?.thumbnail,
      drm: false,
      variants: [],
      headers,
      detectedAt: Date.now(),
      source,
    };
    const lang = state.settings.preferredAudioLang;
    if (realKind === "hls") {
      const r = parseHls(text, url, lang);
      if (r.type === "master") {
        base.variants = r.variants;
        base.drm = r.drm;
        base.drmReason = r.drmReason;
        const kids = tabChildren(tabId);
        for (const v of r.variants) {
          if (v.video) kids.add(v.video);
          if (v.audio) kids.add(v.audio);
        }
        // 하위 플레이리스트가 먼저 따로 올라와 있었다면 정리
        const map = tabMedia(tabId);
        for (const [mid, mm] of map) if (kids.has(mm.url)) map.delete(mid);
        // 가장 좋은 화질의 플레이리스트로 길이·라이브·DRM 확인
        const first = r.variants.find((v) => v.video) ?? r.variants[0];
        const probeUrl = first?.video ?? first?.audio;
        if (probeUrl && !base.drm) {
          try {
            const mt = await fetchText(probeUrl, headers);
            const mr = parseHls(mt, probeUrl, lang);
            if (mr.type === "media") {
              base.duration = mr.live ? -1 : mr.duration;
              base.live = mr.live;
              if (mr.drm) {
                base.drm = true;
                base.drmReason = mr.drmReason;
              }
            }
          } catch {
            /* 길이는 모를 수도 있다 */
          }
        }
      } else {
        if (!r.segments.length) return; // 자막 등
        base.variants = [{ id: "single", label: "기본", video: url }];
        base.duration = r.live ? -1 : r.duration;
        base.live = r.live;
        base.drm = r.drm;
        base.drmReason = r.drmReason;
      }
    } else {
      try {
        const d = parseDash(text, url, lang);
        base.variants = d.variants;
        base.duration = d.live ? -1 : d.duration;
        base.live = d.live;
        base.drm = d.drm;
        base.drmReason = d.drmReason;
        if (d.live) base.blockedReason = "라이브 DASH 녹화는 아직 지원하지 않습니다.";
      } catch (e) {
        console.debug("[VidKeep] MPD 해석 실패", e);
        return;
      }
    }
    if (!base.variants.length && !base.drm) return;
    // 분석하는 동안 상위(master) 플레이리스트가 이 주소를 하위 화질로 등록했을 수 있다
    const kids = tabChildren(tabId);
    if (kids.has(url)) return;
    if (realKind === "hls" && base.variants.length > 1) {
      const map = tabMedia(tabId);
      for (const [mid, mm] of map) if (mid !== id && kids.has(mm.url)) map.delete(mid);
    }
    upsert(base);
  })().finally(() => analyzing.delete(key));
  analyzing.set(key, p);
}

function addProgressive(tabId: number, url: string, opts: { mime?: string; size?: number; headers: HeaderList; source: DetectedMedia["source"]; pageUrl?: string; poster?: string; rangeable?: boolean }) {
  const u = safeUrl(url);
  if (!u) return;
  const ext = extFromMime(opts.mime) ?? extFromUrl(u);
  if (!ext || !MEDIA_EXTS.has(ext)) return;
  const clean = new URL(u.href);
  clean.hash = "";
  const id = `p-${hashString(clean.href)}`;
  const map = tabMedia(tabId);
  const prev = map.get(id);
  const audio = /^audio\//i.test(opts.mime || "") || ["mp3", "m4a", "ogg", "oga", "opus", "wav", "flac", "aac"].includes(ext);
  const v: Variant = { id: "file", label: audio ? "음성 파일" : "원본 파일", video: clean.href };
  upsert({
    id,
    tabId,
    kind: "http",
    url: clean.href,
    pageUrl: opts.pageUrl ?? state.meta.get(tabId)?.pageUrl,
    title: prev?.title ?? titleFor(tabId, clean.href),
    thumbnail: opts.poster ?? prev?.thumbnail ?? state.meta.get(tabId)?.thumbnail,
    mime: opts.mime ?? prev?.mime,
    ext,
    size: opts.size ?? prev?.size,
    drm: false,
    variants: [v],
    headers: opts.headers.length ? opts.headers : prev?.headers ?? [],
    detectedAt: Date.now(),
    source: prev?.source ?? opts.source,
  });
}

function hasManifest(tabId: number) {
  for (const m of tabMedia(tabId).values()) if (m.kind !== "http") return true;
  return false;
}

async function tabsForInitiator(initiator?: string): Promise<number[]> {
  const o = safeUrl(initiator);
  if (!o || !/^https?:$/.test(o.protocol)) return [];
  const tabs = await api.tabs.query({ url: `${o.origin}/*` }).catch(() => [] as chrome.tabs.Tab[]);
  return tabs.map((t) => t.id!).filter((id) => id >= 0);
}

function onResponse(d: any) {
  if (d.statusCode < 200 || d.statusCode > 299) return;
  if (isOwnRequest(d)) return;
  const u = safeUrl(d.url);
  if (!u || !/^https?:$/.test(u.protocol)) return;
  const pageHost = safeUrl(d.initiator || d.originUrl || d.documentUrl)?.hostname ?? "";
  if (unsupportedHost(u.hostname) || unsupportedHost(pageHost)) return;
  if (isSegmentUrl(u)) return;

  const hdr = new Map<string, string>();
  for (const h of d.responseHeaders ?? []) if (h.value != null) hdr.set(h.name.toLowerCase(), h.value);
  const mime = hdr.get("content-type") || "";
  const reqHeaders = byRequest.get(d.requestId)?.h ?? byUrl.get(d.url)?.h ?? [];

  const deliver = async (fn: (tabId: number) => void) => {
    if (d.tabId >= 0) fn(d.tabId);
    else for (const t of await tabsForInitiator(d.initiator || d.originUrl || d.documentUrl)) fn(t);
  };

  if (isHlsHint(d.url, mime)) return void deliver((t) => analyzeManifest(t, d.url, "hls", reqHeaders));
  if (isDashHint(d.url, mime)) return void deliver((t) => analyzeManifest(t, d.url, "dash", reqHeaders));

  const ext = extFromMime(mime) ?? extFromUrl(u);
  const isMediaType = d.type === "media" || /^(video|audio)\//i.test(mime);
  if (!isMediaType && !(ext && MEDIA_EXTS.has(ext) && /octet-stream|binary/i.test(mime))) return;
  if (/mp2t/i.test(mime) || ext === "ts") return; // 대부분 HLS 조각
  // 부분 요청을 쪼개 보내는 플레이어(주소에 range 파라미터)는 조각이라 제외
  if (/[?&](range|bytestart|byterange)=/i.test(u.search)) return;
  let size: number | undefined;
  const cr = hdr.get("content-range");
  if (cr && /\/(\d+)$/.test(cr)) size = Number(cr.match(/\/(\d+)$/)![1]);
  else if (hdr.get("content-length")) size = Number(hdr.get("content-length"));
  const min = state.settings.minSizeKB * 1024;
  deliver((t) => {
    if (size != null && size < min) return;
    if (hasManifest(t) && (size == null || size < 20 * 1024 * 1024)) return;
    addProgressive(t, d.url, { mime, size, headers: reqHeaders, source: "network", rangeable: hdr.get("accept-ranges") === "bytes" || !!cr });
  });
}

export function installNetworkDetector() {
  const filter = { urls: ["<all_urls>"], types: ["xmlhttprequest", "media", "other", "main_frame", "sub_frame", "object"] as chrome.webRequest.ResourceType[] };
  const reqSpec = (__BROWSER__ === "firefox") ? ["requestHeaders"] : ["requestHeaders", "extraHeaders"];
  api.webRequest.onSendHeaders.addListener(
    (d) => {
      if (isOwnRequest(d)) return;
      const h: HeaderList = (d.requestHeaders ?? []).filter((x) => x.value != null).map((x) => [x.name, x.value!]);
      const rec = { t: Date.now(), h };
      byRequest.set(d.requestId, rec);
      byUrl.set(d.url, rec);
      if (d.timeStamp - lastPrune > 30_000) {
        lastPrune = d.timeStamp;
        prune(Date.now());
      }
    },
    filter,
    reqSpec as any,
  );
  const resSpec = (__BROWSER__ === "firefox") ? ["responseHeaders"] : ["responseHeaders", "extraHeaders"];
  api.webRequest.onResponseStarted.addListener(onResponse, filter, resSpec as any);
}

/** 콘텐츠 스크립트 메시지 처리 */
export function handleContentMessage(msg: ContentMessage, tabId: number) {
  if (tabId < 0) return;
  const pageHost = safeUrl(msg.pageUrl)?.hostname ?? "";
  if (unsupportedHost(pageHost)) return;
  switch (msg.type) {
    case "page.meta": {
      const prev = state.meta.get(tabId) ?? {};
      state.meta.set(tabId, { ...prev, title: msg.title || prev.title, thumbnail: msg.thumbnail || prev.thumbnail, pageUrl: msg.pageUrl });
      // 제목이 없던 항목 채우기
      for (const m of tabMedia(tabId).values()) {
        // 페이지 제목에서 온 이름이면 페이지 제목이 바뀔 때 같이 바꾼다 (SPA)
        if (msg.title && (!m.title || m.title === prev.title)) m.title = msg.title;
        if (!m.thumbnail && msg.thumbnail) m.thumbnail = msg.thumbnail;
      }
      changed(tabId);
      break;
    }
    case "page.eme": {
      const prev = state.meta.get(tabId) ?? {};
      state.meta.set(tabId, { ...prev, eme: true });
      changed(tabId);
      break;
    }
    case "page.sniff":
      analyzeManifest(tabId, msg.url, msg.kind, headersForUrl(msg.url), msg.pageUrl, "sniff");
      break;
    case "page.media": {
      const prev = state.meta.get(tabId) ?? {};
      state.meta.set(tabId, { ...prev, title: msg.title || prev.title, thumbnail: msg.thumbnail || prev.thumbnail, pageUrl: msg.pageUrl });
      for (const it of msg.items) {
        const u = safeUrl(it.url);
        if (!u || !/^https?:$/.test(u.protocol) || unsupportedHost(u.hostname)) continue;
        if (isHlsHint(u.href)) analyzeManifest(tabId, u.href, "hls", headersForUrl(u.href), msg.pageUrl, "dom");
        else if (isDashHint(u.href)) analyzeManifest(tabId, u.href, "dash", headersForUrl(u.href), msg.pageUrl, "dom");
        else {
          const ext = extFromUrl(u);
          // 확장자가 없는 주소는 <video>에서 왔으면 영상으로 본다
          const guessMime = ext && MEDIA_EXTS.has(ext) ? undefined : it.tag === "audio" ? "audio/mpeg" : "video/mp4";
          addProgressive(tabId, u.href, { mime: guessMime, headers: headersForUrl(u.href), source: "dom", pageUrl: msg.pageUrl, poster: it.poster });
        }
      }
      break;
    }
  }
}
