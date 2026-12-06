// 테스트 서버: /media/* 는 Referer가 이 서버가 아니면 403 (헤더 재현 검증용)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const MEDIA = path.join(here, "media");
const TYPES = {
  ".m3u8": "application/vnd.apple.mpegurl",
  ".mpd": "application/dash+xml",
  ".ts": "video/mp2t",
  ".m4s": "video/iso.segment",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".key": "application/octet-stream",
};

const page = (title, script, body = "") => `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${title}</title>
<meta property="og:image" content="/thumb.svg"></head><body><h1>${title}</h1>${body}<script>${script}</script></body></html>`;

const PAGES = {
  "/page/hls-ts": page("테스트 HLS TS 두 화질", "fetch('/media/hls-ts/master.m3u8')"),
  "/page/hls-aes": page("테스트 HLS AES-128", "fetch('/media/hls-aes/index.m3u8')"),
  "/page/hls-fmp4": page("테스트 HLS fMP4 분리 트랙", "fetch('/media/hls-fmp4/master.m3u8')"),
  "/page/dash": page("테스트 DASH 분리 트랙", "fetch('/media/dash/manifest.mpd')"),
  // 이어받기 시험용: 큰 파일을 천천히 보낸다 (받는 도중 브라우저를 끌 수 있게)
  "/page/big": page("테스트 큰 MP4 이어받기", "", '<video controls src="/big/big.mp4" width="480"></video>'),
  "/page/mp4": page("테스트 MP4 단일 파일", "", '<video controls src="/media/mp4/clip.mp4" width="480"></video>'),
  // 시크릿 창 쿠키 시험용: 같은 파일을 다른 주소로 (서버가 요청을 구분해 기록하고, 받은 쪽 쿠키 저장소를 확인하려고 쿠키를 준다)
  "/page/mp4c": page("테스트 MP4 시크릿 쿠키 없음", "", '<video controls src="/media/mp4/clip.mp4?c=1" width="480"></video>'),
  "/page/mp4b": page("테스트 MP4 시크릿 쿠키 있음", "document.cookie='who=private; path=/'; const v=document.createElement('video'); v.src='/media/mp4/clip.mp4?b=1'; document.body.append(v);"),
  "/page/hls-disc-ts": page("테스트 인트로 붙은 HLS TS", "fetch('/media/hls-disc-ts/index.m3u8')"),
  "/page/hls-disc-fmp4": page("테스트 인트로 붙은 HLS fMP4", "fetch('/media/hls-disc-fmp4/index.m3u8')"),
  "/page/live": page("테스트 라이브 방송", "fetch('/live/index.m3u8')"),
  // yt-dlp 녹화 시험: 페이지 HTML에 라이브 주소가 그대로 있어 yt-dlp(범용 처리기, 시험 때만)가 찾을 수 있다
  "/page/ytlive": page("테스트 yt-dlp 라이브", "fetch('/live/index.m3u8?yt=1')", '<video src="/live/index.m3u8?yt=1" width="1" height="1"></video>'),
  // 로그인이 필요한 방송 흉내: 재생 목록은 누구나 받지만 영상 조각은 쿠키(lg=1)가 있어야 준다.
  // 브라우저 녹화는 쿠키를 보내므로 되고, yt-dlp는 쿠키가 없어 실패한다 (브라우저 녹화로 바꾸는지 시험)
  "/page/ytlive-login": page("테스트 로그인 방송", "document.cookie='lg=1; path=/';fetch('/live/index.m3u8?yt=1&login=1')", '<video src="/live/index.m3u8?yt=1&login=1" width="1" height="1"></video>'),
  // 주소만 바꾸는 사이트 흉내: 대표 이미지(og:image)는 그대로 두고 다른 방송으로 넘어간다 (B에서는 영상을 재생)
  "/page/spa": page(
    "테스트 방송 A",
    "fetch('/live/index.m3u8?a=1');window.goB=()=>{history.pushState({},'','/page/spa?b');document.title='테스트 방송 B';const v=document.createElement('video');v.muted=true;v.loop=true;v.autoplay=true;v.src='/media/mp4/clip.webm';document.body.append(v);fetch('/live/index.m3u8?b=1')}",
  ),
  "/page/drm": page("테스트 DRM 표시 HLS", "fetch('/media/hls-drm/master.m3u8')"),
  // URL과 Content-Type만으로는 알 수 없는 매니페스트 (페이지 응답 검사로만 감지 가능)
  "/page/sniff": page("테스트 숨은 매니페스트", "fetch('/api/stream?id=7').then(r=>r.text())"),
};

/** 이어받기 시험용 큰 파일 (48MB, 위치마다 다른 값이라 잘못 이어 붙이면 해시가 달라진다) */
export const BIG = (() => {
  const b = Buffer.alloc(48 * 1024 * 1024);
  let x = 2463534242;
  for (let i = 0; i < b.length; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    b.writeUInt32LE(x >>> 0, i);
  }
  return b;
})();

