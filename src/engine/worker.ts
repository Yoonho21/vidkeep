// 다운로드 엔진 워커: 작업 계획(JobPlan)을 받아 세그먼트를 병렬로 받고, 기록하고, 합친다.
import type { WorkerIn, WorkerOut } from "../shared/messages";
import type { HttpCheckpoint, JobPlan, JobState, SegmentRef, TrackPlan } from "../shared/types";
import { CANCELED_ERROR, SETTING_LIMITS } from "../shared/types";
import { parseHlsMediaText } from "../shared/manifest";
import { sleep } from "../shared/util";
import { LIVE_DEFAULT_TARGET_SEC, LIVE_FLUSH_MS, LIVE_POLL_FRACTION, LIVE_POLL_MIN_MS, LOOKAHEAD_MAX, LOOKAHEAD_PER_CONNECTION, PROGRESS_INTERVAL_MS } from "./limits";
import { AbortedError, decryptAes128, fetchBytes, FetchCtx, HttpError, ivBytes } from "./fetcher";
import { downloadHttpFile } from "./http-file";
import { orderedPipeline } from "./pipeline";
import { createSink, removeOpfs, SinkFile } from "./opfs";
import { remux } from "./remux";
import { sniff, SNIFF_BYTES, TrackSink } from "./track-sink";

const post = (m: WorkerOut) => (self as any).postMessage(m);

interface Running {
  ac: AbortController;
  stopLive: boolean;
}
const running = new Map<string, Running>();

self.onmessage = (e: MessageEvent<WorkerIn>) => {
  const m = e.data;
  if (m.cmd === "start") runJob(m.plan);
  else if (m.cmd === "recover") recoverJob(m.jobId, m.roles, m.ext, m.audioOnly);
  else if (m.cmd === "cancel") running.get(m.jobId)?.ac.abort();
  else if (m.cmd === "stopLive") {
    const r = running.get(m.jobId);
    if (r) r.stopLive = true;
  }
};

class Progress {
  bytes = 0;
  done = 0;
  total = 0;
  state: JobState = "downloading";
  warnings: string[] = [];
  /** 단일 파일 다운로드의 바이트 기준 진행률 */
  filePercent?: number;
  /** 단일 파일: 디스크에 써 둔 지점 (이어받기용) */
  checkpoint?: HttpCheckpoint;
  private timer: any;
  constructor(private jobId: string, private live: boolean) {}
  bump() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, PROGRESS_INTERVAL_MS);
  }
  flush() {
    post({
      ev: "progress",
      p: {
        jobId: this.jobId,
        state: this.state,
        bytes: this.bytes,
        segmentsDone: this.done,
        segmentsTotal: this.total,
        percent: this.filePercent ?? (this.live || !this.total ? undefined : Math.min(100, (this.done / this.total) * 100)),
        warnings: this.warnings.length ? this.warnings : undefined,
        checkpoint: this.checkpoint,
      },
    });
  }
}

/** ctx: 이 조각 요청용 (다시 요청하면 끊길 수 있음), shared: 여러 조각이 함께 쓰는 키·init 요청용 (작업 전체 신호) */
async function loadSegment(seg: SegmentRef, ctx: FetchCtx, shared: FetchCtx, initCache: Map<string, Promise<Uint8Array>>) {
  let data = await fetchBytes(seg.url, ctx, seg.range);
  if (seg.key) data = await decryptAes128(data, seg.key.uri, ivBytes(seg.key.iv, seg.seq), shared);
  let init: { key: string; data: Uint8Array } | undefined;
  if (seg.init) {
    const key = `${seg.init.url}|${seg.init.range?.offset ?? ""}|${seg.init.range?.length ?? ""}`;
    let p = initCache.get(key);
    if (!p) {
      const ini = seg.init;
      p = (async () => {
        let d = await fetchBytes(ini.url, shared, ini.range);
        if (ini.key) d = await decryptAes128(d, ini.key.uri, ivBytes(ini.key.iv, seg.seq), shared);
        return d;
      })();
      initCache.set(key, p);
    }
    init = { key, data: await p };
  }
  return { data, init };
}

