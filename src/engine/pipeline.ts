// 순서가 있는 조각 목록을 병렬로 받아 순서대로 넘긴다.
//  - concurrency: 동시에 여는 연결 수
//  - lookahead: 순서상 앞으로 미리 받아 둘 최대 조각 수 (concurrency 이상).
//    느린 조각 하나가 맨 앞을 붙잡아도 나머지 연결은 뒤쪽 조각을 계속 받는다.
//  - hedge: 맨 앞 조각이 유난히 오래 걸리면 같은 조각을 한 번 더 요청하고 먼저 끝난 쪽을 쓴다.
import { HEDGE_FIRST_MS, HEDGE_MEDIAN_FACTOR, HEDGE_MIN_MS } from "./limits";

export interface PipelineOpts {
  concurrency: number;
  lookahead?: number;
  hedge?: boolean;
  /** 지금까지의 조각 소요 시간 중앙값(ms)을 받아, 맨 앞 조각을 다시 요청할 기준 시간(ms)을 돌려준다 */
  hedgeAfterMs?: (medianMs: number | undefined) => number;
}

export const defaultHedgeAfter = (median: number | undefined) => (median === undefined ? HEDGE_FIRST_MS : Math.max(HEDGE_MIN_MS, median * HEDGE_MEDIAN_FACTOR));

interface Slot<T> {
  promise: Promise<T>;
  started: number;
  acs: AbortController[];
  attempts: number;
  failures: number;
  hedged: boolean;
  done: boolean;
  run: () => void;
}

export async function orderedPipeline<T>(
  count: number,
  opts: PipelineOpts,
  produce: (i: number, signal: AbortSignal) => Promise<T>,
  consume: (i: number, v: T) => void | Promise<void>,
) {
  const conc = Math.max(1, Math.floor(opts.concurrency));
  const ahead = Math.max(conc, Math.floor(opts.lookahead ?? conc));
  const hedgeAfter = opts.hedgeAfterMs ?? defaultHedgeAfter;
  const slots = new Map<number, Slot<T>>();
  const durations: number[] = [];
  let next = 0;
  let cur = 0;
  let active = 0;
  let stopped = false;

  const median = () => {
    if (!durations.length) return undefined;
    const s = [...durations].sort((a, b) => a - b);
    return s[s.length >> 1];
  };

  const launch = (i: number) => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((a, b) => {
      resolve = a;
      reject = b;
    });
    promise.catch(() => {});
    const slot: Slot<T> = {
      promise,
      started: Date.now(),
      acs: [],
      attempts: 0,
      failures: 0,
      hedged: false,
      done: false,
      run: () => {
        const ac = new AbortController();
        slot.acs.push(ac);
        slot.attempts++;
        active++;
        let p: Promise<T>;
        try {
          p = produce(i, ac.signal);
        } catch (e) {
          p = Promise.reject(e);
        }
        p.then(
          (v) => {
            if (slot.done) return;
            slot.done = true;
            durations.push(Date.now() - slot.started);
            if (durations.length > 20) durations.shift();
            for (const o of slot.acs) if (o !== ac) o.abort();
            resolve(v);
          },
          (e) => {
            if (slot.done) return;
            // 다른 시도가 아직 진행 중이면 그 결과를 기다린다
            if (++slot.failures >= slot.attempts) {
              slot.done = true;
              reject(e);
            }
          },
        ).finally(() => {
          active--;
          if (!stopped) fill();
        });
      },
    };
    slots.set(i, slot);
    slot.run();
  };

  const fill = () => {
    while (!stopped && active < conc && next < count && next < cur + ahead) launch(next++);
  };

  /** 맨 앞 조각을 기다리되, 기준 시간을 넘기면 한 번 더 요청한다 */
  const waitHead = async (slot: Slot<T>) => {
    while (opts.hedge && !slot.done && !slot.hedged) {
      const wait = hedgeAfter(median()) - (Date.now() - slot.started);
      if (wait <= 0) {
        slot.hedged = true;
        slot.run();
        break;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finished = await Promise.race([
        slot.promise.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((r) => (timer = setTimeout(() => r(false), wait))),
      ]);
      clearTimeout(timer);
      if (finished) break;
    }
    return slot.promise;
  };

  try {
    for (cur = 0; cur < count; cur++) {
      fill();
      // 끝난 요청의 정리(active 감소)가 아직 안 돌았으면 맨 앞 조각이 시작되지 않았을 수 있다
      if (!slots.has(cur)) launch(next++);
      const slot = slots.get(cur)!;
      const v = await waitHead(slot);
      slots.delete(cur);
      await consume(cur, v);
    }
  } finally {
    // 오류로 멈추면 남은 요청도 바로 끊는다
    stopped = true;
    for (const s of slots.values()) for (const ac of s.acs) ac.abort();
  }
}