export function startServer(port = 0) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const origin = `http://${req.headers.host}`;
    if (PAGES[url.pathname]) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(PAGES[url.pathname]);
    }
    if (url.pathname === "/thumb.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="#0d9488"/><text x="80" y="52" font-size="22" text-anchor="middle" fill="#fff">TEST</text></svg>');
    }
    if (url.pathname === "/big/big.mp4") return serveBig(req, res);
    if (url.pathname.startsWith("/live/")) return serveLive(url, res, req);
    const ref = req.headers.referer || "";
    const refOk = ref.startsWith(origin + "/");
    if (url.pathname === "/api/stream") {
      if (!refOk) return deny(res, "referer");
      // 마스터 내용을 text/plain으로 (확장자·MIME 힌트 없음). 하위 주소는 절대 경로
      const text = fs.readFileSync(path.join(MEDIA, "hls-ts/master.m3u8"), "utf8").replace(/^(\d+)\/index\.m3u8$/gm, `${origin}/media/hls-ts/$1/index.m3u8`);
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(text);
    }
    if (url.pathname.startsWith("/media/")) {
      // 요청 기록 (시크릿 쿠키 시험): sec-fetch-dest가 video면 페이지, 아니면 확장이 보낸 요청
      const tag = url.searchParams.get("c") ? "c" : url.searchParams.get("b") ? "b" : "";
      if (tag) {
        server.stats.requests.push({ tag, dest: req.headers["sec-fetch-dest"] || "", cookie: req.headers.cookie || "" });
        res.setHeader("set-cookie", "leak=1; Path=/");
      }
      if (!refOk) return deny(res, "referer");
      const file = path.join(MEDIA, decodeURIComponent(url.pathname.slice(7)));
      if (!file.startsWith(MEDIA) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404);
        return res.end("not found");
      }
      const size = fs.statSync(file).size;
      const type = TYPES[path.extname(file)] || "application/octet-stream";
      const range = req.headers.range?.match(/bytes=(\d+)-(\d*)/);
      if (range) {
        const s = Number(range[1]), e = range[2] ? Number(range[2]) : size - 1;
        res.writeHead(206, { "content-type": type, "content-range": `bytes ${s}-${e}/${size}`, "content-length": e - s + 1, "accept-ranges": "bytes" });
        return fs.createReadStream(file, { start: s, end: e }).pipe(res);
      }
      res.writeHead(200, { "content-type": type, "content-length": size, "accept-ranges": "bytes" });
      return fs.createReadStream(file).pipe(res);
    }
    res.writeHead(404);
    res.end();
  });
  server.stats = { denied: 0, requests: [], bigBytes: 0 };
  // 라이브 흉내: 2초마다 조각이 하나씩 늘어나는 창 4개짜리 재생 목록. 시험용 조각 6개(hls-ts/360)를 돌려 쓰고,
  // 한 바퀴마다 시각이 처음으로 돌아가므로 불연속(DISCONTINUITY) 표시를 붙인다. server.live.end = true면 방송 종료
  server.live = { t0: Date.now(), end: false };
  function serveLive(url, res, req) {
    const now = Math.floor((Date.now() - server.live.t0) / 2000) + 3;
    const seg = url.pathname.match(/^\/live\/seg(\d+)\.ts$/);
    const login = url.searchParams.has("login");
    if (seg) {
      if (login && !/(^|;\s*)lg=1/.test(req.headers.cookie || "")) {
        res.writeHead(401, { "content-type": "text/plain" });
        return res.end("login required");
      }
      const file = path.join(MEDIA, "hls-ts/360", `seg${String(Number(seg[1]) % 6).padStart(3, "0")}.ts`);
      res.writeHead(200, { "content-type": "video/mp2t" });
      return fs.createReadStream(file).pipe(res);
    }
    if (url.pathname !== "/live/index.m3u8") {
      res.writeHead(404);
      return res.end();
    }
    const first = Math.max(0, now - 3);
    const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:2", `#EXT-X-MEDIA-SEQUENCE:${first}`];
    for (let i = first; i <= now; i++) {
      if (i % 6 === 0 && i > 0) lines.push("#EXT-X-DISCONTINUITY");
      lines.push("#EXTINF:2.000000,", `seg${i}.ts${login ? "?login=1" : ""}`);
    }
    if (server.live.end) lines.push("#EXT-X-ENDLIST");
    const text = lines.join("\n") + "\n";
    res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" });
    return res.end(text);
  }
  // 큰 파일: 연결마다 약 1.3MB/s로 보낸다. 보낸 바이트 수를 세어 이어받기(남은 부분만 받음)를 확인한다
  function serveBig(req, res) {
    const size = BIG.length;
    const range = req.headers.range?.match(/bytes=(\d+)-(\d*)/);
    let s = 0,
      e = size - 1;
    if (range) {
      s = Number(range[1]);
      e = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      res.writeHead(206, { "content-type": "video/mp4", "content-range": `bytes ${s}-${e}/${size}`, "content-length": e - s + 1, "accept-ranges": "bytes" });
    } else res.writeHead(200, { "content-type": "video/mp4", "content-length": size, "accept-ranges": "bytes" });
    if (req.method === "HEAD") return res.end();
    let at = s;
    const tick = () => {
      if (res.destroyed) return;
      if (at > e) return res.end();
      const chunk = BIG.subarray(at, Math.min(at + 64 * 1024, e + 1));
      at += chunk.length;
      server.stats.bigBytes += chunk.length;
      res.write(chunk);
      setTimeout(tick, 50);
    };
    tick();
  }
  function deny(res, why) {
    server.stats.denied++;
    res.writeHead(403, { "content-type": "text/plain" });
    res.end(`forbidden (${why})`);
  }
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const s = await startServer(Number(process.argv[2] || 8765));
  console.log(`테스트 서버: http://127.0.0.1:${s.address().port}/page/hls-ts`);
}
