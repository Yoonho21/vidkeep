// HLS(m3u8-parser)와 DASH(mpd-parser) 해석: 화질 목록, DRM 판정, 세그먼트 계획
import { Parser as M3u8Parser } from "m3u8-parser";
import { parse as parseMpd } from "mpd-parser";
import type { SegmentRef, TrackPlan, Variant } from "./types";
import { DEFAULT_VARIANT_LABEL } from "./types";
import { safeUrl } from "./util";
import { SNIFF_HEAD_CHARS } from "./limits";

export interface HlsMaster {
  type: "master";
  variants: Variant[];
  drm: boolean;
  drmReason?: string;
}
export interface HlsMedia {
  type: "media";
  segments: SegmentRef[];
  duration: number;
  live: boolean;
  targetDuration: number;
  drm: boolean;
  drmReason?: string;
  endList: boolean;
}

const HLS_DRM_METHOD = /#EXT-X-(?:SESSION-)?KEY:[^\r\n]*METHOD=(SAMPLE-AES(?:-CTR|-CENC)?|ISO-23001-7)/i;
const HLS_DRM_KEYFORMAT = /#EXT-X-(?:SESSION-)?KEY:[^\r\n]*KEYFORMAT="?(?!identity\b)([^",\r\n]+)/i;

export function hlsDrm(text: string): string | undefined {
  const m = text.match(HLS_DRM_METHOD);
  if (m) return `HLS 암호화 방식 ${m[1]} (DRM)`;
  const k = text.match(HLS_DRM_KEYFORMAT);
  if (k) return `HLS 키 형식 ${k[1]} (DRM)`;
  return undefined;
}

export function isHlsText(text: string): boolean {
  return text.trimStart().startsWith("#EXTM3U");
}
export function isMpdText(text: string): boolean {
  return /<MPD[\s>]/.test(text.slice(0, SNIFF_HEAD_CHARS));
}

function parseM3u8(text: string): any {
  const p = new M3u8Parser();
  p.push(text);
  p.end();
  return p.manifest;
}

function u32ArrayToNumbers(iv: any): number[] | undefined {
  if (!iv) return undefined;
  return Array.from(iv as ArrayLike<number>, (x) => x >>> 0);
}

function variantLabel(v: { width?: number; height?: number; bandwidth?: number; audioOnly?: boolean; audioLang?: string }): string {
  const parts: string[] = [];
  if (v.audioOnly) parts.push("음성만");
  // 세로 영상(1080x1920)은 짧은 변 기준으로 1080p라고 부른다
  const p = v.width && v.height ? Math.min(v.width, v.height) : v.height;
  if (p) parts.push(`${p}p`);
  if (v.bandwidth) parts.push(`${Math.round(v.bandwidth / 1000)} kbps`);
  if (v.audioLang) parts.push(v.audioLang);
  return parts.join(" · ") || DEFAULT_VARIANT_LABEL;
}

function pickAudio(group: Record<string, any> | undefined, preferLang: string): { uri?: string; lang?: string } {
  if (!group) return {};
  const entries = Object.values(group) as any[];
  const withUri = entries.filter((e) => e.uri);
  if (!withUri.length) return {};
  const lang = (e: any) => String(e.language || "").toLowerCase();
  const pref = preferLang.toLowerCase();
  const chosen =
    withUri.find((e) => lang(e) === pref || lang(e).startsWith(pref + "-")) ??
    withUri.find((e) => e.default) ??
    withUri[0];
  return { uri: chosen.uri, lang: chosen.language };
}

