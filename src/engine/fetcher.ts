// 세그먼트 내려받기: 재시도, 정체 타임아웃, AES-128 복호화
import type { ByteRange, HeaderList } from "../shared/types";
import { sleep } from "../shared/util";
import { backoffMs, isPermanentHttpError, SEGMENT_RETRY_BASE_MS, SEGMENT_RETRY_MAX_MS, STALL_MS } from "./limits";

export class HttpError extends Error {
  constructor(public status: number, url: string) {
    super(`HTTP ${status}: ${shortUrl(url)}`);
  }
}
export class AbortedError extends Error {
  constructor() {
    super("사용자가 취소했습니다.");
  }
}

function shortUrl(u: string) {
  try {
    const x = new URL(u);
    return x.host + x.pathname.slice(-60);
  } catch {
    return u.slice(0, 80);
  }
}

export interface FetchCtx {
  headers: HeaderList;
  signal: AbortSignal;
  onBytes: (n: number) => void;
  retries?: number;
  stallMs?: number;
  /** 기본 "include". 시크릿 작업은 "omit": 확장은 일반 프로필로 요청하므로 일반 창의 쿠키가 붙거나 저장되지 않게 한다
   *  (시크릿 탭에서 잡은 Cookie는 헤더 규칙(DNR/webRequest)이 따로 붙인다) */
  credentials?: RequestCredentials;
}

export async function fetchBytes(url: string, ctx: FetchCtx, range?: ByteRange): Promise<Uint8Array> {
  const retries = ctx.retries ?? 5;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (ctx.signal.aborted) throw new AbortedError();
    try {
      return await fetchOnce(url, ctx, range);
    } catch (e) {
      if (ctx.signal.aborted) throw new AbortedError();
      lastErr = e;
      // 4xx(408·429 제외)는 다시 시도해도 소용없다
      if (e instanceof HttpError && isPermanentHttpError(e.status)) throw e;
      await sleep(backoffMs(attempt, SEGMENT_RETRY_BASE_MS, SEGMENT_RETRY_MAX_MS));
    }
  }
  throw lastErr;
}

async function fetchOnce(url: string, ctx: FetchCtx, range?: ByteRange): Promise<Uint8Array> {
  const h = new Headers();
  for (const [k, v] of ctx.headers) {
    try {
      h.set(k, v);
    } catch {
      /* 브라우저가 막는 헤더는 건너뛴다 */
    }
  }
  if (range) h.set("Range", `bytes=${range.offset}-${range.offset + range.length - 1}`);
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  ctx.signal.addEventListener("abort", onAbort);
  const stallMs = ctx.stallMs ?? STALL_MS;
  let timer = setTimeout(() => ac.abort(), stallMs);
  const bump = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ac.abort(), stallMs);
  };
  try {
    const res = await fetch(url, { headers: h, signal: ac.signal, credentials: ctx.credentials ?? "include", cache: "no-store" });
    if (!res.ok) throw new HttpError(res.status, url);
    if (!res.body) return new Uint8Array(await res.arrayBuffer());
    const len = Number(res.headers.get("content-length") || 0);
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bump();
      parts.push(value);
      total += value.length;
      ctx.onBytes(value.length);
    }
    if (len && total < len && !res.headers.get("content-encoding")) throw new Error(`응답이 중간에 끊겼습니다 (${total}/${len})`);
    let data: Uint8Array;
    if (parts.length === 1) data = parts[0];
    else {
      data = new Uint8Array(total);
      let o = 0;
      for (const p of parts) {
        data.set(p, o);
        o += p.length;
      }
    }
    // 서버가 Range를 무시하고 전체를 보낸 경우 직접 잘라낸다
    if (range && res.status === 200 && data.length > range.length) data = data.subarray(range.offset, range.offset + range.length);
    return data;
  } catch (e: any) {
    if (ctx.signal.aborted) throw new AbortedError();
    if (e?.name === "AbortError") throw new Error(`응답이 ${stallMs / 1000}초 동안 멈췄습니다`);
    throw e;
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);
  }
}

/** HLS AES-128: IV가 없으면 미디어 시퀀스 번호(빅엔디언 128비트)를 쓴다 */
export function ivBytes(iv: number[] | undefined, seq: number): Uint8Array {
  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  if (iv && iv.length === 4) iv.forEach((w, i) => dv.setUint32(i * 4, w >>> 0));
  else {
    dv.setUint32(8, Math.floor(seq / 2 ** 32));
    dv.setUint32(12, seq >>> 0);
  }
  return out;
}

const keyCache = new Map<string, Promise<CryptoKey>>();
export async function decryptAes128(data: Uint8Array, keyUrl: string, iv: Uint8Array, ctx: FetchCtx): Promise<Uint8Array> {
  let kp = keyCache.get(keyUrl);
  if (!kp) {
    kp = (async () => {
      const raw = await fetchBytes(keyUrl, { ...ctx, onBytes: () => {} });
      if (raw.length !== 16) throw new Error(`AES-128 키 길이가 16바이트가 아닙니다 (${raw.length})`);
      return crypto.subtle.importKey("raw", raw, { name: "AES-CBC" }, false, ["decrypt"]);
    })();
    keyCache.set(keyUrl, kp);
    kp.catch(() => keyCache.delete(keyUrl));
  }
  const key = await kp;
  const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, key, data);
  return new Uint8Array(plain);
}
