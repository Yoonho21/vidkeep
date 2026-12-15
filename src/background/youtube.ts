// yt-dlp로 받는 영상 감지 (개인용 빌드). 페이지 주소가 지원 사이트(companion/sites.mjs)의 영상 페이지면
// 목록에 올리고, 화질 목록은 컴패니언(yt-dlp)에 묻는다.
//  - 유튜브: yt-dlp로만 받는다
//  - 그 밖의 사이트: 브라우저가 찾은 영상과 함께 "yt-dlp로 받기" 항목을 하나 더 보여 준다.
//    로그인 없이 받히는 사이트는 추천(맨 위)으로 두고, 정보를 못 가져오면 추천을 풀어 브라우저 방식을 쓰게 한다
//  - 목록에 없는 사이트: 브라우저가 영상을 찾은 페이지면 컴패니언에 "yt-dlp가 받을 수 있는지" 물어보고(probe),
//    그 사이트 전용 처리기가 있으면 추천 항목으로 올린다 (autoProbe). 못 받으면 아무것도 보이지 않는다
//  - 생방송: yt-dlp가 브라우저와 따로 녹화한다 (브라우저를 닫아도 계속 녹화, companion/recorder.mjs)
import type { DetectedMedia, Variant } from "../shared/types";
// @ts-ignore 컴패니언과 같은 목록을 쓴다 (JS 모듈)
import { ytdlpPage } from "../../companion/sites.mjs";
import { COMPANION_MISSING, companionCall } from "./companion";
import { changed, isPrivateTab, state, tabMedia } from "./store";
import { hashString } from "../shared/util";

interface Page {
  site: { key: string; name: string; prefer: boolean };
  id: string;
  url: string;
}
const pageOf = (raw?: string): Page | undefined => (raw ? ytdlpPage(raw) : undefined);
/** sites.mjs가 유튜브 페이지 id 앞에 붙이는 말 ("youtube-<영상 번호>") */
const YOUTUBE_ID_PREFIX = "youtube-";
const youtubeIdOf = (pageId: string) => pageId.slice(YOUTUBE_ID_PREFIX.length);
/** yt-dlp에 화질 목록을 묻는 요청의 제한 시간 */
const INFO_TIMEOUT_MS = 90_000;
/** 실패 안내에 넣는 yt-dlp 오류 문구의 최대 길이 */
const ERROR_SNIPPET_MAX = 160;
/** 자동 확인 결과를 기억하는 페이지 수 (넘으면 오래된 것부터 지운다) */
const PROBE_CACHE_MAX = 300;

/** 유튜브 영상 ID (다른 곳에서 쓰는 용도) */
export function ytVideoId(raw?: string): string | undefined {
  const p = pageOf(raw);
  return p?.site.key === "youtube" ? youtubeIdOf(p.id) : undefined;
}

interface YtInfo {
  id: string;
  title?: string;
  duration?: number;
  thumbnail?: string;
  live?: boolean;
  drm?: boolean;
  heights: number[];
  audioKbps?: number;
}

const inflight = new Map<string, Promise<void>>();
const mediaId = (p: Page) => (p.site.key === "youtube" ? `yt-${youtubeIdOf(p.id)}` : `ytd-${p.id}`);
/** 영상이 없는 글(사진만 있는 게시물 등): 항목을 조용히 지운다 */
const NO_VIDEO = /no video|unsupported url|no media|there'?s no video|not a video|does not contain|no formats/i;