export function parseHls(text: string, baseUrl: string, preferLang = "ko"): HlsMaster | HlsMedia {
  const drmReason = hlsDrm(text);
  const m = parseM3u8(text);
  if (m.contentProtection && Object.keys(m.contentProtection).length) {
    return { type: "master", variants: [], drm: true, drmReason: drmReason ?? "HLS DRM(contentProtection)" };
  }
  if (Array.isArray(m.playlists) && m.playlists.length) {
    const variants: Variant[] = [];
    const seen = new Set<string>();
    for (const pl of m.playlists) {
      const vu = safeUrl(pl.uri, baseUrl);
      if (!vu) continue;
      const a = pl.attributes || {};
      const codecs: string = a.CODECS || "";
      const audio = pickAudio(a.AUDIO ? m.mediaGroups?.AUDIO?.[a.AUDIO] : undefined, preferLang);
      const audioUrl = audio.uri ? safeUrl(audio.uri, baseUrl)?.href : undefined;
      const audioOnly = !a.RESOLUTION && /^(mp4a|ac-3|ec-3|opus|mp3|flac)[^,]*$/i.test(codecs.trim());
      const v: Variant = {
        id: "",
        label: "",
        width: a.RESOLUTION?.width,
        height: a.RESOLUTION?.height,
        bandwidth: a.BANDWIDTH,
        codecs,
        video: vu.href,
        audio: audioUrl,
        audioLang: audio.lang,
        audioOnly,
      };
      v.label = variantLabel(v);
      v.id = `${v.label}|${v.video}|${v.audio ?? ""}`;
      if (seen.has(v.label)) continue;
      seen.add(v.label);
      variants.push(v);
    }
    // 별도 오디오 트랙만 받기
    const audioGroups = m.mediaGroups?.AUDIO ?? {};
    const audioSeen = new Set<string>();
    for (const group of Object.values(audioGroups) as any[]) {
      for (const e of Object.values(group) as any[]) {
        if (!e.uri) continue;
        const au = safeUrl(e.uri, baseUrl)?.href;
        if (!au || audioSeen.has(au)) continue;
        audioSeen.add(au);
        const v: Variant = { id: "", label: "", audio: au, audioLang: e.language, audioOnly: true };
        v.label = variantLabel(v);
        v.id = `audio|${au}`;
        variants.push(v);
      }
    }
    sortVariants(variants);
    return { type: "master", variants, drm: !!drmReason, drmReason };
  }
  return parseHlsMedia(m, baseUrl, drmReason);
}

function parseHlsMedia(m: any, baseUrl: string, drmReason?: string): HlsMedia {
  let seq: number = m.mediaSequence ?? 0;
  const segments: SegmentRef[] = [];
  let duration = 0;
  for (const s of m.segments ?? []) {
    const url = safeUrl(s.uri, baseUrl);
    if (!url) {
      seq++;
      continue;
    }
    const ref: SegmentRef = { url: url.href, seq, duration: s.duration };
    if (s.discontinuity) ref.disc = true;
    if (s.byterange) ref.range = { offset: Number(s.byterange.offset), length: Number(s.byterange.length) };
    if (s.key && /AES-128/i.test(s.key.method || "")) {
      const ku = safeUrl(s.key.uri, baseUrl);
      if (ku) ref.key = { uri: ku.href, iv: u32ArrayToNumbers(s.key.iv) };
    }
    if (s.map?.uri) {
      const mu = safeUrl(s.map.uri, baseUrl);
      if (mu) {
        ref.init = { url: mu.href };
        if (s.map.byterange) ref.init.range = { offset: Number(s.map.byterange.offset), length: Number(s.map.byterange.length) };
        if (s.map.key && /AES-128/i.test(s.map.key.method || "")) {
          const ku = safeUrl(s.map.key.uri, baseUrl);
          if (ku) ref.init.key = { uri: ku.href, iv: u32ArrayToNumbers(s.map.key.iv) };
        }
      }
    }
    if (typeof s.duration === "number") duration += s.duration;
    segments.push(ref);
    seq++;
  }
  // 자막 전용 플레이리스트는 영상이 아니다
  const subtitleOnly = segments.length > 0 && segments.every((s) => /\.(vtt|webvtt|srt|ttml)(\?|$)/i.test(s.url));
  return {
    type: "media",
    segments: subtitleOnly ? [] : segments,
    duration,
    live: !m.endList,
    endList: !!m.endList,
    targetDuration: m.targetDuration || 6,
    drm: !!drmReason,
    drmReason,
  };
}

export function parseHlsMediaText(text: string, baseUrl: string): HlsMedia {
  const r = parseHls(text, baseUrl);
  if (r.type === "media") return r;
  throw new Error("미디어 플레이리스트가 아니라 마스터 플레이리스트입니다.");
}