async function downloadTrack(plan: JobPlan, track: TrackPlan, sink: TrackSink, prog: Progress, run: Running) {
  const ctx: FetchCtx = {
    headers: plan.fetchHeaders,
    credentials: plan.incognito ? "omit" : "include",
    signal: run.ac.signal,
    onBytes: (n) => {
      prog.bytes += n;
      prog.bump();
    },
  };
  const initCache = new Map<string, Promise<Uint8Array>>();
  let skipped = 0;
  // 녹화 중에는 몇 초마다 디스크에 확실히 써 둔다 (브라우저가 갑자기 꺼져도 다시 켤 때 복구할 수 있게)
  let lastFlush = Date.now();
  const conc = Math.max(1, Math.min(SETTING_LIMITS.segmentConcurrency[1], plan.segmentConcurrency));
  // 조각이 1~10MB 정도라 미리 받아 두는 양을 32개로 묶어 메모리를 제한한다
  const lookahead = Math.min(LOOKAHEAD_MAX, conc * LOOKAHEAD_PER_CONNECTION);

  const consumeList = async (segs: SegmentRef[]) => {
    await orderedPipeline(
      segs.length,
      { concurrency: conc, lookahead, hedge: true },
      async (i, attempt) => {
        try {
          return await loadSegment(segs[i], { ...ctx, signal: AbortSignal.any([ctx.signal, attempt]) }, ctx, initCache);
        } catch (e) {
          if (e instanceof AbortedError) throw e;
          // 없는 세그먼트(404/410)는 일부만 건너뛰고 계속한다
          if (e instanceof HttpError && (e.status === 404 || e.status === 410)) return null;
          throw e;
        }
      },
      (i, v) => {
        if (segs[i].disc) sink.markDiscontinuity();
        if (!v) {
          skipped++;
          if (!plan.live && skipped > Math.max(2, prog.total * 0.05)) throw new Error(`없는 세그먼트가 너무 많습니다 (${skipped}개)`);
          prog.warnings.push(`세그먼트 ${skipped}개를 건너뛰었습니다 (서버에 없음).`);
        } else {
          if (v.init) sink.writeInit(v.init.key, v.init.data);
          sink.write(v.data);
          if (plan.live && Date.now() - lastFlush > LIVE_FLUSH_MS) {
            sink.file.flush();
            lastFlush = Date.now();
          }
        }
        prog.done++;
        prog.bump();
      },
    );
  };

  await consumeList(track.segments);

  // 라이브: 플레이리스트를 다시 읽어 새 세그먼트를 이어 받는다
  if (plan.live && track.livePlaylist) {
    let lastSeq = track.segments.length ? track.segments[track.segments.length - 1].seq : -1;
    let failures = 0;
    const waitMs = Math.max(LIVE_POLL_MIN_MS, (track.targetDuration ?? LIVE_DEFAULT_TARGET_SEC) * 1000 * LIVE_POLL_FRACTION);
    while (!run.stopLive && !run.ac.signal.aborted) {
      await sleep(waitMs);
      if (run.stopLive || run.ac.signal.aborted) break;
      try {
        const text = new TextDecoder().decode(await fetchBytes(track.livePlaylist, { ...ctx, onBytes: () => {}, retries: 2 }));
        const media = parseHlsMediaText(text, track.livePlaylist);
        failures = 0;
        const fresh = media.segments.filter((s) => s.seq > lastSeq);
        if (fresh.length) {
          prog.total += fresh.length;
          lastSeq = fresh[fresh.length - 1].seq;
          await consumeList(fresh);
        }
        if (media.endList) break;
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        if (++failures >= 5) {
          prog.warnings.push("라이브 플레이리스트를 더 이상 읽을 수 없어 녹화를 마칩니다.");
          break;
        }
      }
    }
  }
  if (skipped) sink.addWarning(`세그먼트 ${skipped}개를 건너뛰었습니다.`);
}

/** 단일 파일을 받는다: Range를 지원하면 여러 연결로 나눠서, 아니면 연결 하나로 (변환 없음) */
async function downloadFile(plan: JobPlan, url: string, sink: SinkFile, prog: Progress, run: Running) {
  prog.total = 1;
  await downloadHttpFile(url, sink, {
    headers: plan.fetchHeaders,
    credentials: plan.incognito ? "omit" : "include",
    signal: run.ac.signal,
    connections: plan.segmentConcurrency,
    resume: plan.resume,
    onCheckpoint: (cp) => {
      prog.checkpoint = cp;
      prog.bump();
    },
    onBytes: (n) => {
      prog.bytes += n;
      prog.bump();
    },
    onPercent: (p) => {
      prog.filePercent = p;
      prog.bump();
    },
  });
  prog.done = 1;
}

