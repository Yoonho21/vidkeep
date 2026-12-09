// 브라우저 안에서 받는 실행기: HLS/DASH는 다운로드 엔진이 조각을 받아 합치고,
// 단일 파일은 엔진(여러 연결로 나눠 받기) 또는 브라우저 다운로드가 받는다.
// 엔진이 끝낸 결과는 고른 위치(컴패니언) 또는 브라우저 다운로드로 저장한다.
import type { EngineEvent } from "../../shared/messages";
import type { DetectedMedia, Variant } from "../../shared/types";
import { FINAL_STATES } from "../../shared/types";
import { api, splitHeaders } from "../../shared/util";
import { engineCall, onEngineEvent } from "../engine-client";
import { addHeaderRules, hostsOf, removeHeaderRules } from "../headers";
import { writeToTarget } from "../save-target";
import { changed, JobInternal, state } from "../store";
import { downloadToDisk, resumeBrowserFile, startBrowserFile } from "./browser-download";
import { completeJob, fail, onJobFinished } from "./lifecycle";
import { refreshTitle } from "./naming";
import { allUrls, planTracks, singleFilePlan, tracksPlan } from "./plan";
import { resetSpeed, trackSpeed } from "./progress";
import type { JobRunner } from "./runner";

/** 엔진 진행 보고가 이보다 촘촘하면 속도 계산에 쓰지 않는다 */
const ENGINE_SPEED_MIN_SEC = 0.5;

/** 엔진이 만든 임시 파일과 blob: URL을 놓아준다 */
function releaseEngine(j: JobInternal) {
  if (!j.opfsName) return;
  engineCall({ cmd: "release", jobId: j.jobId, opfsName: j.opfsName, blobUrl: j.blobUrl }).catch(() => {});
  j.opfsName = undefined;
  j.blobUrl = undefined;
}

/**
 * 단일 파일은 기본으로 엔진이 받는다: 여러 연결로 나눠 받아 연결당 속도 제한을 피하고, Referer·Cookie도 재현된다.
 * 동시 조각 수를 1로 두면 예전처럼 브라우저 다운로드를 쓴다 (헤더 규칙이 필요 없고 위치를 미리 고르지 않은 경우만).
 * 저장 위치를 미리 골랐으면(개인용) 브라우저 다운로드를 쓰지 않는다: 브라우저의 "저장 위치 확인" 설정이
 * 켜져 있으면 saveAs:false여도 저장 창이 한 번 더 뜨기 때문. 엔진이 받은 뒤 컴패니언이 고른 위치에 쓴다.
 * 시크릿 작업도 브라우저 다운로드를 쓰지 않는다: 브라우저 다운로드는 일반 프로필 쿠키를 붙이고, 받은 파일에 원본 주소를 기록한다.
 */
function useBrowserDownload(j: JobInternal, rule: [string, string][]) {
  return state.settings.segmentConcurrency <= 1 && !rule.length && !(__PERSONAL__ && j.targetPath) && !j.incognito;
}

async function startSingleFile(j: JobInternal, m: DetectedMedia, url: string, ext: string) {
  const { rule, fetch: fetchHeaders } = splitHeaders(m.headers);
  await addHeaderRules(j.jobId, hostsOf([m.url, url]), rule, m.url);
  const plan = singleFilePlan(j, url, ext, fetchHeaders);
  if (!plan.resume) j.checkpoint = undefined;
  j.resuming = undefined;
  j.state = "downloading";
  resetSpeed(j);
  changed();
  await engineCall({ cmd: "start", plan });
}

async function start(j: JobInternal, v: Variant) {
  const m = j.src!;
  const { rule, fetch: fetchHeaders } = splitHeaders(m.headers);
  // 브라우저 다운로드로 받던 단일 파일: 브라우저의 이어받기를 먼저 시도한다 (안 되면 아래에서 새로 받음)
  if (j.resuming && !j.resumeName && j.downloadId != null && m.kind === "http") {
    j.resuming = undefined;
    if (await resumeBrowserFile(j)) return;
  }

  if (m.kind === "http") {
    // 화질별로 주소가 다른 파일(네이버 영상 등)은 고른 화질의 주소를 받는다
    const fileUrl = v?.video && /^https?:/i.test(v.video) ? v.video : m.url;
    if (useBrowserDownload(j, rule)) return startBrowserFile(j, m, rule, fileUrl);
    return startSingleFile(j, m, fileUrl, m.ext || "mp4");
  }

  const choice = await planTracks(j, m, v);
  if ("wholeFile" in choice) return startSingleFile(j, m, choice.wholeFile.url, choice.wholeFile.ext);
  const { tracks } = choice;
  if (!tracks.length) throw new Error("받을 트랙이 없습니다.");
  if ((j.state as string) === "canceled") return;

  await addHeaderRules(j.jobId, hostsOf([m.url, ...allUrls(tracks)]), rule, m.url);
  const plan = tracksPlan(j, m, tracks, fetchHeaders);
  j.live = plan.live;
  if (plan.live) {
    j.startedAt = Date.now();
    // 녹화 중에 브라우저가 갑자기 꺼지면 다시 켤 때 이 정보로 복구한다 (시크릿 창은 디스크에 남기지 않음)
    if (!j.incognito) j.recoverPlan = { roles: tracks.map((t) => t.role), ext: plan.ext, audioOnly: plan.audioOnly };
  }
  j.segmentsTotal = tracks.reduce((n, t) => n + t.segments.length, 0);
  j.state = "downloading";
  j.lastTick = Date.now();
  changed();
  await engineCall({ cmd: "start", plan });
}

