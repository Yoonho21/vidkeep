// 테스트용 미디어를 ffmpeg로 만든다 (직접 만든 테스트 패턴이라 저작권 문제 없음)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "media");
const ff = (args, cwd = root) => execFileSync("ffmpeg", ["-loglevel", "error", "-y", ...args], { cwd, stdio: "inherit" });
const DUR = "12";
const SRC = ["-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000", "-t", DUR];
const X264 = ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", "60", "-keyint_min", "60", "-sc_threshold", "0"];

fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });
const dir = (d) => (fs.mkdirSync(path.join(root, d), { recursive: true }), path.join(root, d));

// 1) HLS TS 두 화질 + 마스터
for (const [name, size, br] of [["720", "1280x720", "1500k"], ["360", "640x360", "500k"]]) {
  const d = dir(`hls-ts/${name}`);
  ff([...SRC, ...X264, "-s", size, "-b:v", br, "-c:a", "aac", "-b:a", "96k", "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod", "-hls_segment_filename", "seg%03d.ts", "index.m3u8"], d);
}
fs.writeFileSync(
  path.join(root, "hls-ts/master.m3u8"),
  `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=1700000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"
720/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=650000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2"
360/index.m3u8
`,
);

// 2) HLS AES-128
{
  const d = dir("hls-aes");
  const key = crypto.randomBytes(16);
  fs.writeFileSync(path.join(d, "enc.key"), key);
  fs.writeFileSync(path.join(d, "keyinfo.txt"), `enc.key\n${path.join(d, "enc.key")}\n${crypto.randomBytes(16).toString("hex")}\n`);
  ff([...SRC, ...X264, "-s", "854x480", "-c:a", "aac", "-f", "hls", "-hls_time", "3", "-hls_playlist_type", "vod", "-hls_key_info_file", "keyinfo.txt", "-hls_segment_filename", "a%03d.ts", "index.m3u8"], d);
  fs.rmSync(path.join(d, "keyinfo.txt"));
}

// 3) HLS fMP4: 영상과 음성이 별도 플레이리스트
{
  const d = dir("hls-fmp4");
  ff([...SRC, "-map", "0:v", ...X264, "-s", "1280x720", "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "v_init.mp4", "-hls_segment_filename", "v%03d.m4s", "video.m3u8"], d);
  ff([...SRC, "-map", "1:a", "-c:a", "aac", "-b:a", "128k", "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "a_init.mp4", "-hls_segment_filename", "a%03d.m4s", "audio.m3u8"], d);
  fs.writeFileSync(
    path.join(d, "master.m3u8"),
    `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Korean",LANGUAGE="ko",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud"
video.m3u8
`,
  );
}

// 4) DASH: 영상·음성 분리, SegmentTemplate
{
  const d = dir("dash");
  ff([...SRC, ...X264, "-s", "1280x720", "-c:a", "aac", "-b:a", "128k", "-map", "0:v", "-map", "1:a", "-f", "dash", "-seg_duration", "2", "-use_template", "1", "-use_timeline", "0", "-adaptation_sets", "id=0,streams=v id=1,streams=a", "manifest.mpd"], d);
}

// 5) 단일 MP4
{
  const d = dir("mp4");
  ff([...SRC, ...X264, "-s", "960x540", "-c:a", "aac", "-movflags", "+faststart", "clip.mp4"], d);
}

// 6) DRM 표시가 있는 HLS (실제 암호화는 없음, 감지·차단 확인용)
{
  const d = dir("hls-drm");
  fs.writeFileSync(
    path.join(d, "master.m3u8"),
    `#EXTM3U
#EXT-X-VERSION:5
#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://example",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"
#EXT-X-STREAM-INF:BANDWIDTH=1700000,RESOLUTION=1280x720
../hls-ts/720/index.m3u8
`,
  );
}
// 7) 인트로가 붙은 HLS (#EXT-X-DISCONTINUITY). 인트로 4초 + 본편 12초, 두 구간 모두 시각이 0부터 시작한다.
//    TS 판과 fMP4 판을 만든다. 정상이라면 받은 파일 길이가 16초여야 한다.
for (const fmt of ["ts", "fmp4"]) {
  const d = dir(`hls-disc-${fmt}`);
  const parts = [
    ["intro", ["-f", "lavfi", "-i", "smptebars=size=1280x720:rate=30", "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000", "-t", "4"]],
    ["main", SRC],
  ];
  for (const [name, src] of parts) {
    const extra = fmt === "fmp4" ? ["-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", `${name}_init.mp4`] : [];
    ff([...src, ...X264, "-c:a", "aac", "-b:a", "96k", "-f", "hls", "-hls_time", "2", "-hls_playlist_type", "vod", ...extra, "-hls_segment_filename", `${name}%03d.${fmt === "ts" ? "ts" : "m4s"}`, `${name}.m3u8`], d);
  }
  const body = (name) =>
    fs
      .readFileSync(path.join(d, `${name}.m3u8`), "utf8")
      .split(/\r?\n/)
      .filter((l) => l.startsWith("#EXTINF") || l.startsWith("#EXT-X-MAP") || (l && !l.startsWith("#")));
  fs.writeFileSync(
    path.join(d, "index.m3u8"),
    ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:3", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-MEDIA-SEQUENCE:0", ...body("intro"), "#EXT-X-DISCONTINUITY", ...body("main"), "#EXT-X-ENDLIST", ""].join("\n"),
  );
}
console.log("테스트 미디어 생성 완료:", root);
