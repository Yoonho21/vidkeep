// 단일 파일(MP4 등) 받기.
//  - 서버가 Range를 지원하면 파일을 여러 조각으로 나눠 동시에 받는다 (연결당 속도 제한을 피함).
//  - 지원하지 않으면 연결 하나로 스트리밍하고, 끊기면 Range로 이어받는다.
//  - 디스크에 확실히 쓴 지점을 onCheckpoint로 알린다. 브라우저를 다시 켠 뒤 resume으로 넘기면 남은 부분만 받는다.
import type { HeaderList, HttpCheckpoint } from "../shared/types";
import { sleep } from "../shared/util";
import { AbortedError, fetchBytes, HttpError } from "./fetcher";
import type { SinkFile } from "./opfs";
import { backoffMs, FILE_RETRY_BASE_MS, FILE_RETRY_MAX_MS, isPermanentHttpError, PIECE_RETRY_WAIT_MS, STALL_MS } from "./limits";

export interface HttpFileOpts {
  headers: HeaderList;
  signal: AbortSignal;
  /** 동시 연결 수 (1이면 나눠 받지 않음) */
  connections: number;
  onBytes: (n: number) => void;
  onPercent: (p: number) => void;
  /** 시크릿 작업은 "omit" (FetchCtx.credentials 참고) */
  credentials?: RequestCredentials;
  /** 지난번에 받아 둔 위치 (sink는 그 파일을 비우지 않고 연 것) */
  resume?: HttpCheckpoint;
  /** 디스크에 확실히 써 둔 지점이 바뀔 때 */
  onCheckpoint?: (cp: HttpCheckpoint) => void;
}

/** 연결 하나로 받을 때 이 크기마다 디스크에 쓰고 지점을 알린다 */
const SEQ_CHECKPOINT_BYTES = 8 * 1024 * 1024;

/** 처음 확인용으로 받는 앞부분 크기 */
const PROBE_BYTES = 256 * 1024;
const PIECE_MIN_BYTES = 512 * 1024;
const PIECE_MAX_BYTES = 8 * 1024 * 1024;

export function pieceSize(remaining: number, connections: number) {
  return Math.min(PIECE_MAX_BYTES, Math.max(PIECE_MIN_BYTES, Math.ceil(remaining / (connections * 4))));
}

function makeHeaders(list: HeaderList, range?: string) {
  const h = new Headers();
  for (const [k, v] of list) {
    try {
      h.set(k, v);
    } catch {
      /* 브라우저가 막는 헤더는 건너뛴다 */
    }
  }
  if (range) h.set("Range", range);
  return h;
}

/** 응답 본문을 정체 감시와 함께 읽어 sink에 이어 쓴다 */
async function pump(res: Response, sink: SinkFile, at: number, ac: AbortController, stallMs: number, onChunk: (n: number) => void) {
  let stall: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(stall);
    stall = setTimeout(() => ac.abort(), stallMs);
  };
  arm();
  try {
    if (!res.body) {
      const b = new Uint8Array(await res.arrayBuffer());
      sink.write(b, at);
      onChunk(b.length);
      return b.length;
    }
    const reader = res.body.getReader();
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arm();
      sink.write(value, at + n);
      n += value.length;
      onChunk(value.length);
    }
    return n;
  } finally {
    clearTimeout(stall);
  }
}

export async function downloadHttpFile(url: string, sink: SinkFile, o: HttpFileOpts): Promise<void> {
  const conns = Math.max(1, Math.min(16, Math.floor(o.connections)));
  const r = o.resume;
  if (r?.mode === "seq") {
    // 앞에서부터 받던 파일: 기록해 둔 지점까지만 믿고 그 뒤를 받는다
    sink.truncate(Math.min(sink.size, r.size));
    return sequential(url, sink, o);
  }
  if (conns > 1 || r?.mode === "parallel") {
    const first = await probe(url, sink, o);
    if (first.kind === "parallel") {
      // 파일 크기가 그대로일 때만 지난번 조각을 믿는다 (사이트가 파일을 바꿨으면 처음부터)
      const prev = r?.mode === "parallel" && r.total === first.total ? r : undefined;
      return parallelRest(url, sink, o, conns, first.total, prev);
    }
    if (first.kind === "done") return;
    // 서버가 Range를 무시했거나 확인에 실패했다: 연결 하나로 받는다
  }
  if (r) sink.truncate(0);
  return sequential(url, sink, o);
}

type ProbeResult = { kind: "parallel"; total: number } | { kind: "done" } | { kind: "sequential" };

/** 앞부분을 Range로 요청해 나눠 받기가 가능한지 본다. 받은 앞부분은 그대로 파일에 쓴다 */
async function probe(url: string, sink: SinkFile, o: HttpFileOpts): Promise<ProbeResult> {
  const ac = new AbortController();
  const sig = AbortSignal.any([o.signal, ac.signal]);
  try {
    const res = await fetch(url, { headers: makeHeaders(o.headers, `bytes=0-${PROBE_BYTES - 1}`), signal: sig, credentials: o.credentials ?? "include", cache: "no-store" });
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      // 416(범위 요청 거부)은 나눠 받기만 안 되는 것이므로 한 연결로 받는다
      if (isPermanentHttpError(res.status) && res.status !== 416) throw new HttpError(res.status, url);
      return { kind: "sequential" };
    }
    const cr = res.headers.get("content-range")?.match(/^bytes\s+0-(\d+)\/(\d+)$/i);
    if (res.status !== 206 || !cr || res.headers.get("content-encoding")) {
      res.body?.cancel().catch(() => {});
      return { kind: "sequential" };
    }
    const total = Number(cr[2]);
    const expect = Number(cr[1]) + 1;
    const got = await pump(res, sink, 0, ac, STALL_MS, (n) => o.onBytes(n));
    if (got !== expect) {
      sink.truncate(0);
      return { kind: "sequential" };
    }
    o.onPercent((got / total) * 100);
    return got >= total ? { kind: "done" } : { kind: "parallel", total };
  } catch (e) {
    if (o.signal.aborted) throw new AbortedError();
    if (e instanceof HttpError) throw e;
    sink.truncate(0);
    return { kind: "sequential" };
  }
}

