// 단위 시험: 브라우저 없이 빠르게 도는 시험 (HLS/DASH 해석, 파일 이름, 헤더 나누기, 같은 사이트 판정, 유튜브 주소, 형식 목록)
//   node test/unit.mjs
// TypeScript 원본을 esbuild로 메모리에서 묶어 임시 파일로 불러온다.
import * as esbuild from "esbuild";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createNativeReader, DEFAULT_SUBFOLDER as COMPANION_DEFAULT_SUBFOLDER, MEDIA_EXTS as COMPANION_MEDIA_EXTS, SETTING_LIMITS as COMPANION_SETTING_LIMITS } from "../companion/lib.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let fails = 0;
let count = 0;
const check = (ok, name, detail = "") => {
  count++;
  if (!ok) fails++;
  if (!ok || process.argv.includes("-v")) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `\n      ${detail}` : ""}`);
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// 확장 코드가 불러올 때 찾는 브라우저 API 흉내 (headers.ts가 시작할 때 주소를 읽는다)
globalThis.chrome = { runtime: { getURL: (p = "") => `chrome-extension://test/${p}`, id: "test" } };

const entry = `
export * from "./src/shared/manifest";
export * from "./src/shared/util";
export { siteOf } from "./src/background/headers";
export { ytVideoId } from "./src/background/youtube";
export { bestAtOrBelow, choicesOf, resolveChoice } from "./src/shared/choices";
export * from "./src/shared/wav";
export { blockedReasonFor } from "./src/background/site-rules";
export { createSaveScheduler } from "./src/background/save-scheduler";
export { DEFAULT_SETTINGS, SETTING_LIMITS } from "./src/shared/types";
export { backoffMs, isPermanentHttpError } from "./src/engine/limits";
export { toHistoryJob, toPublicJob } from "./src/background/store";
`;
const out = await esbuild.build({
  stdin: { contents: entry, resolveDir: root, loader: "ts" },
  bundle: true,
  format: "esm",
  platform: "browser",
  write: false,
  logLevel: "error",
  define: { __BROWSER__: '"chrome"', __VERSION__: '"test"', __PERSONAL__: "true" },
});
const tmp = path.join(os.tmpdir(), `vk-unit-${process.pid}.mjs`);
fs.writeFileSync(tmp, out.outputFiles[0].text);
let m;
try {
  m = await import(pathToFileURL(tmp).href);
} finally {
  fs.rmSync(tmp, { force: true });
}

// ---------- HLS ----------
const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",DEFAULT=YES,URI="audio_en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="ko",NAME="한국어",URI="audio_ko.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=650000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1700000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"
high/index.m3u8
`;
const h = m.parseHls(master, "https://cdn.example.com/v/master.m3u8", "ko");
check(h.type === "master" && !h.drm, "HLS 마스터: 종류와 DRM 없음");
const video = h.variants.filter((v) => !v.audioOnly);
check(eq(video.map((v) => v.height), [720, 360]), "HLS 마스터: 화질을 높은 것부터", JSON.stringify(video.map((v) => v.label)));
check(video[0].video === "https://cdn.example.com/v/high/index.m3u8", "HLS 마스터: 상대 주소를 절대 주소로");
check(video[0].audio === "https://cdn.example.com/v/audio_ko.m3u8" && video[0].audioLang === "ko", "HLS 마스터: 선호 언어(ko) 음성 트랙 선택");
check(h.variants.filter((v) => v.audioOnly).length === 2, "HLS 마스터: 음성만 받기 항목 2개 (언어별)");
check(eq(m.parseHls(master, "https://cdn.example.com/v/master.m3u8", "fr").variants[0].audioLang, "en"), "HLS 마스터: 선호 언어가 없으면 DEFAULT 트랙");

const vertical = m.parseHls(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1080x1920\nv.m3u8\n`, "https://a.b/m.m3u8");
check(vertical.variants[0].label.startsWith("1080p"), "HLS: 세로 영상은 짧은 변 기준 1080p", vertical.variants[0].label);

