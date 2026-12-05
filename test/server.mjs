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
  ".key": "application/octet-stream",
};

const page = (title, script, body = "") => `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${title}</title>
<meta property="og:image" content="/thumb.svg"></head><body><h1>${title}</h1>${body}<script>${script}</script></body></html>`;

const PAGES = {
  "/page/hls-ts": page("테스트 HLS TS 두 화질", "fetch('/media/hls-ts/master.m3u8')"),
  "/page/hls-aes": page("테스트 HLS AES-128", "fetch('/media/hls-aes/index.m3u8')"),
  "/page/hls-fmp4": page("테스트 HLS fMP4 분리 트랙", "fetch('/media/hls-fmp4/master.m3u8')"),
  "/page/dash": page("테스트 DASH 분리 트랙", "fetch('/media/dash/manifest.mpd')"),
  "/page/mp4": page("테스트 MP4 단일 파일", "", '<video controls src="/media/mp4/clip.mp4" width="480"></video>'),
  "/page/hls-disc-ts": page("테스트 인트로 붙은 HLS TS", "fetch('/media/hls-disc-ts/index.m3u8')"),
  "/page/hls-disc-fmp4": page("테스트 인트로 붙은 HLS fMP4", "fetch('/media/hls-disc-fmp4/index.m3u8')"),
  "/page/drm": page("테스트 DRM 표시 HLS", "fetch('/media/hls-drm/master.m3u8')"),
  // URL과 Content-Type만으로는 알 수 없는 매니페스트 (페이지 응답 검사로만 감지 가능)
  "/page/sniff": page("테스트 숨은 매니페스트", "fetch('/api/stream?id=7').then(r=>r.text())"),
};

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
  server.stats = { denied: 0 };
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