function formatFor(ext: string): "mp4" | "matroska" | "webm" | "ipod" {
  if (ext === "mkv" || ext === "mka") return "matroska";
  if (ext === "webm" || ext === "weba") return "webm";
  if (ext === "m4a") return "ipod";
  return "mp4";
}

async function runJob(plan: JobPlan) {
  const run: Running = { ac: new AbortController(), stopLive: false };
  running.set(plan.jobId, run);
  const prog = new Progress(plan.jobId, plan.live);
  prog.total = plan.tracks.reduce((n, t) => n + t.segments.length, 0);
  prog.flush();
  const temp: SinkFile[] = [];
  if (plan.kind === "http") {
    // 이어받기용 이름(vkr-)이면 지난번 파일을 비우지 않고 연다
    const out = await createSink(plan.outName ?? `vk-${plan.jobId}-out.${plan.ext}`, { keep: !!plan.resume });
    try {
      await downloadFile(plan, plan.tracks[0].segments[0].url, out, prog, run);
      await out.close();
      const blob = out.persistent ? undefined : await out.blob();
      post({ ev: "done", r: { jobId: plan.jobId, opfsName: out.name, ext: plan.ext, size: out.size, warnings: prog.warnings, blob } });
    } catch (e: any) {
      await out.remove().catch(() => {});
      post({ ev: "failed", jobId: plan.jobId, error: e instanceof AbortedError ? CANCELED_ERROR : String(e?.message ?? e) });
    } finally {
      running.delete(plan.jobId);
    }
    return;
  }
  try {
    const sinks: TrackSink[] = [];
    for (let i = 0; i < plan.tracks.length; i++) {
      // 생방송 녹화는 "vkl-"로: 브라우저가 갑자기 꺼져도 다시 켤 때 지우지 않고 복구한다 (recoverJob)
      const f = await createSink(`${plan.live ? "vkl" : "vk"}-${plan.jobId}-t${i}`);
      temp.push(f);
      sinks.push(new TrackSink(f, plan.tracks[i].role));
    }
    await Promise.all(plan.tracks.map((t, i) => downloadTrack(plan, t, sinks[i], prog, run)));
    for (const s of sinks) await s.close();

    prog.state = "muxing";
    prog.flush();
    const warnings = [...prog.warnings];
    const { file: result, ext } = await mergeSinks(plan, sinks, `vk-${plan.jobId}-out.${plan.ext}`, warnings, temp);
    const blob = result.persistent ? undefined : await result.blob();
    post({ ev: "done", r: { jobId: plan.jobId, opfsName: result.name, ext, size: result.size, warnings, blob } });
  } catch (e: any) {
    for (const f of temp) await f.remove().catch(() => {});
    await removeOpfs(`vk-${plan.jobId}-out.${plan.ext}`);
    post({ ev: "failed", jobId: plan.jobId, error: e instanceof AbortedError ? CANCELED_ERROR : String(e?.message ?? e) });
  } finally {
    running.delete(plan.jobId);
  }
}