/** 탭 주소가 yt-dlp 지원 사이트의 영상 페이지면 목록에 올린다 */
export function detectYouTube(tabId: number, pageUrl?: string, tabTitle?: string) {
  const page = pageOf(pageUrl);
  const map = tabMedia(tabId);
  const id = page ? mediaId(page) : "";
  // 같은 탭에서 다른 영상으로 넘어가면(유튜브·X 등은 페이지를 새로 읽지 않음) 이전 항목을 지운다
  // (자동 확인한 항목은 그 페이지에 있는 동안 남긴다)
  for (const [mid, m] of map) if (m.kind === "youtube" && mid !== id && !(m.ytdlpAuto && m.pageUrl === pageUrl)) map.delete(mid);
  if (!page) {
    changed(tabId);
    return;
  }
  const isYt = page.site.key === "youtube";
  const prev = map.get(id);
  const key = `${tabId}|${id}`;
  if (prev && (prev.variants.length || inflight.has(key))) return;
  const vid = isYt ? youtubeIdOf(page.id) : "";
  const base: DetectedMedia = {
    id,
    tabId,
    kind: "youtube",
    url: page.url,
    pageUrl,
    title: prev?.title ?? (isYt ? tabTitle?.replace(/\s*-\s*YouTube\s*$/i, "") : tabTitle),
    thumbnail: isYt ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : undefined,
    drm: false,
    variants: [],
    headers: [],
    detectedAt: Date.now(),
    source: "dom",
    site: page.site.name,
    preferred: !isYt && page.site.prefer,
    blockedReason: "화질 목록을 확인하는 중…",
  };
  map.set(id, base);
  changed(tabId);

  const p = companionCall<YtInfo>("info", { url: page.url }, INFO_TIMEOUT_MS)
    .then((info) => {
      const cur = tabMedia(tabId).get(id);
      if (!cur) return;
      applyInfo(cur, info, page.site.name);
    })
    .catch((e) => {
      const cur = tabMedia(tabId).get(id);
      if (!cur) return;
      const msg = String(e?.message ?? e);
      // 유튜브가 아닌 곳은 브라우저 방식이 있으니, 영상이 없는 글이면 지우고 그 밖의 실패는 추천을 푼다
      // 컴패니언이 없거나 예전 버전(유튜브만 받음)이어도 지운다: 브라우저 방식만 보이면 된다
      if (!isYt && (NO_VIDEO.test(msg) || msg === COMPANION_MISSING || /유튜브 주소가 아닙니다|영상 주소가 아닙니다/.test(msg))) {
        tabMedia(tabId).delete(id);
        return;
      }
      cur.preferred = false;
      cur.blockedReason = isYt ? msg : `yt-dlp로 정보를 가져오지 못했습니다. 아래 브라우저가 찾은 영상으로 받으세요. (${msg.slice(0, ERROR_SNIPPET_MAX)})`;
    })
    .finally(() => {
      inflight.delete(key);
      changed(tabId);
    });
  inflight.set(key, p);
}

/** yt-dlp 정보로 항목을 채운다 (화질 목록, 생방송, DRM) */
function applyInfo(cur: DetectedMedia, info: YtInfo, siteName: string) {
  const variants: Variant[] = info.heights.map((h) => ({ id: `h${h}`, label: `${h}p`, height: h, video: String(h) }));
  // 화질 정보가 없는 사이트: 가장 좋은 것 하나
  if (!variants.length) variants.push({ id: "best", label: "최고 화질", video: "best" });
  variants.push({ id: "audio", label: info.audioKbps ? `음성만 · ${info.audioKbps} kbps` : "음성만", audio: "best", audioOnly: true });
  cur.title = info.title || cur.title;
  cur.duration = info.live ? -1 : info.duration;
  // 생방송은 yt-dlp가 브라우저와 따로 녹화한다: 브라우저를 닫아도 녹화가 이어지므로 추천으로 둔다
  cur.live = info.live;
  if (info.thumbnail) cur.thumbnail = info.thumbnail;
  cur.variants = variants;
  cur.blockedReason = undefined;
  if (info.drm) {
    cur.drm = true;
    cur.drmReason = `DRM으로 보호된 ${siteName} 영상입니다.`;
    cur.preferred = false;
  }
}

