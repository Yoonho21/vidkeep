// 다운로드 엔진 워커: 작업 계획(JobPlan)을 받아 세그먼트를 병렬로 받고, 기록하고, 합친다.
import type { WorkerIn, WorkerOut } from "../shared/messages";
import type { JobPlan, JobState, SegmentRef, TrackPlan } from "../shared/types";
import { parseHlsMediaText } from "../shared/manifest";
import { sleep } from "../shared/util";
import { AbortedError, decryptAes128, fetchBytes, FetchCtx, HttpError, ivBytes } from "./fetcher";
import { downloadHttpFile } from "./http-file";
import { orderedPipeline } from "./pipeline";
import { createSink, removeOpfs, SinkFile } from "./opfs";
import { remux } from "./remux";
import { TrackSink } from "./track-sink";

const post = (m: WorkerOut) => (self as any).postMessage(m);

interface Running {
  ac: AbortController;
  stopLive: boolean;
}
const running = new Map<string, Running>();

self.onmessage = (e: MessageEvent<WorkerIn>) => {
  const m = e.data;
  if (m.cmd === "start") runJob(m.plan);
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
  private timer: any;
  constructor(private jobId: string, private live: boolean) {}
  bump() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 400);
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
    signal: run.ac.signal,
    onBytes: (n) => {
      prog.bytes += n;
      prog.bump();
    },
  };
  const initCache = new Map<string, Promise<Uint8Array>>();
  let skipped = 0;
  const conc = Math.max(1, Math.min(16, plan.segmentConcurrency));
  // 조각이 1~10MB 정도라 미리 받아 두는 양을 32개로 묶어 메모리를 제한한다
  const lookahead = Math.min(32, conc * 3);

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
    const waitMs = Math.max(1000, (track.targetDuration ?? 6) * 500);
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
    signal: run.ac.signal,
    connections: plan.segmentConcurrency,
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
  const sinks: TrackSink[] = [];
  const temp: SinkFile[] = [];
  if (plan.kind === "http") {
    const out = await createSink(`vk-${plan.jobId}-out.${plan.ext}`);
    try {
      await downloadFile(plan, plan.tracks[0].segments[0].url, out, prog, run);
      await out.close();
      const blob = out.persistent ? undefined : await out.blob();
      post({ ev: "done", r: { jobId: plan.jobId, opfsName: out.name, ext: plan.ext, size: out.size, warnings: prog.warnings, blob } });
    } catch (e: any) {
      await out.remove().catch(() => {});
      post({ ev: "failed", jobId: plan.jobId, error: e instanceof AbortedError ? "canceled" : String(e?.message ?? e) });
    } finally {
      running.delete(plan.jobId);
    }
    return;
  }
  try {
    for (let i = 0; i < plan.tracks.length; i++) {
      const f = await createSink(`vk-${plan.jobId}-t${i}`);
      temp.push(f);
      sinks.push(new TrackSink(f, plan.tracks[i].role));
    }
    await Promise.all(plan.tracks.map((t, i) => downloadTrack(plan, t, sinks[i], prog, run)));
    for (const s of sinks) await s.close();
    for (const s of sinks) prog.warnings.push(...s.warnings);
    if (sinks.every((s) => s.file.size === 0)) throw new Error("받은 데이터가 없습니다.");

    prog.state = "muxing";
    prog.flush();

    const inputs = sinks.filter((s) => s.file.size > 0).map((s) => ({ file: s.file, role: s.role }));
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
        result = await remux(inputs, `vk-${plan.jobId}-out.${e}`, formatFor(e), plan.audioOnly);
        ext = e;
        if (e !== plan.ext) prog.warnings.push(`${plan.ext.toUpperCase()}로 합칠 수 없어 ${e.toUpperCase()}로 저장했습니다.`);
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!result) {
      // 병합에 실패하면 트랙이 하나일 때 원본 조각 그대로라도 넘긴다
      if (inputs.length === 1) {
        result = inputs[0].file;
        const c = sinks[0].container;
        ext = c === "webm" ? "webm" : c === "raw" ? plan.ext : "mp4";
        prog.warnings.push(`최종 병합에 실패해 변환 전 파일을 저장했습니다: ${String((lastErr as any)?.message ?? lastErr)}`);
        temp.splice(temp.indexOf(result), 1);
      } else throw lastErr;
    }
    for (const f of temp) if (f !== result) await f.remove();

    const blob = result.persistent ? undefined : await result.blob();
    post({ ev: "done", r: { jobId: plan.jobId, opfsName: result.name, ext, size: result.size, warnings: prog.warnings, blob } });
  } catch (e: any) {
    for (const f of temp) await f.remove().catch(() => {});
    await removeOpfs(`vk-${plan.jobId}-out.${plan.ext}`);
    post({ ev: "failed", jobId: plan.jobId, error: e instanceof AbortedError ? "canceled" : String(e?.message ?? e) });
  } finally {
    running.delete(plan.jobId);
  }
}

post({ ev: "progress", p: { jobId: "__ready__", state: "queued", bytes: 0, segmentsDone: 0, segmentsTotal: 0 } });