/** 확인용 앞부분 뒤의 나머지를 조각으로 나눠 동시에 받는다. prev: 지난번에 끝난 조각 (그 조각은 건너뜀) */
async function parallelRest(url: string, sink: SinkFile, o: HttpFileOpts, conns: number, total: number, prev?: Extract<HttpCheckpoint, { mode: "parallel" }>) {
  const start = prev?.start ?? Math.min(PROBE_BYTES, total);
  const size = prev?.piece ?? pieceSize(total - start, conns);
  const pieces: { offset: number; length: number }[] = [];
  for (let off = start; off < total; off += size) pieces.push({ offset: off, length: Math.min(size, total - off) });

  const done = new Set((prev?.done ?? []).filter((i) => i >= 0 && i < pieces.length));
  // 기록상 끝난 조각이 파일에 없으면(파일이 지워짐 등) 처음부터
  const need = Math.max(0, ...[...done].map((i) => pieces[i].offset + pieces[i].length));
  if (sink.size < need) done.clear();
  const checkpoint = () => o.onCheckpoint?.({ mode: "parallel", total, start, piece: size, done: [...done].sort((a, b) => a - b) });
  if (sink.persistent) checkpoint();

  const ac = new AbortController();
  const signal = AbortSignal.any([o.signal, ac.signal]);
  let written = start + [...done].reduce((n, i) => n + pieces[i].length, 0);
  o.onPercent((written / total) * 100);
  const todo = pieces.map((_, i) => i).filter((i) => !done.has(i));
  let nextPiece = 0;
  const worker = async () => {
    while (nextPiece < todo.length) {
      const idx = todo[nextPiece++];
      const p = pieces[idx];
      let data: Uint8Array | undefined;
      for (let attempt = 0; ; attempt++) {
        data = await fetchBytes(url, { headers: o.headers, signal, onBytes: o.onBytes, credentials: o.credentials }, p);
        if (data.length === p.length) break;
        if (attempt >= 2) throw new Error(`조각 크기가 맞지 않습니다 (${data.length}/${p.length})`);
        await sleep(PIECE_RETRY_WAIT_MS);
      }
      sink.write(data, p.offset);
      if (sink.persistent) {
        sink.flush();
        done.add(idx);
        checkpoint();
      }
      written += p.length;
      o.onPercent((written / total) * 100);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(conns, todo.length)) }, worker));
  } catch (e) {
    ac.abort();
    if (o.signal.aborted) throw new AbortedError();
    throw e;
  }
  if (sink.size !== total) throw new Error(`받은 크기가 맞지 않습니다 (${sink.size}/${total})`);
}

/** 연결 하나로 스트리밍. 끊기면 Range로 이어받는다 */
async function sequential(url: string, sink: SinkFile, o: HttpFileOpts) {
  let total: number | undefined;
  let failures = 0;
  for (;;) {
    if (o.signal.aborted) throw new AbortedError();
    const ac = new AbortController();
    const signal = AbortSignal.any([o.signal, ac.signal]);
    try {
      const res = await fetch(url, { headers: makeHeaders(o.headers, sink.size > 0 ? `bytes=${sink.size}-` : undefined), signal, credentials: o.credentials ?? "include", cache: "no-store" });
      if (!res.ok) throw new HttpError(res.status, url);
      // 서버가 이어받기(Range)를 무시하고 처음부터 보내면 받아 둔 것을 비우고 처음부터 쓴다
      if (sink.size > 0 && res.status !== 206) sink.truncate(0);
      const cr = res.headers.get("content-range")?.match(/\/(\d+)$/);
      total = cr ? Number(cr[1]) : total ?? (Number(res.headers.get("content-length")) || undefined);
      let lastCp = sink.size;
      await pump(res, sink, sink.size, ac, STALL_MS, (n) => {
        o.onBytes(n);
        if (total) o.onPercent((sink.size / total) * 100);
        if (sink.persistent && sink.size - lastCp >= SEQ_CHECKPOINT_BYTES) {
          sink.flush();
          lastCp = sink.size;
          o.onCheckpoint?.({ mode: "seq", size: sink.size, total });
        }
      });
      if (total && sink.size < total) throw new Error("연결이 중간에 끊겼습니다");
      return;
    } catch (e: any) {
      if (o.signal.aborted) throw new AbortedError();
      if (e instanceof HttpError && isPermanentHttpError(e.status)) throw e;
      if (++failures > 5) throw e;
      await sleep(backoffMs(failures, FILE_RETRY_BASE_MS, FILE_RETRY_MAX_MS));
    }
  }
}
