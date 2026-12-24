// 브라우저 다운로드(chrome.downloads)로 파일을 디스크에 쓰는 통로.
//  - 단일 파일을 브라우저가 직접 받을 때 (이어받기·쿠키 처리를 브라우저가 맡음)
//  - 엔진이 받은 결과(blob: URL)를 저장할 때
// 진행 상황을 1초마다 읽고, 끝나면 작업 관리에 알린다.
import type { DetectedMedia } from "../../shared/types";
import { CANCELED_ERROR, FINAL_STATES } from "../../shared/types";
import { api, joinPath } from "../../shared/util";
import { addHeaderRules, hostsOf } from "../headers";
import { moveToTarget } from "../save-target";
import { changed, JobInternal, state } from "../store";
import { completeJob, fail, onJobFinished, onJobRemoved } from "./lifecycle";
import { refreshTitle } from "./naming";
import { resetSpeed, trackSpeed } from "./progress";

/** 받는 중인 브라우저 다운로드의 진행 상황을 읽는 간격 */
const POLL_INTERVAL_MS = 1000;
/** chrome.downloads가 사용자가 취소한 다운로드에 주는 중단 사유 */
const USER_CANCELED = "USER_CANCELED";

export async function findDownload(id: number): Promise<chrome.downloads.DownloadItem | undefined> {
  const [d] = await api.downloads.search({ id }).catch(() => [] as chrome.downloads.DownloadItem[]);
  return d;
}

/** 위치를 이미 골랐거나(저장 창), 대기열로 한꺼번에 받거나, AI가 시작한 작업은 브라우저 저장 창을 띄우지 않는다 */
function noPrompt(j: JobInternal) {
  return !!(j.targetPath || j.uniqueTarget || j.byAi);
}

/**
 * 시크릿 창 작업의 브라우저 다운로드.
 * Firefox: 사생활 보호 세션의 다운로드로 받는다 (일반 창 다운로드 목록에 남지 않음).
 * Chrome은 확장이 받는 파일이 늘 일반 프로필 다운로드 기록에 들어가므로, 끝나면 기록을 지운다 (forgetBrowserDownload).
 */
function privateDownload(j: JobInternal): object {
  return __BROWSER__ === "firefox" && j.incognito ? { incognito: true } : {};
}

/** url을 작업의 파일 이름으로 브라우저 다운로드에 넘긴다 */
export async function downloadToDisk(j: JobInternal, url: string, ext: string) {
  refreshTitle(j);
  const filename = joinPath(state.settings.subfolder, `${j.filename}.${ext}`);
  j.downloadId = await api.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: noPrompt(j) ? false : state.settings.saveAs, ...privateDownload(j) });
  changed();
  ensurePolling();
}

/** 단일 파일을 브라우저가 직접 받는다 */
export async function startBrowserFile(j: JobInternal, m: DetectedMedia, rule: [string, string][], url = m.url) {
  await addHeaderRules(j.jobId, hostsOf([url]), rule, m.url);
  await downloadToDisk(j, url, m.ext || "mp4");
  j.state = "downloading";
  resetSpeed(j);
  changed();
}

/** 브라우저를 다시 켠 뒤: 브라우저가 받다 만 다운로드를 이어받는다. 이어받았으면 true */
export async function resumeBrowserFile(j: JobInternal): Promise<boolean> {
  const id = j.downloadId!;
  const ok = await api.downloads.resume(id).then(
    () => true,
    () => false,
  );
  if (ok) {
    j.state = "downloading";
    resetSpeed(j, j.bytes);
    changed();
    ensurePolling();
    return true;
  }
  j.downloadId = undefined;
  await api.downloads.erase({ id }).catch(() => {});
  return false;
}

/**
 * Chrome: 시크릿 작업의 브라우저 다운로드 기록만 지운다 (파일은 그대로).
 * 개인용 빌드는 열기·폴더 열기를 컴패니언이 맡으므로 끝나자마자 지우고, 아니면 목록에서 지울 때(now) 지운다.
 */
async function forgetBrowserDownload(j: JobInternal, now = false) {
  if (__BROWSER__ === "firefox" || !j.incognito || j.downloadId == null) return;
  if (!now && !__PERSONAL__) return;
  const id = j.downloadId;
  if (__PERSONAL__ && !j.localPath) {
    const d = await findDownload(id);
    if (d?.filename) j.localPath = d.filename;
  }
  j.downloadId = undefined;
  await api.downloads.erase({ id }).catch(() => {});
}

/** 브라우저 다운로드 번호로 작업 찾기 (목록을 배열로 복사하지 않는다) */
function jobByDownloadId(id: number): JobInternal | undefined {
  for (const j of state.jobs.values()) if (j.downloadId === id) return j;
  return undefined;
}

// ---------- 진행 상황 ----------
let pollTimer: any;
function ensurePolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    const list = [...state.jobs.values()].filter((j) => j.downloadId != null && (j.state === "downloading" || j.state === "saving"));
    if (!list.length) {
      clearInterval(pollTimer);
      pollTimer = undefined;
      return;
    }
    let moved = false;
    // 다운로드 상태를 한꺼번에 묻는다 (작업마다 차례로 기다리지 않게)
    const items = await Promise.all(list.map((j) => findDownload(j.downloadId!)));
    for (const [i, j] of list.entries()) {
      const d = items[i];
      if (!d) continue;
      if (j.kind === "http" && j.state === "downloading" && d.bytesReceived !== j.bytes) {
        trackSpeed(j, d.bytesReceived);
        j.bytes = d.bytesReceived;
        j.percent = d.totalBytes > 0 ? (d.bytesReceived / d.totalBytes) * 100 : undefined;
        moved = true;
      }
      onDownloadState(j, d.state, d.error);
    }
    // 받은 양이 그대로면 알리지 않는다 (상태가 바뀌면 onDownloadState 쪽에서 알린다)
    if (moved) changed();
  }, POLL_INTERVAL_MS);
}

function onDownloadState(j: JobInternal, st?: string, err?: string) {
  if (st === "complete") finishDownload(j);
  else if (st === "interrupted") fail(j, err === USER_CANCELED ? CANCELED_ERROR : `브라우저 다운로드 중단: ${err ?? "알 수 없음"}`);
}

function finishDownload(j: JobInternal) {
  if (FINAL_STATES.has(j.state)) return;
  if (__PERSONAL__ && j.targetPath && j.downloadId != null) {
    // 다운로드 폴더에 받은 파일을 사용자가 미리 고른 위치로 옮긴 뒤 끝낸다
    if (j.moving) return;
    j.moving = true;
    j.state = "saving";
    changed();
    moveToTarget(j).finally(() => {
      j.moving = false;
      completeJob(j);
    });
    return;
  }
  completeJob(j);
}

export function installBrowserDownloads() {
  api.downloads.onChanged.addListener((delta) => {
    const j = jobByDownloadId(delta.id);
    if (!j || FINAL_STATES.has(j.state)) return;
    if (delta.state?.current) onDownloadState(j, delta.state.current, delta.error?.current);
  });
  // 시크릿 작업은 끝나면(개인용) 또는 목록에서 지울 때 브라우저 다운로드 기록을 지운다
  onJobFinished((j) => {
    if (j.state === "done" && j.incognito) return forgetBrowserDownload(j).then(() => changed());
  });
  onJobRemoved((j) => forgetBrowserDownload(j, true));
}