export const engineRunner: JobRunner = {
  name: "브라우저 엔진",
  handles: (j) => j.kind !== "youtube",
  start,
  async cancel(j, prev) {
    if (j.downloadId != null && (prev === "saving" || prev === "downloading")) {
      // 브라우저가 직접 받는 중이거나, 결과를 저장하는 중
      await api.downloads.cancel(j.downloadId).catch(() => {});
    } else if (prev === "downloading" || prev === "muxing") {
      await engineCall({ cmd: "cancel", jobId: j.jobId }).catch(() => {});
    }
  },
  async stopLive(j) {
    await engineCall({ cmd: "stopLive", jobId: j.jobId });
  },
  discardPartial(j) {
    if (!j.resumeName) return;
    engineCall({ cmd: "release", jobId: j.jobId, opfsName: j.resumeName }).catch(() => {});
    j.resumeName = j.checkpoint = undefined;
  },
};

// ---------- 엔진 이벤트 ----------
async function onEngine(e: EngineEvent) {
  if (e.ev === "progress") {
    const j = state.jobs.get(e.p.jobId);
    if (!j || FINAL_STATES.has(j.state)) return;
    trackSpeed(j, e.p.bytes, ENGINE_SPEED_MIN_SEC);
    j.bytes = e.p.bytes;
    j.segmentsDone = e.p.segmentsDone;
    j.segmentsTotal = e.p.segmentsTotal;
    j.percent = e.p.percent;
    if (e.p.state === "muxing") j.state = "muxing";
    if (e.p.warnings) j.warnings = [...new Set(e.p.warnings)];
    if (e.p.checkpoint) j.checkpoint = e.p.checkpoint;
    changed();
    return;
  }
  if (e.ev === "failed") {
    const j = state.jobs.get(e.jobId);
    if (j) fail(j, e.error);
    return;
  }
  const j = state.jobs.get(e.r.jobId);
  if (!j) {
    if (e.r.opfsName) engineCall({ cmd: "release", jobId: e.r.jobId, opfsName: e.r.opfsName, blobUrl: e.blobUrl }).catch(() => {});
    return;
  }
  removeHeaderRules(j.jobId);
  j.state = "saving";
  j.opfsName = e.r.opfsName;
  j.blobUrl = e.blobUrl;
  j.ext = e.r.ext;
  j.bytes = e.r.size;
  if (e.r.warnings.length) j.warnings = [...new Set(e.r.warnings)];
  changed();
  if (__PERSONAL__ && j.targetPath) {
    // 고른 위치에 컴패니언이 직접 쓴다 (브라우저 저장 창이 다시 뜨지 않음)
    refreshTitle(j);
    const r = await writeToTarget(j, e.r.opfsName, e.blobUrl, e.r.ext, e.r.size);
    if (r === "done") return completeJob(j);
    if (r === "canceled") return releaseEngine(j);
    // 컴패니언이 이 명령을 모르는 옛 버전이면 예전 방식(브라우저 다운로드 → 옮기기)으로 저장
  }
  try {
    await downloadToDisk(j, e.blobUrl, e.r.ext);
  } catch (err) {
    fail(j, `파일 저장 실패: ${String((err as any)?.message ?? err)}`);
  }
}

/** 브라우저가 갑자기 꺼져 끊긴 브라우저 녹화: 엔진에 남은 녹화 파일을 합쳐 저장하게 한다 (결과는 보통 완료처럼 온다) */
export function recoverRecordings() {
  for (const j of state.jobs.values()) {
    if (!j.recovering || !j.recoverPlan || FINAL_STATES.has(j.state)) continue;
    const { roles, ext, audioOnly } = j.recoverPlan;
    engineCall({ cmd: "recover", jobId: j.jobId, roles, ext, audioOnly }).catch((e) => fail(j, `녹화를 복구하지 못했습니다: ${String(e?.message ?? e)}`));
  }
}

export function installEngineRunner() {
  onEngineEvent((e) => {
    onEngine(e).catch((err) => console.error("[VidKeep] 엔진 이벤트 처리 실패", err));
  });
  // 끝난 작업: 엔진 임시 파일과 헤더 규칙을 정리한다
  onJobFinished((j) => {
    releaseEngine(j);
    removeHeaderRules(j.jobId);
  });
}
