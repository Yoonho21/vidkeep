// 다운로드 작업: 바깥(백그라운드 index, 대기열, AI)에서 쓰는 것만 내보낸다.
//  lifecycle       작업 상태와 차례 (실행기 종류를 모른다)
//  engine-runner   브라우저 안에서 받기 (HLS/DASH/단일 파일, 다운로드 엔진)
//  ytdlp-runner    컴패니언 yt-dlp로 받기 (개인용)
//  browser-download 브라우저 다운로드로 디스크에 쓰기
//  mp3             후처리: MP3로 바꾸기 (개인용)
import { installBrowserDownloads } from "./browser-download";
import { engineRunner, installEngineRunner } from "./engine-runner";
import { registerPostProcessor, registerRunner } from "./lifecycle";
import { mp3PostProcessor } from "./mp3-postprocessor";
import { installYtdlpRunner, ytdlpRunner } from "./ytdlp-runner";

export {
  ALREADY_RECORDING,
  assertDownloadable,
  cancelJob,
  clearFinished,
  enqueue,
  markInterrupted,
  pickMedia,
  pump,
  purgePrivate,
  recordingOf,
  removeJob,
  retryJob,
  stopLive,
  suggestSave,
} from "./lifecycle";
export type { EnqueueOptions } from "./lifecycle";
export { recoverRecordings } from "./engine-runner";
export { reattachRecordings } from "./ytdlp-runner";

/** 실행기·후처리 등록과 이벤트 연결. 서비스 워커가 깨어날 때마다 최상위에서 한 번 부른다 */
export function installJobs() {
  // 먼저 등록한 실행기가 먼저 작업을 고른다: yt-dlp 항목 → 나머지는 브라우저 엔진
  if (__PERSONAL__) {
    registerRunner(ytdlpRunner);
    registerPostProcessor(mp3PostProcessor);
    installYtdlpRunner();
  }
  registerRunner(engineRunner);
  installEngineRunner();
  installBrowserDownloads();
}
