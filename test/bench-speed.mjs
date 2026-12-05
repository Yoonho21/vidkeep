// 다운로드 속도 벤치마크 + 정확성 검사 (Node에서 엔진 모듈을 직접 돌린다)
//  - 서버는 연결 하나당 속도를 제한한다 (실제 CDN처럼)
//  - 단일 파일: 예전 방식(연결 1개) vs 나눠 받기(연결 6개)
//  - HLS: 예전 파이프라인(동시 4, 미리 받기 4) vs 새 파이프라인(동시 6, 미리 받기 18, 느린 조각 다시 요청)
//  사용: node test/bench-speed.mjs
import * as esbuild from "esbuild";
import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = await esbuild.build({
  stdin: {
    contents: `export { downloadHttpFile } from "./src/engine/http-file.ts";
               export { orderedPipeline } from "./src/engine/pipeline.ts";
               export { fetchBytes } from "./src/engine/fetcher.ts";`,
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "neutral",
  define: { __BROWSER__: '"chrome"', __PERSONAL__: "false" },
  write: false,
  logLevel: "error",
});
const eng = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));

// ---------- 속도 제한 서버 ----------
const RATE = 4 * 1024 * 1024; // 연결당 4MB/s
const FILE = crypto.randomBytes(48 * 1024 * 1024);
const SEG_COUNT = 40;
const SEGS = Array.from({ length: SEG_COUNT }, () => crypto.randomBytes(1024 * 1024));
const STUCK_SEG = 10; // 이 조각의 첫 요청은 아주 느리게 보낸다 (멈춘 연결 흉내)
let stuckServed = false;
let requests = 0;

function send(res, buf, rate, signalClose) {
  const CH = 64 * 1024;
  let off = 0;
  const tick = () => {
    if (res.destroyed) return;
    if (off >= buf.length) return res.end();
    const n = Math.min(CH, buf.length - off);
    res.write(buf.subarray(off, off + n));
    off += n;
    setTimeout(tick, (n / rate) * 1000);
  };
  tick();
}

