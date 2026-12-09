// 컴패니언(네이티브 메시징 호스트 com.vidkeep.ytdlp)과의 연결. 개인용 빌드에서만 쓰인다.
import { api } from "../shared/util";

export const COMPANION_NAME = "com.vidkeep.ytdlp";
/** 사람이 기다리거나 오래 걸리는 컴패니언 명령(저장 창, MP3 변환)의 제한 시간 */
export const COMPANION_LONG_TIMEOUT_MS = 30 * 60_000;
/** 보통 컴패니언 명령의 제한 시간 */
const COMPANION_TIMEOUT_MS = 120_000;
export const COMPANION_MISSING = "컴패니언이 설치되어 있지 않습니다. VidKeep 압축 파일의 설치.cmd를 실행한 뒤 브라우저를 완전히 껐다 켜세요.";

/** 컴패니언(host.mjs)이 먼저 보내는 이벤트. disconnected는 연결이 끊겼을 때 이 모듈이 만든다 */
export type CompanionEvent =
  | { ev: "disconnected"; error: string }
  | { ev: "progress"; jobId: string; bytes?: number; total?: number; speed?: number; phase?: number }
  | { ev: "done"; jobId: string; path: string; size?: number; warning?: string }
  | { ev: "failed"; jobId: string; error: string }
  | { ev: "mcp"; rid: number; op: string; args?: unknown };

type Waiter = { resolve: (v: any) => void; reject: (e: Error) => void; timer: any };
let port: any;
let nid = 1;
const waiters = new Map<number, Waiter>();
const listeners = new Set<(e: CompanionEvent) => void>();

function friendly(msg: string): string {
  if (/not found|not exist|no such native|specified native messaging host|forbidden/i.test(msg)) return COMPANION_MISSING;
  return msg;
}

function connect() {
  if (port) return port;
  const p = (api.runtime as any).connectNative(COMPANION_NAME);
  port = p;
  p.onMessage.addListener((m: any) => {
    if (m && m.id != null && waiters.has(m.id)) {
      const w = waiters.get(m.id)!;
      waiters.delete(m.id);
      clearTimeout(w.timer);
      if (m.ok) w.resolve(m.result);
      else w.reject(new Error(m.error || "컴패니언 오류"));
    } else if (m && m.ev) {
      for (const l of listeners) l(m);
    }
  });
  p.onDisconnect.addListener((dp: any) => {
    const raw = dp?.error?.message || (api.runtime as any).lastError?.message || "컴패니언 연결이 끊어졌습니다.";
    const msg = friendly(raw);
    if (port === p) port = undefined;
    for (const [, w] of waiters) {
      clearTimeout(w.timer);
      w.reject(new Error(msg));
    }
    waiters.clear();
    for (const l of listeners) l({ ev: "disconnected", error: msg });
  });
  return p;
}

export function companionCall<T = any>(cmd: string, extra: Record<string, unknown> = {}, timeoutMs = COMPANION_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let p: any;
    try {
      p = connect();
    } catch (e: any) {
      reject(new Error(friendly(String(e?.message ?? e))));
      return;
    }
    const id = nid++;
    const timer = setTimeout(() => {
      waiters.delete(id);
      reject(new Error("컴패니언 응답 시간이 초과되었습니다."));
    }, timeoutMs);
    waiters.set(id, { resolve, reject, timer });
    try {
      p.postMessage({ id, cmd, ...extra });
    } catch (e: any) {
      clearTimeout(timer);
      waiters.delete(id);
      reject(new Error(friendly(String(e?.message ?? e))));
    }
  });
}

export function onCompanionEvent(fn: (e: CompanionEvent) => void) {
  listeners.add(fn);
}
