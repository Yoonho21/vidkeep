// 공용 도구: 브라우저 API 묶음(api), 크기·시간 표시, 파일 이름, 주소·헤더 처리
import type { HeaderList } from "./types";

/** Firefox는 Promise 기반 browser.*, Chrome MV3는 chrome.*(Promise 지원) */
export const api: typeof chrome = (globalThis as any).browser ?? (globalThis as any).chrome;

export function hashString(s: string): string {
  // cyrb53
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function safeUrl(u: string | undefined, base?: string): URL | undefined {
  if (!u) return undefined;
  try {
    return new URL(u, base);
  } catch {
    return undefined;
  }
}

/** fetch()로 직접 설정할 수 없어서 요청 규칙으로 다시 붙여야 하는 헤더 */
const REPLAY_VIA_RULE = /^(referer|origin|cookie)$/i;
/** 다시 보내면 안 되는 헤더 (브라우저가 관리하거나 요청마다 달라야 함) */
const DROP =
  /^(range|host|connection|keep-alive|content-length|accept-encoding|accept-charset|user-agent|te|trailer|transfer-encoding|upgrade|via|expect|dnt|proxy-.*|sec-.*|if-.*|access-control-request-.*|priority|cache-control|pragma|purpose)$/i;

export function splitHeaders(all: HeaderList): { rule: HeaderList; fetch: HeaderList } {
  const rule: HeaderList = [], fetchH: HeaderList = [];
  for (const [k, v] of all) {
    if (!v) continue;
    if (REPLAY_VIA_RULE.test(k)) rule.push([k, v]);
    else if (!DROP.test(k)) fetchH.push([k, v]);
  }
  return { rule, fetch: fetchH };
}

const WIN_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
export function sanitizeFilename(name: string, max = 120): string {
  let s = name
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");
  if (!s || WIN_RESERVED.test(s)) s = "video";
  if (s.length > max) s = s.slice(0, max).trim();
  return s;
}

export function joinPath(subfolder: string, file: string): string {
  const parts = subfolder
    .split(/[\\/]+/)
    .map((p) => sanitizeFilename(p, 60))
    .filter((p) => p && p !== "video");
  return [...parts, file].join("/");
}

const MIME_EXT: [RegExp, string][] = [
  [/mp4|m4v|quicktime|mov/i, "mp4"],
  [/webm/i, "webm"],
  [/matroska|mkv/i, "mkv"],
  [/x-flv|flv/i, "flv"],
  [/mp2t/i, "ts"],
  [/mpeg$|mpeg3|mp3/i, "mp3"],
  [/m4a|aac|mp4a/i, "m4a"],
  [/ogg|vorbis|opus/i, "ogg"],
  [/wav/i, "wav"],
  [/flac/i, "flac"],
  [/3gpp/i, "3gp"],
  [/avi|msvideo/i, "avi"],
];
/** 음성 파일 확장자 (영상인지 음성인지 MIME으로 알 수 없을 때) */
export const AUDIO_EXTS = new Set(["mp3", "m4a", "ogg", "oga", "opus", "wav", "flac", "aac"]);
export const MEDIA_EXTS = new Set(["mp4", "m4v", "webm", "mkv", "mov", "flv", "m4a", "mp3", "ogg", "oga", "ogv", "opus", "wav", "flac", "3gp", "avi", "aac", "ts", "mts", "m2ts"]);
const SEGMENT_EXTS = /\.(ts|m4s|m2ts|cmfv|cmfa|aac)$/i;

export function extFromMime(mime?: string): string | undefined {
  if (!mime) return undefined;
  const m = mime.split(";")[0].trim().toLowerCase();
  if (!/^(video|audio)\//.test(m) && !/octet-stream|mp2t|matroska/.test(m)) return undefined;
  for (const [re, ext] of MIME_EXT) if (re.test(m)) return ext;
  return undefined;
}
export function extFromUrl(u: URL): string | undefined {
  const m = u.pathname.match(/\.([a-z0-9]{2,5})$/i);
  return m ? m[1].toLowerCase() : undefined;
}
export function isSegmentUrl(u: URL): boolean {
  return SEGMENT_EXTS.test(u.pathname);
}
export function isHlsHint(url: string, mime?: string): boolean {
  return /mpegurl/i.test(mime || "") || /\.m3u8(\?|$)/i.test(url);
}
export function isDashHint(url: string, mime?: string): boolean {
  return /dash\+xml/i.test(mime || "") || /\.mpd(\?|$)/i.test(url);
}

/**
 * 저지연 HLS(LL-HLS) 플레이어가 목록 파일을 다시 받을 때 붙이는 갱신용 값(_HLS_msn, _HLS_part 등)을 뗀다.
 * 같은 방송인데 몇 초마다 주소가 달라져 새 영상으로 잡히는 것을 막는다 (치지직 생방송 등).
 */
export function stripHlsDirectives(url: string): string {
  if (!/[?&]_HLS_/i.test(url)) return url;
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (/^_HLS_/i.test(k)) u.searchParams.delete(k);
    return u.href.replace(/\?$/, "");
  } catch {
    return url;
  }
}

// 같은 영상인지 비교할 때 빼는 값: 생방송 갱신용 값과, 다시 받을 때마다 바뀌는 인증 토큰·만료 시각
const VOLATILE_PARAM = /^(_hls_.+|hdnts|hdntl|token|tkn|auth|expires?|exp|st|sig|signature|hmac|policy|key-pair-id|x-amz-.+|acl|nonce)$/i;
/**
 * 목록 파일(m3u8/mpd)이 같은 영상인지 비교하는 열쇠. 주소에서 바뀌는 토큰(쿼리의 hdnts 등, 경로 안의 "hdntl=..." 조각)을 뺀다.
 * 치지직 생방송처럼 같은 방송의 목록 파일 주소가 토큰만 바뀌어 여러 번 잡히는 것을 하나로 합친다.
 */
export function manifestKey(url: string): string {
  try {
    const u = new URL(stripHlsDirectives(url));
    const path = u.pathname
      .split("/")
      .filter((seg) => !seg.includes("="))
      .join("/")
      // 네이버 생방송(치지직): 같은 방송을 저지연용(_playlist)과 일반용(_hls_playlist) 목록 파일로 함께 준다
      .replace(/_hls_(playlist|chunklist)\.m3u8$/i, "_$1.m3u8");
    const q = [...u.searchParams].filter(([k]) => !VOLATILE_PARAM.test(k)).sort(([a], [b]) => a.localeCompare(b));
    return `${u.origin}${path}${q.length ? "?" + new URLSearchParams(q).toString() : ""}`;
  } catch {
    return url;
  }
}

/** YouTube 등 약관상 지원하지 않는 호스트 */
export function unsupportedHost(host: string): string | undefined {
  if (/(^|\.)(youtube\.com|youtu\.be|googlevideo\.com|youtube-nocookie\.com|ytimg\.com)$/i.test(host))
    return "YouTube는 서비스 약관상 지원하지 않습니다.";
  return undefined;
}

export function formatBytes(n?: number): string {
  if (n == null || !isFinite(n)) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}
export function formatDuration(s?: number): string {
  if (s == null) return "";
  if (s < 0) return "라이브";
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const p = (x: number) => String(x).padStart(2, "0");
  return h ? `${h}:${p(m)}:${p(sec)}` : `${m}:${p(sec)}`;
}

/** 진행률이 이보다 낮으면 전체 크기·남은 시간을 어림하지 않는다 (처음에는 값이 크게 흔들린다) */
const ESTIMATE_MIN_PERCENT = 0.5;

/** 받는 중인 작업의 전체 크기 어림 (진행률로 계산, 생방송·진행률 모름이면 없음) */
export function estimatedTotalBytes(j: { percent?: number; bytes?: number; live?: boolean }): number | undefined {
  const pct = j.percent;
  if (!pct || pct <= ESTIMATE_MIN_PERCENT || j.live || !j.bytes) return undefined;
  return j.bytes / (pct / 100);
}

/** 받는 중인 작업의 남은 시간(초) 어림. 계산할 수 없으면 없음 */
export function etaSeconds(j: { state: string; percent?: number; bytes?: number; speed?: number; live?: boolean }): number | undefined {
  if (j.state !== "downloading" || !j.speed || (j.percent ?? 0) >= 100) return undefined;
  const total = estimatedTotalBytes(j);
  return total == null ? undefined : (total - j.bytes!) / j.speed;
}

export function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 알림에 쓰는 아이콘 (확장 안 경로) */
export const NOTIFY_ICON = "icons/128.png";

/** 표본 주파수를 kHz 숫자 글자로: 48000 → "48", 44100 → "44.1" */
export function formatKhz(sampleRate: number): string {
  return (sampleRate / 1000).toFixed(sampleRate % 1000 ? 1 : 0);
}