const server = http.createServer((req, res) => {
  requests++;
  const u = new URL(req.url, "http://x");
  let body;
  if (u.pathname === "/file" || u.pathname === "/norange") body = FILE;
  else if (u.pathname.startsWith("/seg/")) {
    const i = Number(u.pathname.slice(5));
    body = SEGS[i];
    if (i === STUCK_SEG && !stuckServed) {
      stuckServed = true;
      res.writeHead(200, { "content-length": body.length });
      return send(res, body, 150 * 1024);
    }
  } else {
    res.writeHead(404);
    return res.end();
  }
  const m = u.pathname !== "/norange" && req.headers.range?.match(/bytes=(\d+)-(\d*)/);
  if (m) {
    const s = Number(m[1]);
    const e = Math.min(m[2] ? Number(m[2]) : body.length - 1, body.length - 1);
    res.writeHead(206, { "content-range": `bytes ${s}-${e}/${body.length}`, "content-length": e - s + 1, "accept-ranges": "bytes" });
    return send(res, body.subarray(s, e + 1), RATE);
  }
  res.writeHead(200, { "content-length": body.length });
  send(res, body, RATE);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---------- 메모리 저장소 ----------
function memSink() {
  let buf = new Uint8Array(0);
  return {
    name: "mem",
    size: 0,
    persistent: false,
    write(d, at) {
      const pos = at ?? this.size;
      if (pos + d.length > buf.length) {
        const nb = new Uint8Array(Math.max(pos + d.length, buf.length * 2));
        nb.set(buf);
        buf = nb;
      }
      buf.set(d, pos);
      this.size = Math.max(this.size, pos + d.length);
    },
    truncate(n) {
      this.size = Math.min(this.size, n);
    },
    async close() {},
    async blob() {},
    async remove() {},
    data() {
      return buf.subarray(0, this.size);
    },
  };
}

const results = [];
let failed = 0;
function check(name, ok, extra = "") {
  if (!ok) failed++;
  console.log(`${ok ? "통과" : "실패"}  ${name}${extra ? "  " + extra : ""}`);
}
const mbps = (bytes, ms) => (bytes / 1024 / 1024 / (ms / 1000)).toFixed(1);

async function fileRun(label, pathName, connections) {
  const sink = memSink();
  requests = 0;
  const t = performance.now();
  let lastPct = 0;
  await eng.downloadHttpFile(base + pathName, sink, {
    headers: [],
    signal: new AbortController().signal,
    connections,
    onBytes: () => {},
    onPercent: (p) => (lastPct = p),
  });
  const ms = performance.now() - t;
  const same = Buffer.compare(Buffer.from(sink.data()), FILE) === 0;
  check(`${label} 내용 일치`, same, `${(ms / 1000).toFixed(2)}초, ${mbps(FILE.length, ms)} MB/s, 요청 ${requests}번, 진행률 ${lastPct.toFixed(0)}%`);
  results.push({ label, ms });
  return ms;
}

// 예전 HLS 파이프라인 (비교용 원본 복사)
async function oldPipeline(count, concurrency, produce, consume) {
  const inflight = new Map();
  let next = 0;
  for (let cur = 0; cur < count; cur++) {
    while (next < count && next < cur + concurrency) {
      const p = produce(next);
      p.catch(() => {});
      inflight.set(next, p);
      next++;
    }
    const v = await inflight.get(cur);
    inflight.delete(cur);
    await consume(cur, v);
  }
}

async function hlsRun(label, useNew) {
  stuckServed = false;
  const job = new AbortController();
  const got = [];
  const t = performance.now();
  const consume = (i, v) => {
    got[i] = v;
  };
  if (useNew) {
    await eng.orderedPipeline(
      SEG_COUNT,
      { concurrency: 6, lookahead: 18, hedge: true },
      (i, attempt) => eng.fetchBytes(`${base}/seg/${i}`, { headers: [], signal: AbortSignal.any([job.signal, attempt]), onBytes: () => {} }),
      consume,
    );
  } else {
    await oldPipeline(SEG_COUNT, 4, (i) => eng.fetchBytes(`${base}/seg/${i}`, { headers: [], signal: job.signal, onBytes: () => {} }), consume);
  }
  const ms = performance.now() - t;
  const same = got.length === SEG_COUNT && got.every((d, i) => Buffer.compare(Buffer.from(d), SEGS[i]) === 0);
  check(`${label} 순서·내용 일치`, same, `${(ms / 1000).toFixed(2)}초, ${mbps(SEG_COUNT * 1024 * 1024, ms)} MB/s`);
  results.push({ label, ms });
  return ms;
}

console.log(`조건: 연결당 ${RATE / 1024 / 1024}MB/s 제한, 단일 파일 ${FILE.length / 1024 / 1024}MB, HLS 조각 ${SEG_COUNT}개 x 1MB (${STUCK_SEG}번 조각 첫 요청은 150KB/s로 멈춘 듯 느림)\n`);
const f1 = await fileRun("단일 파일: 예전 방식 (연결 1개)", "/file", 1);
const f6 = await fileRun("단일 파일: 나눠 받기 (연결 6개)", "/file", 6);
await fileRun("단일 파일: Range 미지원 서버 → 연결 1개로 자동 전환", "/norange", 6);
const h0 = await hlsRun("HLS: 예전 파이프라인 (동시 4)", false);
const h1 = await hlsRun("HLS: 새 파이프라인 (동시 6, 미리 받기 18, 다시 요청)", true);

// 취소하면 바로 멈추는지
{
  const ac = new AbortController();
  const p = eng.downloadHttpFile(base + "/file", memSink(), { headers: [], signal: ac.signal, connections: 6, onBytes: () => {}, onPercent: () => {} });
  setTimeout(() => ac.abort(), 300);
  const t = performance.now();
  let err;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  check("취소 시 바로 멈춤", err?.message === "사용자가 취소했습니다." && performance.now() - t < 2000, err?.message);
}

console.log(`\n단일 파일 ${(f1 / f6).toFixed(1)}배 빨라짐, HLS ${(h0 / h1).toFixed(1)}배 빨라짐`);
server.close();
server.closeAllConnections();
process.exit(failed ? 1 : 0);