// ---------- 목록 밖 사이트 자동 확인 ----------
interface Probe extends YtInfo {
  supported: boolean;
  extractor?: string;
  error?: string;
}
/** 페이지 주소(# 앞) → 확인 결과. 같은 페이지는 다시 묻지 않는다 (브라우저를 켜 둔 동안) */
const probes = new Map<string, Promise<Probe | undefined>>();
/** 사이트별로 연달아 "받을 수 없음"이 나온 횟수. 3번이면 그 사이트는 이번 실행 동안 더 묻지 않는다 (페이지마다 yt-dlp를 띄우지 않게) */
const siteMisses = new Map<string, number>();
const SITE_MISS_LIMIT = 3;
/** yt-dlp가 이 페이지를 받을 수 있는지 묻는 요청의 제한 시간 */
const PROBE_TIMEOUT_MS = 60_000;
const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return "";
  }
};
const pageKey = (u: string) => u.split("#")[0];
/** 사이트 이름: yt-dlp 처리기 이름 대신 주소의 사이트 이름 (예: chzzk.naver.com) */
const hostLabel = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^(www|m)\./, "");
  } catch {
    return "yt-dlp";
  }
};

/**
 * 브라우저가 영상을 찾은 페이지가 목록 밖 사이트면 yt-dlp로 받을 수 있는지 확인해 추천 항목을 올린다.
 * 시크릿 창·DRM 영상만 있는 페이지·이미 yt-dlp 항목이 있는 페이지는 묻지 않는다.
 */
export function autoProbe(tabId: number) {
  if (!state.settings.autoYtdlp || isPrivateTab(tabId)) return;
  const pageUrl = state.meta.get(tabId)?.pageUrl;
  if (!pageUrl || !/^https?:/i.test(pageUrl) || pageOf(pageUrl)) return;
  const map = tabMedia(tabId);
  const items = [...map.values()];
  if (!items.some((m) => m.kind !== "youtube" && !m.drm)) return;
  const key = pageKey(pageUrl);
  const id = `ytd-auto-${hashString(key)}`;
  if (map.has(id)) return;
  const site = hostOf(key);
  let p = probes.get(key);
  if (!p) {
    if ((siteMisses.get(site) ?? 0) >= SITE_MISS_LIMIT) return;
    p = companionCall<Probe>("probe", { url: key }, PROBE_TIMEOUT_MS).then(
      (r) => {
        // 받을 수 있는 페이지가 하나라도 있으면 그 사이트는 계속 묻는다
        if (r?.supported) siteMisses.delete(site);
        else if (r && !r.error) siteMisses.set(site, (siteMisses.get(site) ?? 0) + 1);
        return r;
      },
      () => undefined, // 컴패니언이 없거나 예전 버전
    );
    probes.set(key, p);
    // 기억하는 페이지 수를 제한한다 (오래된 것부터 지움)
    if (probes.size > PROBE_CACHE_MAX) probes.delete(probes.keys().next().value!);
  }
  p.then((r) => {
    if (!r?.supported || r.error) return; // 받을 수 없는 사이트, 로그인이 필요한 영상 등: 브라우저 방식만
    const cur = tabMedia(tabId);
    if (cur.has(id) || pageKey(state.meta.get(tabId)?.pageUrl ?? "") !== key) return;
    const site = hostLabel(key);
    const m: DetectedMedia = {
      id,
      tabId,
      kind: "youtube",
      url: key,
      pageUrl,
      title: state.meta.get(tabId)?.title,
      thumbnail: state.meta.get(tabId)?.thumbnail,
      drm: false,
      variants: [],
      headers: [],
      detectedAt: Date.now(),
      source: "dom",
      site,
      preferred: true,
      ytdlpAuto: true,
    };
    applyInfo(m, r, site);
    cur.set(id, m);
    changed(tabId);
  });
}

/** 이미 열려 있는 지원 사이트 탭 (확장 설치·재시작 직후) */
export async function scanOpenYouTubeTabs(api: any) {
  try {
    for (const t of await api.tabs.query({})) if (t.id != null && pageOf(t.url)) detectYouTube(t.id, t.url, t.title);
  } catch {
    /* 탭 목록을 못 읽으면 다음 탭 이동 때 감지된다 */
  }
}