/** 트랙 파일들을 하나로 합친다. 합친 뒤 트랙 파일은 지운다 (결과가 트랙 파일 그대로면 그것만 남김) */
async function mergeSinks(plan: { ext: string; audioOnly: boolean }, sinks: TrackSink[], outName: string, warnings: string[], temp: SinkFile[]): Promise<{ file: SinkFile; ext: string }> {
  const removeTemp = async (f: SinkFile) => {
    const i = temp.indexOf(f);
    if (i >= 0) temp.splice(i, 1);
    await f.remove().catch(() => {});
  };
  for (const s of sinks) warnings.push(...s.warnings);
  const inputs = sinks.filter((s) => s.file.size > 0).map((s) => ({ file: s.file, role: s.role }));
  if (!inputs.length) throw new Error("받은 데이터가 없습니다.");
  const containers = new Set(sinks.map((s) => s.container));
  let ext = plan.ext;
  // WebM 입력은 MP4로 넣기 어려운 코덱일 수 있어 우선 같은 계열로
  const tryOrder: string[] = [];
  if (containers.has("webm") && !plan.audioOnly) tryOrder.push(ext === "mkv" ? "mkv" : "webm", "mkv");
  else tryOrder.push(ext, ext === "m4a" ? "mka" : "mkv");

  let result: SinkFile | undefined;
  let lastErr: unknown;
  for (const e of [...new Set(tryOrder)]) {
    try {
      result = await remux(inputs, outName.replace(/\.[^.]+$/, `.${e}`), formatFor(e), plan.audioOnly);
      ext = e;
      if (e !== plan.ext) warnings.push(`${plan.ext.toUpperCase()}로 합칠 수 없어 ${e.toUpperCase()}로 저장했습니다.`);
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!result) {
    // 병합에 실패하면 트랙이 하나일 때 원본 조각 그대로라도 넘긴다
    if (inputs.length !== 1) throw lastErr;
    result = inputs[0].file;
    const c = sinks.find((s) => s.file === result)!.container;
    ext = c === "webm" ? "webm" : c === "raw" ? plan.ext : "mp4";
    warnings.push(`최종 병합에 실패해 변환 전 파일을 저장했습니다: ${String((lastErr as any)?.message ?? lastErr)}`);
  }
  for (const s of sinks) {
    if (s.file === result) {
      const i = temp.indexOf(s.file);
      if (i >= 0) temp.splice(i, 1);
    } else await removeTemp(s.file);
  }
  return { file: result, ext };
}


/** fMP4 파일에서 끝까지 온전한 상자(box)까지의 길이. 갑자기 꺼져 마지막 조각이 덜 써졌으면 그 앞에서 자른다 */
function completeLength(f: SinkFile): number {
  if (!f.readAt) return f.size;
  let pos = 0;
  let good = 0;
  while (pos + 8 <= f.size) {
    const h = f.readAt(pos, 16);
    if (h.length < 8) break;
    const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
    let len = dv.getUint32(0);
    const type = String.fromCharCode(h[4], h[5], h[6], h[7]);
    if (len === 1) {
      if (h.length < 16) break;
      len = Number(dv.getBigUint64(8));
    } else if (len === 0) len = f.size - pos;
    if (len < 8 || pos + len > f.size) break;
    pos += len;
    // moof 다음 mdat까지 있어야 한 조각이 온전하다
    if (type !== "moof") good = pos;
  }
  return good;
}

/**
 * 브라우저가 갑자기 꺼진 생방송 녹화를 복구한다: 남은 트랙 파일("vkl-")을 열어 지금까지 녹화한 부분을 하나로 합친다.
 * 결과는 보통 끝난 녹화처럼 done으로 보낸다.
 */
async function recoverJob(jobId: string, roles: TrackSink["role"][], ext: string, audioOnly: boolean) {
  const temp: SinkFile[] = [];
  try {
    const sinks: TrackSink[] = [];
    for (let i = 0; i < roles.length; i++) {
      const f = await createSink(`vkl-${jobId}-t${i}`, { keep: true });
      temp.push(f);
      if (!f.persistent || !f.size || !f.readAt) continue;
      const s = new TrackSink(f, roles[i]);
      s.container = sniff(f.readAt(0, SNIFF_BYTES));
      if (s.container === "fmp4") {
        const n = completeLength(f);
        if (n < f.size) f.truncate(n);
      }
      if (f.size) sinks.push(s);
    }
    for (const s of sinks) await s.close();
    if (!sinks.length) throw new Error("복구할 녹화 내용이 없습니다.");
    const warnings = ["브라우저가 꺼져 녹화가 중간에 끊겼습니다. 그때까지 녹화한 부분을 복구해 저장했습니다."];
    const { file, ext: outExt } = await mergeSinks({ ext, audioOnly }, sinks, `vk-${jobId}-out.${ext}`, warnings, temp);
    post({ ev: "done", r: { jobId, opfsName: file.name, ext: outExt, size: file.size, warnings } });
  } catch (e: any) {
    for (const f of temp) await f.remove().catch(() => {});
    await removeOpfs(`vk-${jobId}-out.${ext}`);
    post({ ev: "failed", jobId, error: `녹화를 복구하지 못했습니다: ${String(e?.message ?? e)}` });
  }
}

post({ ev: "progress", p: { jobId: "__ready__", state: "queued", bytes: 0, segmentsDone: 0, segmentsTotal: 0 } });
