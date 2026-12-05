// 유튜브 감지 (개인용 빌드). 페이지 주소에서 영상 ID를 찾고, 화질 목록은 컴패니언(yt-dlp)에 묻는다.
import type { DetectedMedia, Variant } from "../shared/types";
import { companionCall } from "./companion";
import { changed, state, tabMedia } from "./store";

export function ytVideoId(raw?: string): string | undefined {
  if (!raw) return;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return;
  }
  const host = u.hostname.toLowerCase();
  const ok = (id?: string | null) => (id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : undefined);
  if (host === "youtu.be") return ok(u.pathname.slice(1, 12));
  if (!/(^|\.)youtube\.com$/.test(host)) return;
  if (u.pathname === "/watch") return ok(u.searchParams.get("v"));
  const m = u.pathname.match(/^\/(shorts|live|embed)\/([A-Za-z0-9_-]{11})/);
  return ok(m?.[2]);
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

/** 탭 주소가 유튜브 영상이면 목록에 올린다 */
export function detectYouTube(tabId: number, pageUrl?: string, tabTitle?: string) {
  const vid = ytVideoId(pageUrl);
  const map = tabMedia(tabId);
  // 같은 탭에서 다른 영상으로 넘어가면(유튜브는 페이지를 새로 읽지 않음) 이전 항목을 지운다
  for (const [id, m] of map) if (m.kind === "youtube" && id !== `yt-${vid}`) map.delete(id);
  if (!vid) {
    changed(tabId);
    return;
  }
  const id = `yt-${vid}`;
  const prev = map.get(id);
  if (prev && (prev.variants.length || inflight.has(`${tabId}|${vid}`))) return;
  const watchUrl = `https://www.youtube.com/watch?v=${vid}`;
  const base: DetectedMedia = {
    id,
    tabId,
    kind: "youtube",
    url: watchUrl,
    pageUrl,
    title: prev?.title ?? tabTitle?.replace(/\s*-\s*YouTube\s*$/i, ""),
    thumbnail: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
    drm: false,
    variants: [],
    headers: [],
    detectedAt: Date.now(),
    source: "dom",
    blockedReason: "화질 목록을 확인하는 중…",
  };
  map.set(id, base);
  changed(tabId);

  const key = `${tabId}|${vid}`;
  const p = companionCall<YtInfo>("info", { url: watchUrl }, 90_000)
    .then((info) => {
      const cur = tabMedia(tabId).get(id);
      if (!cur) return;
      const variants: Variant[] = info.heights.map((h) => ({ id: `h${h}`, label: `${h}p`, height: h, video: String(h) }));
      variants.push({ id: "audio", label: info.audioKbps ? `음성만 · ${info.audioKbps} kbps` : "음성만", audio: "best", audioOnly: true });
      cur.title = info.title || cur.title;
      cur.duration = info.live ? -1 : info.duration;
      cur.live = info.live;
      if (info.thumbnail) cur.thumbnail = info.thumbnail;
      cur.variants = variants;
      cur.blockedReason = info.live ? "유튜브 생방송 녹화는 아직 지원하지 않습니다. 방송이 끝난 뒤 다시 시도하세요." : undefined;
      if (info.drm) {
        cur.drm = true;
        cur.drmReason = "DRM으로 보호된 유튜브 영상(유료 영화 등)입니다.";
      }
    })
    .catch((e) => {
      const cur = tabMedia(tabId).get(id);
      if (cur) cur.blockedReason = String(e?.message ?? e);
    })
    .finally(() => {
      inflight.delete(key);
      changed(tabId);
    });
  inflight.set(key, p);
}

/** 이미 열려 있는 유튜브 탭 (확장 설치·재시작 직후) */
export async function scanOpenYouTubeTabs(api: any) {
  try {
    for (const t of await api.tabs.query({})) if (t.id != null && ytVideoId(t.url)) detectYouTube(t.id, t.url, t.title);
  } catch {}
  void state;
}
