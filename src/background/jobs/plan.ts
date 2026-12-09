// 엔진에 넘길 받기 계획(JobPlan) 만들기: HLS/DASH 재생 목록을 읽어 트랙과 조각 목록으로 바꾼다.
// 상태를 바꾸지 않는다 (작업 상태는 실행기가 바꾼다).
import type { DetectedMedia, JobPlan, SegmentRef, TrackPlan, Variant } from "../../shared/types";
import { dashPlan, parseDash, parseHls } from "../../shared/manifest";
import { extFromUrl, safeUrl } from "../../shared/util";
import { fetchText } from "../detector";
import { JobInternal, state } from "../store";

/** 생방송은 재생 목록의 마지막 몇 조각부터 녹화를 시작한다 (너무 오래된 조각은 서버에서 이미 지웠을 수 있다) */
const LIVE_START_SEGMENTS = 3;

/** 계획 결과: 엔진으로 받을 트랙들, 또는 그대로 받으면 되는 파일 하나 */
export type TrackChoice = { tracks: TrackPlan[] } | { wholeFile: { url: string; ext: string } };

async function mediaPlaylist(url: string, m: DetectedMedia, role: TrackPlan["role"], priv?: boolean): Promise<TrackPlan> {
  const text = await fetchText(url, m.headers, m.url, !!priv);
  const r = parseHls(text, url, state.settings.preferredAudioLang);
  if (r.type !== "media") throw new Error("미디어 플레이리스트를 해석할 수 없습니다.");
  if (r.drm) throw new Error(r.drmReason ?? "DRM으로 보호된 영상입니다.");
  if (!r.segments.length) throw new Error("플레이리스트에 세그먼트가 없습니다.");
  const t: TrackPlan = { role, segments: r.segments };
  if (r.live) {
    t.livePlaylist = url;
    t.targetDuration = r.targetDuration;
    t.segments = r.segments.slice(-LIVE_START_SEGMENTS);
  }
  return t;
}

/** HLS/DASH 작업의 트랙 목록 */
export async function planTracks(j: JobInternal, m: DetectedMedia, v: Variant): Promise<TrackChoice> {
  const tracks: TrackPlan[] = [];
  if (m.kind === "hls") {
    if (j.audioOnly) {
      if (v.audio) tracks.push(await mediaPlaylist(v.audio, m, "audio", j.incognito));
      else if (v.video) tracks.push(await mediaPlaylist(v.video, m, "muxed", j.incognito));
    } else {
      if (v.video) tracks.push(await mediaPlaylist(v.video, m, v.audio ? "video" : "muxed", j.incognito));
      if (v.audio) tracks.push(await mediaPlaylist(v.audio, m, "audio", j.incognito));
    }
    return { tracks };
  }
  const info = parseDash(await fetchText(m.url, m.headers, m.url, !!j.incognito), m.url, state.settings.preferredAudioLang);
  if (info.drm) throw new Error(info.drmReason ?? "DRM으로 보호된 영상입니다.");
  const dash = dashPlan(info, v, j.audioOnly);
  // 영상+음성이 들어 있는 완성된 MP4 하나뿐이면 변환 없이 그대로 받는다
  const only = dash.length === 1 && dash[0].role === "muxed" && dash[0].segments.length === 1 ? dash[0].segments[0] : undefined;
  if (only?.wholeFile && !only.range) {
    const u = safeUrl(only.url);
    return { wholeFile: { url: only.url, ext: (u && extFromUrl(u)) || "mp4" } };
  }
  return { tracks: dash };
}

/** 계획이 받을 모든 주소 (헤더 규칙을 걸 호스트를 고르는 데 쓴다) */
export function allUrls(tracks: TrackPlan[]): string[] {
  const out: string[] = [];
  const add = (s: SegmentRef) => {
    out.push(s.url);
    if (s.key) out.push(s.key.uri);
    if (s.init) {
      out.push(s.init.url);
      if (s.init.key) out.push(s.init.key.uri);
    }
  };
  for (const t of tracks) {
    t.segments.forEach(add);
    if (t.livePlaylist) out.push(t.livePlaylist);
  }
  return out;
}

/** 단일 파일을 엔진으로 받는 계획 */
export function singleFilePlan(j: JobInternal, url: string, ext: string, fetchHeaders: JobPlan["fetchHeaders"]): JobPlan {
  return {
    jobId: j.jobId,
    kind: "http",
    tracks: [{ role: "muxed", segments: [{ url, seq: 0 }] }],
    ext,
    audioOnly: false,
    fetchHeaders,
    // 서버가 Range를 지원하면 이 수만큼 연결을 열어 나눠 받는다
    segmentConcurrency: state.settings.segmentConcurrency,
    live: false,
    incognito: j.incognito,
    // 시크릿이 아니면 이어받기용 이름(vkr-)으로 받아, 브라우저를 다시 켜도 받은 부분을 남긴다
    outName: j.incognito ? undefined : (j.resumeName ??= `vkr-${j.jobId}-out.${ext}`),
    resume: j.resuming ? j.checkpoint : undefined,
  };
}

/** 트랙 여러 개(HLS/DASH)를 받아 합치는 계획 */
export function tracksPlan(j: JobInternal, m: DetectedMedia, tracks: TrackPlan[], fetchHeaders: JobPlan["fetchHeaders"]): JobPlan {
  return {
    jobId: j.jobId,
    kind: m.kind,
    tracks,
    ext: j.audioOnly ? "m4a" : state.settings.container,
    audioOnly: j.audioOnly,
    fetchHeaders,
    segmentConcurrency: state.settings.segmentConcurrency,
    duration: m.duration,
    live: tracks.some((t) => !!t.livePlaylist),
    incognito: j.incognito,
  };
}