const media = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000001
#EXTINF:6.0,
seg10.ts
#EXT-X-DISCONTINUITY
#EXTINF:4.5,
seg11.ts
#EXT-X-ENDLIST
`;
const md = m.parseHls(media, "https://cdn.example.com/v/high/index.m3u8");
check(md.type === "media" && md.segments.length === 2 && !md.live, "HLS 미디어: 조각 2개, VOD");
check(md.duration === 10.5, "HLS 미디어: 길이 합", String(md.duration));
check(md.segments[0].seq === 10 && md.segments[1].seq === 11, "HLS 미디어: 순번이 MEDIA-SEQUENCE부터");
check(md.segments[0].key?.uri === "https://cdn.example.com/v/high/key.bin" && md.segments[0].key.iv?.[3] === 1, "HLS 미디어: AES-128 키 주소와 IV");
check(md.segments[1].disc === true && !md.segments[0].disc, "HLS 미디어: 불연속 구간 표시");
const live = m.parseHls("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\na.ts\n", "https://a.b/l.m3u8");
check(live.live === true && live.targetDuration === 4, "HLS 미디어: ENDLIST 없으면 라이브");
const subs = m.parseHls("#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nsub1.vtt\n#EXT-X-ENDLIST\n", "https://a.b/s.m3u8");
check(subs.segments.length === 0, "HLS 미디어: 자막 전용 플레이리스트는 영상이 아님");
check(!!m.hlsDrm('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"'), "HLS DRM: SAMPLE-AES");
check(!!m.hlsDrm('#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="com.apple.streamingkeydelivery",URI="x"'), "HLS DRM: FairPlay 키 형식");
check(!m.hlsDrm('#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="identity",URI="k"'), "HLS DRM 아님: AES-128 identity");
check(m.isHlsText("\n  #EXTM3U\n") && !m.isHlsText("<html>"), "HLS 본문 판별");
check(throws(() => m.parseHlsMediaText(master, "https://a.b/m.m3u8")), "parseHlsMediaText: 마스터를 주면 오류");

// ---------- DASH ----------
const mpd = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" segmentAlignment="true">
      <SegmentTemplate initialization="v_$RepresentationID$_init.mp4" media="v_$RepresentationID$_$Number$.m4s" startNumber="1" duration="4" timescale="1"/>
      <Representation id="720" bandwidth="2800000" width="1280" height="720" codecs="avc1.4d401f"/>
      <Representation id="360" bandwidth="650000" width="640" height="360" codecs="avc1.4d401e"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="ko">
      <SegmentTemplate initialization="a_init.mp4" media="a_$Number$.m4s" startNumber="1" duration="4" timescale="1"/>
      <Representation id="aud" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;
check(m.isMpdText(mpd), "DASH 본문 판별");
const d = m.parseDash(mpd, "https://cdn.example.com/d/manifest.mpd", "ko");
const dv = d.variants.filter((v) => !v.audioOnly);
check(!d.drm && !d.live && d.duration === 12, "DASH: VOD 12초, DRM 없음", JSON.stringify({ drm: d.drm, live: d.live, duration: d.duration }));
check(eq(dv.map((v) => v.height), [720, 360]), "DASH: 화질 2개를 높은 것부터");
const plan = m.dashPlan(d, dv[0], false);
check(plan.length === 2 && plan[0].role === "video" && plan[1].role === "audio", "DASH 계획: 영상+음성 트랙");
check(plan[0].segments.length === 3 && plan[0].segments[0].init?.url === "https://cdn.example.com/d/v_720_init.mp4", "DASH 계획: 조각 3개와 초기화 조각 주소", plan[0].segments[0].url);
const ao = m.dashPlan(d, d.variants.find((v) => v.audioOnly), true);
check(ao.length === 1 && ao[0].role === "audio", "DASH 계획: 음성만");
check(m.parseDash(mpd.replace("<Period>", '<Period><ContentProtection schemeIdUri="urn:uuid:edef8ba9"/>'), "https://a.b/x.mpd").drm, "DASH: ContentProtection이면 DRM");

// ---------- 공용 함수 ----------
check(m.sanitizeFilename('a/b:c*?"<>|.') === "a_b_c______", "파일 이름: 쓸 수 없는 글자를 _ 로, 끝의 점 제거", m.sanitizeFilename('a/b:c*?"<>|.'));
check(m.sanitizeFilename("CON") === "video" && m.sanitizeFilename("   ") === "video", "파일 이름: 예약어·빈 이름은 video");
check(m.sanitizeFilename("가".repeat(200)).length === 120, "파일 이름: 120자로 자름");
check(m.joinPath("VidKeep/../강의", "a.mp4") === "VidKeep/강의/a.mp4", "하위 폴더: .. 는 버림", m.joinPath("VidKeep/../강의", "a.mp4"));
check(m.extFromMime("video/mp4; codecs=avc1") === "mp4" && m.extFromMime("audio/mpeg") === "mp3" && m.extFromMime("text/html") === undefined, "MIME → 확장자");
check(m.isSegmentUrl(new URL("https://a.b/x/seg_1.m4s?t=1")) && !m.isSegmentUrl(new URL("https://a.b/full.mp4")), "조각 주소 판별");
const sh = m.splitHeaders([["Referer", "https://p/"], ["Cookie", "s=1"], ["Authorization", "Bearer x"], ["Range", "bytes=0-"], ["sec-ch-ua", "x"]]);
check(eq(sh.rule.map((x) => x[0]), ["Referer", "Cookie"]) && eq(sh.fetch.map((x) => x[0]), ["Authorization"]), "헤더 나누기: 규칙용(Referer·Cookie) / fetch용(Authorization) / 버림(Range·sec-*)");
check(!!m.unsupportedHost("rr3---sn.googlevideo.com") && !m.unsupportedHost("example.com"), "지원하지 않는 호스트(유튜브 영상 서버)");
check(m.formatDuration(3725) === "1:02:05" && m.formatDuration(-1) === "라이브" && m.formatBytes(1536) === "1.5 KB", "길이·크기 표시");

// 같은 사이트 판정 (쿠키를 다시 붙일 호스트)
for (const [host, site] of [["www.example.com", "example.com"], ["cdn.example.com", "example.com"], ["www.example.co.kr", "example.co.kr"], ["a.b.c.com.au", "c.com.au"], ["127.0.0.1", "127.0.0.1"], ["localhost", "localhost"]])
  check(m.siteOf(host) === site, `같은 사이트: ${host} → ${site}`, m.siteOf(host));
check(m.siteOf("ads.tracker.net") !== m.siteOf("video.example.com"), "다른 회사 호스트는 다른 사이트");

// 유튜브 주소
check(m.ytVideoId("https://www.youtube.com/watch?v=jNQXAC9IVRw&t=3") === "jNQXAC9IVRw", "유튜브: watch?v=");
check(m.ytVideoId("https://youtu.be/jNQXAC9IVRw?si=x") === "jNQXAC9IVRw" && m.ytVideoId("https://m.youtube.com/shorts/jNQXAC9IVRw") === "jNQXAC9IVRw", "유튜브: youtu.be, shorts");
check(m.ytVideoId("https://evil.com/watch?v=jNQXAC9IVRw") === undefined && m.ytVideoId("https://www.youtube.com/watch?v=short") === undefined, "유튜브 아님: 다른 사이트, 잘못된 ID");
{
  const hlsM = { kind: "hls", variants: [{ id: "v1", label: "1080p", video: "a.m3u8", height: 1080 }, { id: "v2", label: "720p", video: "b.m3u8", height: 720 }] };
  const c = m.choicesOf(hlsM).map((v) => v.id);
  check(eq(c, ["v1", "v2", "aud-m4a", "aud-mp3"]), "선택지: 영상 화질 + 음성만 M4A·MP3", c.join(","));
  const r = m.resolveChoice(hlsM, "aud-mp3");
  check(r.audioOnly && r.audioFormat === "mp3" && r.video === "a.m3u8" && m.resolveChoice(hlsM, "없음").id === "v1", "선택지: 음성 형식 → 가장 좋은 화질의 음성으로");
  const yt = { kind: "youtube", variants: [{ id: "h720", label: "720p", height: 720 }, { id: "audio", label: "음성만", audioOnly: true, audio: "best" }] };
  check(eq(m.choicesOf(yt).map((v) => v.id), ["h720", "aud-m4a", "aud-mp3"]) && m.resolveChoice(yt, "aud-m4a").audio === "best", "선택지: 유튜브는 음성 전용 화질을 바탕으로");
  const file = { kind: "http", variants: [{ id: "file", label: "원본 파일", video: "x.mp4" }] };
  check(m.choicesOf(file).length === 1, "선택지: 단일 파일은 음성 선택지 없음");
}
{
  const s = m.stripHlsDirectives;
  const base = "https://live.example.com/hdntl=x/720p/abc_chunklist.m3u8";
  check(s(`${base}?_HLS_msn=256010&_HLS_part=2`) === base && s(`${base}?_HLS_msn=256011`) === base, "LL-HLS: 갱신용 값을 떼면 같은 주소 (생방송 중복 방지)");
  check(s(`${base}?token=abc&_HLS_msn=1&_HLS_skip=YES`) === `${base}?token=abc` && s(`${base}?token=abc`) === `${base}?token=abc`, "LL-HLS: 다른 값(토큰)은 그대로 둠");
  const k = m.manifestKey;
  const a = "https://nvelop.example.net/chzzk/x/abc/hdntl=exp=1~hmac=aa/720p/s_chunklist.m3u8?_HLS_msn=5";
  const b = "https://nvelop.example.net/chzzk/x/abc/hdntl=exp=2~hmac=bb/720p/s_chunklist.m3u8";
  check(k(a) === k(b) && k("https://h.net/a/p.m3u8?hdnts=st=1~exp=2") === k("https://h.net/a/p.m3u8?hdnts=st=9~exp=9"), "목록 파일 열쇠: 토큰만 다르면 같은 영상");
  check(k("https://n.net/c/abc/s_hls_playlist.m3u8?hdnts=1") === k("https://n.net/c/abc/s_playlist.m3u8?hdnts=2"), "목록 파일 열쇠: 치지직 저지연·일반 목록은 같은 방송");
  check(k("https://h.net/play.m3u8?id=1&token=x") !== k("https://h.net/play.m3u8?id=2&token=x") && k("https://h.net/a/720p/p.m3u8") !== k("https://h.net/a/480p/p.m3u8"), "목록 파일 열쇠: 영상 번호·화질이 다르면 다른 영상");
}
{
  const { ytdlpPage } = await import("../companion/sites.mjs");
  const k = (u) => ytdlpPage(u)?.id;
  check(k("https://vimeo.com/76979871") === "vimeo-76979871" && k("https://player.vimeo.com/video/76979871?h=x") === "vimeo-76979871", "yt-dlp 사이트: Vimeo");
  check(k("https://x.com/user/status/1234567890") === "x-1234567890" && ytdlpPage("https://twitter.com/user/status/1234567890").site.prefer === false, "yt-dlp 사이트: X (추천 아님)");
  check(k("https://www.twitch.tv/videos/123456") === "twitch-videos/123456" && k("https://chzzk.naver.com/video/1234") === "chzzk-1234", "yt-dlp 사이트: 트위치, 치지직");
  check(k("https://www.bilibili.com/video/BV1xx411c7mD") === "bilibili-BV1xx411c7mD" && k("https://vod.sooplive.co.kr/player/123") === "soop-123", "yt-dlp 사이트: bilibili, SOOP");
  check(k("https://vimeo.com/") === undefined && k("https://x.com/home") === undefined && k("https://www.twitch.tv/somechannel") === undefined, "yt-dlp 사이트: 영상 페이지가 아니면 안 잡음");
  check(k("https://evil.com/vimeo.com/76979871") === undefined && k("https://vimeo.com.evil.com/76979871") === undefined && k("file:///C:/x") === undefined, "yt-dlp 사이트: 다른 호스트·이상한 주소 거부");
  check(ytdlpPage("https://www.youtube.com/watch?v=jNQXAC9IVRw&list=x").url === "https://www.youtube.com/watch?v=jNQXAC9IVRw", "yt-dlp 사이트: 유튜브 주소 정리");
}

// 확장과 컴패니언의 영상 형식 목록은 같아야 한다 (다르면 받은 파일을 열거나 옮기지 못함)
check(eq([...m.MEDIA_EXTS].sort(), [...COMPANION_MEDIA_EXTS].sort()), "영상 형식 목록: 확장(util.ts) = 컴패니언(lib.mjs)");
check(eq(m.SETTING_LIMITS, COMPANION_SETTING_LIMITS), "설정 범위: 확장(types.ts) = 컴패니언(lib.mjs)");
check(m.DEFAULT_SETTINGS.subfolder === COMPANION_DEFAULT_SUBFOLDER, "하위 폴더 기본값: 확장(types.ts) = 컴패니언(lib.mjs)");

// ---------- 사이트별 받을 수 없음 규칙 ----------
{
  const clip = new URL("https://cdn1.suno.ai/clip/0a1b2c3d-1111-2222-3333-444455556666.m4a");
  check(!!m.blockedReasonFor(clip, "https://suno.com/song/x"), "Suno 페이지의 재생용 음성은 받을 수 없음");
  check(m.blockedReasonFor(clip, "https://example.com/") === undefined, "다른 사이트의 같은 모양 주소는 막지 않음");
  check(m.blockedReasonFor(new URL("https://cdn1.suno.ai/a.mp3"), "https://suno.com/") === undefined, "Suno 페이지라도 다른 파일은 막지 않음");
}

// ---------- 탭 소리 녹음: 32비트 float WAV ----------
{
  const hd = m.wavF32Header(44100, 2, 1000);
  const v = new DataView(hd.buffer);
  const tag = (at) => String.fromCharCode(...hd.slice(at, at + 4));
  check(hd.length === m.WAV_F32_HEADER_BYTES && hd.length === 58, "WAV 머리말 길이 58바이트");
  check(tag(0) === "RIFF" && tag(8) === "WAVE" && tag(12) === "fmt " && tag(38) === "fact" && tag(50) === "data", "WAV 머리말: 조각 이름 순서");
  check(v.getUint16(20, true) === 3 && v.getUint16(34, true) === 32, "WAV 형식: IEEE float 32비트");
  check(v.getUint32(24, true) === 44100 && v.getUint16(22, true) === 2 && v.getUint32(28, true) === 44100 * 8 && v.getUint16(32, true) === 8, "WAV 형식: 레이트·채널·바이트율·블록");
  check(v.getUint32(46, true) === 1000 && v.getUint32(54, true) === 8000 && v.getUint32(4, true) === 50 + 8000, "WAV 크기 칸: fact 프레임 수, data 바이트, RIFF 크기");
  check(throws(() => m.wavF32Header(48000, 2, 2 ** 29)), "WAV 크기 한도(4 GiB)를 넘으면 거절");
  const il = m.interleaveF32([new Float32Array([0.5, -1.5]), new Float32Array([0.25, 2])], 2);
  check(eq([...new Float32Array(il.buffer)], [0.5, 0.25, -1.5, 2]), "채널 묶기: L R L R 순서, 1을 넘는 값도 그대로");
  // ffprobe가 있으면 실제 파일로 읽히는지도 본다
  try {
    const f = path.join(os.tmpdir(), `vk-unit-${process.pid}.wav`);
    const body = m.interleaveF32([new Float32Array(441).fill(0.1), new Float32Array(441).fill(-0.1)], 441);
    fs.writeFileSync(f, Buffer.concat([m.wavF32Header(44100, 2, 441), body]));
    const { execFileSync } = await import("node:child_process");
    const j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", f]).toString());
    fs.rmSync(f, { force: true });
    const st = j.streams?.[0] ?? {};
    check(st.codec_name === "pcm_f32le" && st.sample_rate === "44100" && st.channels === 2 && Number(st.duration) === 0.01, "ffprobe: pcm_f32le 44.1 kHz 2채널 0.01초", JSON.stringify(st));
  } catch (e) {
    if (e?.code !== "ENOENT") check(false, "ffprobe로 WAV 읽기", String(e?.message ?? e));
  }
}

// ---------- 상태 저장 시점 ----------
{
  // 가짜 시계: 타이머를 시각 순서대로 돌린다
  let clock = 0;
  let timers = [];
  const fake = {
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { at: clock + ms, fn };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => (timers = timers.filter((x) => x !== t)),
  };
  const advance = (ms) => {
    const end = clock + ms;
    for (;;) {
      const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers = timers.filter((t) => t !== next);
      clock = next.at;
      next.fn();
    }
    clock = end;
  };
  let saves = [];
  const s = m.createSaveScheduler(() => saves.push(clock), { debounceMs: 300, maxWaitMs: 2000, ...fake });
  s.request();
  advance(299);
  check(saves.length === 0, "저장 시점: 디바운스 전에는 저장하지 않음");
  advance(1);
  check(eq(saves, [300]), "저장 시점: 조용하면 디바운스 뒤 한 번 저장", JSON.stringify(saves));
  // 200ms마다 변화가 와도(작업 2개의 진행 소식) 2초 안에 저장한다
  saves = [];
  const start = clock;
  for (let i = 0; i < 20; i++) {
    s.request();
    advance(200);
  }
  check(saves.length >= 1 && saves[0] - start <= 2000, "저장 시점: 변화가 계속 와도 최대 대기 시간 안에 저장", JSON.stringify(saves.map((x) => x - start)));
  check(saves.every((x, i) => i === 0 || x - saves[i - 1] <= 2000), "저장 시점: 저장 사이 간격이 최대 대기 시간 이하", JSON.stringify(saves.map((x) => x - start)));
}

// ---------- 컴패니언 입력 읽기 (네이티브 메시징 틀) ----------
{
  const frame = (text) => {
    const body = Buffer.from(text, "utf8");
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length, 0);
    return Buffer.concat([head, body]);
  };
  const msgs = ['{"id":1}', "", '{"t":"한글 ✓"}', JSON.stringify({ data: "x".repeat(6 * 1024 * 1024) })];
  const stream = Buffer.concat(msgs.map(frame));
  // 작은 메시지는 1바이트씩 나눠 와도 된다
  const small = Buffer.concat(msgs.slice(0, 3).map(frame));
  for (const size of [1, 3, 7]) {
    const got = [];
    const feed = createNativeReader((s) => got.push(s));
    for (let i = 0; i < small.length; i += size) feed(small.subarray(i, i + size));
    check(eq(got, msgs.slice(0, 3)), `컴패니언 입력: ${size}바이트 조각으로 나눠 와도 메시지가 그대로`, `${got.length}개`);
  }
  // 최대 크기보다 큰 메시지는 버리고 다음 메시지를 읽는다
  {
    const got = [];
    const feed = createNativeReader((s) => got.push(s), 16);
    feed(Buffer.concat([frame("y".repeat(40)), frame('{"id":2}')]));
    check(eq(got, ['{"id":2}']), "컴패니언 입력: 너무 큰 메시지는 버리고 다음 것을 읽음", JSON.stringify(got));
  }
  for (const size of [1000, 64 * 1024, stream.length]) {
    const got = [];
    const feed = createNativeReader((s) => got.push(s));
    for (let i = 0; i < stream.length; i += size) feed(stream.subarray(i, i + size));
    check(eq(got, msgs), `컴패니언 입력: ${size}바이트 조각으로 나눠 와도 메시지가 그대로`, `${got.length}개`);
  }
  // 6MB 메시지를 64KB 조각으로 받아도 오래 걸리지 않는다 (조각마다 전체를 다시 이어 붙이지 않음)
  const t0 = performance.now();
  const feed = createNativeReader(() => {});
  for (let n = 0; n < 20; n++) for (let i = 0; i < stream.length; i += 64 * 1024) feed(stream.subarray(i, i + 64 * 1024));
  const ms = performance.now() - t0;
  check(ms < 2000, "컴패니언 입력: 큰 메시지 20개를 2초 안에 읽음", `${Math.round(ms)}ms`);
}

// ---------- 엔진 다시 시도 기준 ----------
check(eq([0, 1, 2, 3, 4, 5].map((n) => m.backoffMs(n, 500, 8000)), [500, 1000, 2000, 4000, 8000, 8000]), "다시 시도 기다림: 두 배씩 늘고 최대값에서 멈춤");
check(eq([400, 403, 404, 408, 416, 429, 499, 500, 503].map(m.isPermanentHttpError), [true, true, true, false, true, false, true, false, false]), "다시 시도 안 할 상태: 408·429·5xx를 뺀 4xx");

// ---------- 화질 고르기, 남은 시간 어림 ----------
{
  const vs = [
    { id: "a", label: "음성", audioOnly: true },
    { id: "u", label: "모름" },
    { id: "360", label: "360p", height: 360 },
    { id: "720lo", label: "720p", height: 720, bandwidth: 1000 },
    { id: "720hi", label: "720p", height: 720, bandwidth: 2000 },
    { id: "1080", label: "1080p", height: 1080 },
  ];
  check(m.bestAtOrBelow(vs, 800)?.id === "720hi", "화질 고르기: 높이 이하 중 가장 좋은 것 (같은 높이면 비트레이트 높은 것)");
  check(m.bestAtOrBelow(vs, Infinity)?.id === "1080", "화질 고르기: 제한이 없으면 가장 높은 것");
  check(m.bestAtOrBelow(vs, 240)?.id === "360", "화질 고르기: 맞는 것이 없으면 가장 낮은 것");
  check(m.bestAtOrBelow([vs[0], vs[1]], 720) === undefined, "화질 고르기: 높이를 아는 영상이 없으면 없음");
  const job = { state: "downloading", percent: 25, bytes: 100, speed: 10 };
  check(m.estimatedTotalBytes(job) === 400 && m.etaSeconds(job) === 30, "남은 시간: 25%에 100바이트, 초당 10바이트면 30초");
  check(m.etaSeconds({ ...job, percent: 0.4 }) === undefined, "남은 시간: 진행률이 너무 낮으면 어림하지 않음");
  check(m.etaSeconds({ ...job, live: true }) === undefined && m.etaSeconds({ ...job, state: "muxing" }) === undefined, "남은 시간: 생방송·받는 중이 아니면 없음");
}

// ---------- 작업을 내보내는 모양 ----------
{
  const job = { jobId: "j1", state: "downloading", bytes: 5, createdAt: 1, src: { url: "u", headers: [["Cookie", "x"]] }, checkpoint: { mode: "seq", size: 5 }, resumeName: "vkr-j1", blobUrl: "blob:x", lastTick: 3, variantId: "v" };
  const pub = m.toPublicJob(job);
  check(eq(Object.keys(pub).sort(), ["bytes", "createdAt", "jobId", "state"]), "작업 내보내기: 화면에는 JobInfo 필드만", JSON.stringify(pub));
  const hist = m.toHistoryJob(job);
  check(!("src" in hist) && !("blobUrl" in hist) && !("lastTick" in hist) && hist.resumeName === "vkr-j1", "작업 내보내기: 기록에는 헤더(src)와 이번 실행의 임시 값이 없음", JSON.stringify(hist));
}

// ---------- 표본 주파수 표시 ----------
check(m.formatKhz(48000) === "48" && m.formatKhz(44100) === "44.1", "표본 주파수: 48000 → 48, 44100 → 44.1");

function throws(fn) {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

console.log(fails ? `단위 시험 실패 ${fails}개 / ${count}개` : `단위 시험 ${count}개 모두 통과`);
process.exitCode = fails ? 1 : 0;