function sortVariants(v: Variant[]) {
  v.sort((a, b) => {
    if (!!a.audioOnly !== !!b.audioOnly) return a.audioOnly ? 1 : -1;
    return (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
  });
}

// ---------------- DASH ----------------
export interface DashInfo {
  variants: Variant[];
  duration?: number;
  live: boolean;
  drm: boolean;
  drmReason?: string;
  /** 표현(Representation) 식별자 → 세그먼트 목록 */
  tracks: Map<string, SegmentRef[]>;
}

function dashSegments(pl: any): SegmentRef[] {
  const segs: SegmentRef[] = [];
  const segList: any[] = pl.segments ?? [];
  if (!segList.length && pl.sidx?.resolvedUri) {
    // SegmentBase: 파일 하나에 init+sidx+조각이 모두 들어 있으므로 통째로 받는다
    segs.push({ url: pl.sidx.resolvedUri, seq: 0, wholeFile: true });
    return segs;
  }
  if (!segList.length && pl.resolvedUri) {
    // BaseURL만 있는 Representation: 조각 없는 완성된 파일 하나 (네이버 블로그·TV 등)
    segs.push({ url: pl.resolvedUri, seq: 0, wholeFile: true });
    return segs;
  }
  let seq = 0;
  for (const s of segList) {
    const ref: SegmentRef = { url: s.resolvedUri || s.uri, seq: s.number ?? seq, duration: s.duration };
    if (s.byterange) ref.range = { offset: Number(s.byterange.offset), length: Number(s.byterange.length) };
    if (s.map?.resolvedUri) {
      ref.init = { url: s.map.resolvedUri };
      if (s.map.byterange) ref.init.range = { offset: Number(s.map.byterange.offset), length: Number(s.map.byterange.length) };
    }
    segs.push(ref);
    seq++;
  }
  return segs;
}

export function parseDash(text: string, manifestUri: string, preferLang = "ko"): DashInfo {
  const drmReason = /<(?:\w+:)?ContentProtection\b/i.test(text) ? "DASH ContentProtection (DRM)" : undefined;
  const live = /<MPD[^>]*type\s*=\s*"dynamic"/i.test(text);
  const m: any = parseMpd(text, { manifestUri });
  const tracks = new Map<string, SegmentRef[]>();
  const variants: Variant[] = [];

  const audioPls: { id: string; lang?: string; bandwidth?: number; isDefault?: boolean }[] = [];
  let ai = 0;
  for (const [, group] of Object.entries<any>(m.mediaGroups?.AUDIO ?? {})) {
    for (const [label, entry] of Object.entries<any>(group)) {
      for (const pl of entry.playlists ?? []) {
        const id = `a${ai++}`;
        tracks.set(id, dashSegments(pl));
        audioPls.push({ id, lang: entry.language || label, bandwidth: pl.attributes?.BANDWIDTH, isDefault: entry.default });
      }
    }
  }
  const pref = preferLang.toLowerCase();
  const byLang = (a: (typeof audioPls)[number]) => String(a.lang || "").toLowerCase();
  const langPick = audioPls.filter((a) => byLang(a) === pref || byLang(a).startsWith(pref + "-"));
  const pool = langPick.length ? langPick : audioPls.filter((a) => a.isDefault).length ? audioPls.filter((a) => a.isDefault) : audioPls;
  const bestAudio = pool.reduce<(typeof audioPls)[number] | undefined>((b, a) => (!b || (a.bandwidth ?? 0) > (b.bandwidth ?? 0) ? a : b), undefined);

  let vi = 0;
  for (const pl of m.playlists ?? []) {
    const id = `v${vi++}`;
    tracks.set(id, dashSegments(pl));
    const a = pl.attributes ?? {};
    const codecs: string = a.CODECS || "";
    const audioOnly = !a.RESOLUTION && /^(mp4a|opus|vorbis|ac-3|ec-3|flac)/i.test(codecs);
    const v: Variant = {
      id: "",
      label: "",
      width: a.RESOLUTION?.width,
      height: a.RESOLUTION?.height,
      bandwidth: a.BANDWIDTH,
      codecs,
      video: audioOnly ? undefined : id,
      audio: audioOnly ? id : bestAudio?.id,
      audioLang: audioOnly ? undefined : bestAudio?.lang,
      audioOnly,
    };
    v.label = variantLabel(v);
    v.id = `${v.label}|${id}`;
    variants.push(v);
  }
  for (const a of audioPls) {
    const v: Variant = { id: `audio|${a.id}`, label: "", audio: a.id, audioLang: a.lang, bandwidth: a.bandwidth, audioOnly: true };
    v.label = variantLabel(v);
    variants.push(v);
  }
  // 같은 라벨 중복 제거
  const seen = new Set<string>();
  const uniq = variants.filter((v) => (seen.has(v.label) ? false : (seen.add(v.label), true)));
  sortVariants(uniq);
  return { variants: uniq, duration: m.duration, live, drm: !!drmReason, drmReason, tracks };
}

export function dashPlan(info: DashInfo, v: Variant, audioOnly: boolean): TrackPlan[] {
  const out: TrackPlan[] = [];
  if (v.video && !audioOnly) out.push({ role: v.audio ? "video" : "muxed", segments: info.tracks.get(v.video) ?? [] });
  if (v.audio) out.push({ role: "audio", segments: info.tracks.get(v.audio) ?? [] });
  return out.filter((t) => t.segments.length);
}
