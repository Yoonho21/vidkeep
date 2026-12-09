// 개인용 Chrome 빌드: 탭 소리 녹음의 음질 측정 시험 (Chromium, 임시 프로필)
//   node build.mjs --personal --chrome && node test/e2e-tabaudio.mjs
// 원본을 알고 있는 시험 음원(float WAV 사인파)을 페이지에서 재생하고, 확장의 "탭 소리 녹음"으로 받은 WAV를 분석한다.
//  - 레이트: 녹음 파일의 샘플링 레이트 (브라우저가 소리를 내보내는 레이트를 따른다)
//  - 크기 차이: 원본 진폭 대비 dB (0에 가까울수록 음량이 그대로)
//  - THD+N: 원래 사인파를 빼고 남은 것(왜곡+잡음)의 크기, 사인파 대비 dB (낮을수록 원본에 가깝다).
//    0.1초 구간마다 따로 재서 중앙값(평소 음질)과 최악값을 낸다
//  - 시간 밀림: 구간 사이에 사인파 위상이 어긋난 곳의 수와 합계(샘플). Chrome이 탭 캡처 시계를 재생 시계에 맞추느라
//    소수점 샘플만큼 늘이거나 줄이는 것으로 보인다 (샘플을 버리거나 끼우는 것이 아님)
//  - 건너뜀: 녹음기가 센 "조각 시각이 건너뛴 곳" (정보용. 시각만 건너뛰고 소리는 이어진 경우가 있다)
//  - 비교 기준: 같은 원본을 ffmpeg의 고품질 리샘플러(soxr)로 녹음 레이트에 맞춘 결과의 THD+N
// 헤드리스 Chromium은 소리 장치가 없어 가상 출력 장치의 레이트로 돈다. 실제 PC에서는 출력 장치 설정에 따라 달라진다.
// Playwright는 기본으로 소리를 끄므로(--mute-audio) 그 옵션을 빼고 띄운다.
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromeIdFromKey, readPublicKey } from "../companion/chrome-key.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ext = process.env.VK_DIST ? path.resolve(process.env.VK_DIST) : path.join(root, "dist-personal", "chrome");
if (!JSON.parse(fs.readFileSync(path.join(ext, "manifest.json"), "utf8")).permissions.includes("tabCapture")) {
  console.error(`${ext}는 탭 소리 녹음이 들어간 빌드가 아닙니다. node build.mjs --personal --chrome 으로 먼저 만드세요.`);
  process.exit(1);
}
const extId = chromeIdFromKey(readPublicKey());
const work = fs.mkdtempSync(path.join(os.tmpdir(), "vk-tabaudio-"));
const media = path.join(work, "media");
const dlDir = path.join(work, "dl");
fs.mkdirSync(media);
fs.mkdirSync(dlDir);

