// 작업 실행기(JobRunner)와 후처리(PostProcessor)의 약속.
// 작업 관리(lifecycle.ts)는 이 약속에만 기대고, 실제로 받는 방법(엔진, 브라우저 다운로드, 컴패니언 yt-dlp)은 모른다.
// 새 받기 방법은 실행기를 하나 더 만들어 등록하면 되고, 작업 관리 코드는 고치지 않는다.
import type { JobState, Variant } from "../../shared/types";
import type { JobInternal } from "../store";

export interface JobRunner {
  /** 기록·오류 메시지용 이름 */
  readonly name: string;
  /** 이 작업을 맡는가 (먼저 등록한 실행기부터 묻는다) */
  handles(j: JobInternal): boolean;
  /** 받기 시작. 끝나면 completeJob, 실패하면 fail을 부르거나 예외를 던진다 */
  start(j: JobInternal, v: Variant): Promise<void>;
  /** 진행 중인 받기를 멈춘다. prev: 취소 직전 상태 */
  cancel(j: JobInternal, prev: JobState): Promise<void>;
  /** 생방송 녹화를 끝내고 그때까지 받은 것을 저장한다 */
  stopLive(j: JobInternal): Promise<void>;
  /** 실패했을 때 다른 방법으로 넘겼으면 true (예: yt-dlp 녹화 → 브라우저 녹화) */
  fallback?(j: JobInternal, error: string): boolean;
  /** 브라우저를 다시 켠 뒤 남은, 받다 만 임시 파일을 버린다 */
  discardPartial?(j: JobInternal): void;
  /** 브라우저와 따로 돌아 브라우저를 다시 켜도 계속되는 작업인가 */
  runsOutsideBrowser?(j: JobInternal): boolean;
}

/** 받기가 끝난 뒤, 완료로 표시하기 전에 하는 일 (예: MP3로 바꾸기) */
export interface PostProcessor {
  readonly name: string;
  applies(j: JobInternal): boolean;
  /** 실패해도 작업은 완료된다: 던진 오류는 경고로 남는다 */
  run(j: JobInternal): Promise<void>;
}
