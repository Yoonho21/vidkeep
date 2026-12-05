import type { HeaderList } from "./types";

/** Firefox는 Promise 기반 browser.*, Chrome MV3는 chrome.*(Promise 지원) */
export const api: typeof chrome = (globalThis as any).browser ?? (globalThis as any).chrome;
export const IS_FIREFOX = __BROWSER__ === "firefox";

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

export function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
