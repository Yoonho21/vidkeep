// 상태 저장 시점 정하기: 짧은 간격으로 몰려오는 변화를 묶되, 오래 미루지는 않는다.
// 뒤쪽 디바운스만 쓰면 변화가 디바운스 간격보다 자주 오는 동안(여러 작업을 함께 받는 동안) 저장이 한 번도 일어나지 않는다.

export interface SaveSchedulerOptions {
  /** 마지막 변화 뒤 이만큼 조용하면 저장한다 */
  debounceMs: number;
  /** 첫 변화 뒤 이 시간이 지나면 변화가 계속 와도 저장한다 */
  maxWaitMs: number;
  /** 시험용 시계·타이머 */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/** 변화가 있을 때 request()를 부른다. save는 debounceMs 동안 조용하거나 첫 변화 뒤 maxWaitMs가 지나면 한 번 불린다 */
export function createSaveScheduler(save: () => void, o: SaveSchedulerOptions) {
  const now = o.now ?? Date.now;
  const setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let timer: unknown;
  /** 아직 저장하지 않은 첫 변화의 시각 */
  let firstAt: number | undefined;

  const fire = () => {
    timer = undefined;
    firstAt = undefined;
    save();
  };

  return {
    request() {
      const t = now();
      firstAt ??= t;
      if (timer !== undefined) clearTimer(timer);
      const wait = Math.max(0, Math.min(o.debounceMs, firstAt + o.maxWaitMs - t));
      timer = setTimer(fire, wait);
    },
  };
}