// ---------- 시험 음원 ----------
const SIGNALS = [];
for (const rate of [44100, 48000]) {
  for (const [freq, amp] of [
    [1000, 0.5],
    [10000, 0.5],
    // float라서 1을 넘는 소리: 브라우저가 자르는지 본다
    [1000, 1.5],
  ]) {
    const name = `s${rate}-${freq}-${amp}.wav`;
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `aevalsrc=${amp}*sin(2*PI*${freq}*t)|${amp}*sin(2*PI*${freq}*t):s=${rate}:d=6`, "-c:a", "pcm_f32le", path.join(media, name)]);
    SIGNALS.push({ name, rate, freq, amp });
  }
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/play") {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>시험 ${u.searchParams.get("f")}</title><audio id="a" src="/media/${encodeURIComponent(u.searchParams.get("f"))}" loop autoplay></audio>`);
    return;
  }
  const f = path.join(media, path.basename(decodeURIComponent(u.pathname)));
  if (!u.pathname.startsWith("/media/") || !fs.existsSync(f)) {
    res.statusCode = 404;
    return res.end();
  }
  res.setHeader("content-type", "audio/wav");
  res.end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const ctx = await chromium.launchPersistentContext(path.join(work, "profile"), {
  // 프로젝트가 고정한 Playwright와 미리 설치된 브라우저 판이 다르면 VK_CHROMIUM으로 실행 파일을 지정한다
  ...(process.env.VK_CHROMIUM ? { executablePath: process.env.VK_CHROMIUM } : { channel: "chromium" }),
  headless: true,
  // 로케일이 UTF-8이 아니면 Linux Chrome이 한글 파일 이름을 거절한다 ("Invalid filename")
  env: { ...process.env, LANG: /utf-?8/i.test(process.env.LANG ?? "") ? process.env.LANG : "C.UTF-8" },
  ignoreDefaultArgs: ["--mute-audio"],
  // 자동 시험에서는 툴바 아이콘을 누를 수 없으므로, 이 확장에 탭 캡처를 허용한다
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, `--allowlisted-extension-id=${extId}`, "--autoplay-policy=no-user-gesture-required"],
  acceptDownloads: true,
  downloadsPath: dlDir,
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const results = [];
try {
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 60000 });
  if (new URL(sw.url()).host !== extId) throw new Error(`확장 ID가 다릅니다: ${new URL(sw.url()).host} ≠ ${extId}`);
  const ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${extId}/ui/popup.html`);
  const send = async (msg) => {
    const r = await ui.evaluate((m) => chrome.runtime.sendMessage(m), msg);
    if (!r?.ok) throw new Error(r?.error ?? "응답 없음");
    return r.result;
  };
  await send({ type: "ui.setSettings", patch: { saveAs: false } });

  for (const s of SIGNALS) {
    const url = `${base}/play?f=${encodeURIComponent(s.name)}`;
    const page = await ctx.newPage();
    await page.goto(url);
    await page.waitForFunction(() => !document.getElementById("a").paused && document.getElementById("a").currentTime > 0.2, null, { timeout: 15000 });
    const tabId = await ui.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
    const streamId = await ui.evaluate(
      (t) => new Promise((res, rej) => chrome.tabCapture.getMediaStreamId({ targetTabId: t }, (id) => (chrome.runtime.lastError ? rej(new Error(chrome.runtime.lastError.message)) : res(id)))),
      tabId,
    );
    await send({ type: "ui.audioStart", tabId, streamId });
    await sleep(500);
    const st = await send({ type: "ui.getState", tabId });
    if (!st.audioRec) throw new Error("UI 상태에 녹음 중 표시가 없습니다");
    await sleep(3000);
    const r = await send({ type: "ui.audioStop", tabId });
    const file = path.join(dlDir, s.name);
    // Playwright는 받은 파일을 브라우저를 닫을 때 지우므로 복사해 둔다
    fs.copyFileSync(await waitDownload(ui, r.downloadId), file);
    const a = analyze(readWavF32(file), s);
    const ref = soxrReference(s, a.recRate);
    results.push({ ...s, ...a, ref, gaps: r.gaps });
    await page.close();
  }
} finally {
  await ctx.close();
  server.close();
}

// ---------- 결과 ----------
const db = (x) => (Number.isFinite(x) ? x.toFixed(1) : "-");
console.log("\n원본                     녹음 레이트  크기 차이  THD+N 중앙값  THD+N 최악  soxr 기준   시간 밀림        가장 큰 값  건너뜀");
for (const r of results) {
  console.log(
    `${`${r.rate / 1000}kHz ${r.freq}Hz 진폭 ${r.amp}`.padEnd(25)}${String(r.recRate).padEnd(13)}${(db(r.gainDb) + " dB").padEnd(11)}${(db(r.thdnDb) + " dB").padEnd(14)}${(db(r.worstDb) + " dB").padEnd(12)}${(db(r.ref) + " dB").padEnd(12)}${`${r.slips}곳 ${r.drift.toFixed(2)}샘플`.padEnd(17)}${r.peak.toFixed(3).padEnd(12)}${r.gaps}`,
  );
  // 진폭 1을 넘는 원본은 판정하지 않고 기록만 한다: Chrome이 녹음 앞 단계(재생 경로)에서 1 근처로 자른다
  if (r.amp > 1) continue;
  // 같은 레이트면 float 그대로여야 하고(-120 dB 아래), 레이트가 바뀌어도 크게 망가지면 안 된다(-60 dB 아래)
  const limit = r.rate === r.recRate ? -120 : -60;
  if (!(r.thdnDb < limit && Math.abs(r.gainDb) < 0.1)) {
    fails++;
    console.log(`  실패: ${r.name} THD+N 중앙값 ${db(r.thdnDb)} dB (기준 ${limit} dB), 크기 차이 ${db(r.gainDb)} dB`);
  }
}
const clipped = results.filter((r) => r.amp > 1 && r.peak < r.amp * 0.9);
if (clipped.length) console.log(`\n참고: 진폭 1을 넘는 원본 ${clipped.length}개는 녹음에서 약 ${Math.max(...clipped.map((r) => r.peak)).toFixed(3)}로 잘렸습니다 (Chrome 재생 경로에서 잘림, 녹음기는 float 그대로 씀).`);
console.log(fails ? `\n탭 소리 녹음 측정 시험 실패 ${fails}개` : "\n탭 소리 녹음 측정 시험 통과");
// 측정값 기록 (test/debug는 git에 올리지 않는다)
fs.mkdirSync(path.join(root, "test", "debug"), { recursive: true });
fs.writeFileSync(path.join(root, "test", "debug", "tabaudio-results.json"), JSON.stringify(results, null, 2));
// VK_KEEP=1: 녹음 파일을 지우지 않고 남긴다 (실패 원인 분석용)
if (process.env.VK_KEEP) console.log(`녹음 파일: ${dlDir}`);
else fs.rmSync(work, { recursive: true, force: true });
process.exitCode = fails ? 1 : 0;

// ---------- 도구 ----------
async function waitDownload(ui, id, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    const [d] = await ui.evaluate((i) => chrome.downloads.search({ id: i }), id);
    if (d?.state === "complete") return d.filename;
    if (d?.state === "interrupted") throw new Error(`다운로드 실패: ${d.error}`);
    if (Date.now() - t0 > ms) throw new Error("다운로드 시간 초과");
    await sleep(200);
  }
}

function readWavF32(file) {
  const b = fs.readFileSync(file);
  if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WAVE") throw new Error("WAV 파일이 아닙니다");
  let p = 12, fmt, data;
  while (p + 8 <= b.length) {
    const id = b.toString("ascii", p, p + 4), size = b.readUInt32LE(p + 4);
    if (id === "fmt ") {
      fmt = { format: b.readUInt16LE(p + 8), channels: b.readUInt16LE(p + 10), rate: b.readUInt32LE(p + 12), bits: b.readUInt16LE(p + 22) };
      // WAVE_FORMAT_EXTENSIBLE(ffmpeg가 비교 기준을 쓸 때): 실제 형식은 SubFormat GUID의 앞 2바이트
      if (fmt.format === 0xfffe && size >= 40) fmt.format = b.readUInt16LE(p + 8 + 24);
    }
    if (id === "data") data = b.subarray(p + 8, p + 8 + size);
    p += 8 + size + (size & 1);
  }
  if (!fmt || fmt.format !== 3 || fmt.bits !== 32) throw new Error(`float32 WAV가 아닙니다: ${JSON.stringify(fmt)}`);
  if (data.length !== Math.floor(data.length / (4 * fmt.channels)) * 4 * fmt.channels) throw new Error("data 크기가 프레임 단위가 아닙니다");
  const all = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length));
  const left = new Float32Array(all.length / fmt.channels);
  for (let i = 0; i < left.length; i++) left[i] = all[i * fmt.channels];
  return { ...fmt, left };
}

/** 정해진 주파수의 사인파(+직류)를 최소제곱으로 맞추고, 남은 것의 크기를 잰다 */
function fitSine(x, rate, freq, offset = 0) {
  const w = (2 * Math.PI * freq) / rate;
  let ss = 0, sc = 0, cc = 0, s1 = 0, c1 = 0, n = x.length, xs = 0, xc = 0, x1 = 0;
  for (let i = 0; i < n; i++) {
    const s = Math.sin(w * (i + offset)), c = Math.cos(w * (i + offset));
    ss += s * s; sc += s * c; cc += c * c; s1 += s; c1 += c;
    xs += x[i] * s; xc += x[i] * c; x1 += x[i];
  }
  // [ss sc s1; sc cc c1; s1 c1 n] [a b d] = [xs xc x1]
  const M = [[ss, sc, s1], [sc, cc, c1], [s1, c1, n]], v = [xs, xc, x1];
  const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const D = det(M);
  const sol = [0, 1, 2].map((k) => det(M.map((row, i) => row.map((val, j) => (j === k ? v[i] : val)))) / D);
  const [a, b, dc] = sol;
  let res = 0;
  for (let i = 0; i < n; i++) {
    const e = x[i] - (a * Math.sin(w * (i + offset)) + b * Math.cos(w * (i + offset)) + dc);
    res += e * e;
  }
  const amp = Math.hypot(a, b);
  return { amp, phase: Math.atan2(b, a), w, thdnDb: 10 * Math.log10(res / n / ((amp * amp) / 2)) };
}

function analyze(w, s) {
  // 앞뒤 0.3초는 버린다 (녹음 시작 직후는 소리가 아직 오지 않는다)
  const cut = Math.round(w.rate * 0.3);
  const x = w.left.subarray(cut, w.left.length - cut);
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  const blk = Math.round(w.rate * 0.1);
  const blocks = [];
  for (let at = 0; at + blk <= x.length; at += blk) blocks.push(fitSine(x.subarray(at, at + blk), w.rate, s.freq, at));
  const med = (a) => [...a].sort((p, q) => p - q)[Math.floor(a.length / 2)];
  let slips = 0, drift = 0;
  for (let i = 1; i < blocks.length; i++) {
    const d = Math.atan2(Math.sin(blocks[i].phase - blocks[i - 1].phase), Math.cos(blocks[i].phase - blocks[i - 1].phase)) / blocks[i].w;
    if (Math.abs(d) > 0.01) slips++;
    drift += d;
  }
  return {
    recRate: w.rate,
    seconds: w.left.length / w.rate,
    gainDb: 20 * Math.log10(med(blocks.map((b) => b.amp)) / s.amp),
    thdnDb: med(blocks.map((b) => b.thdnDb)),
    worstDb: Math.max(...blocks.map((b) => b.thdnDb)),
    slips,
    drift,
    peak,
  };
}

/** 비교 기준: 같은 원본을 ffmpeg soxr(고품질)로 녹음 레이트에 맞춘 뒤 같은 방법으로 잰 값 */
function soxrReference(s, rate) {
  const out = path.join(work, `ref-${s.name}-${rate}.wav`);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-i", path.join(media, s.name), "-af", `aresample=${rate}:resampler=soxr:precision=28`, "-c:a", "pcm_f32le", out]);
  return analyze(readWavF32(out), s).thdnDb;
}
