// 받는 속도 계산 (지수 이동 평균)
import type { JobInternal } from "../store";

/** 새 측정값의 비중. 낮을수록 표시 속도가 덜 흔들린다 */
const SPEED_SMOOTHING = 0.3;

/**
 * 받은 바이트로 속도를 고친다. minIntervalSec보다 짧은 간격의 보고는 속도 계산에 쓰지 않는다
 * (조각이 잘게 오면 순간 속도가 튀므로).
 */
export function trackSpeed(j: JobInternal, bytes: number, minIntervalSec = 0) {
  const now = Date.now();
  const dt = (now - (j.lastTick ?? now)) / 1000;
  if (dt <= 0 || dt < minIntervalSec) return;
  const inst = (bytes - (j.lastBytes ?? 0)) / dt;
  j.speed = j.speed ? j.speed * (1 - SPEED_SMOOTHING) + inst * SPEED_SMOOTHING : inst;
  j.lastTick = now;
  j.lastBytes = bytes;
}

/** 받기를 새로 시작할 때 속도 계산 기준을 되돌린다 */
export function resetSpeed(j: JobInternal, bytes = 0) {
  j.lastTick = Date.now();
  j.lastBytes = bytes;
}
