// 개인용 빌드: 컴패니언(yt-dlp)이 받아 다운로드 폴더(또는 고른 위치)에 바로 저장하는 실행기.
// 생방송은 브라우저와 따로 도는 녹화기가 녹화한다 (브라우저를 닫아도 계속, 끝내면 MP4로 정리).
import type { Variant } from "../../shared/types";
import { ACTIVE_STATES, CANCELED_ERROR, FINAL_STATES } from "../../shared/types";
import { resolveChoice } from "../../shared/choices";
import { companionCall, onCompanionEvent, type CompanionEvent } from "../companion";
import { changed, JobInternal, state, tabMedia } from "../store";
import { completeJob, enqueue, fail } from "./lifecycle";
import { refreshTitle } from "./naming";
import { resetSpeed } from "./progress";
import type { JobRunner } from "./runner";

/** 컴패니언이 끊긴 뒤 새 컴패니언으로 녹화기에 다시 붙기까지 기다리는 시간 */
const REATTACH_DELAY_MS = 3000;
/** 실패 안내에 넣는 yt-dlp 오류 문구의 최대 길이 */
const ERROR_SNIPPET_MAX = 120;

/** 브라우저와 따로 도는 yt-dlp 녹화인가 */
const isRecording = (j: JobInternal) => __PERSONAL__ && j.kind === "youtube" && !!j.live && !FINAL_STATES.has(j.state);

/** 로그인(성인 인증·회원 전용 등)이 필요해서 실패했는가 */
const needsLogin = (err: string) => /log(ged)?[ -]?in|sign[ -]?in|cookies|authenticat|age[ -]?(restrict|verif|gate)|adult|members?[ -]only|subscriber|private|로그인|성인|인증/i.test(err);

/** 컴패니언에 넘기는 공통 정보 */
function ytdlpArgs(j: JobInternal, v: Variant) {
  return {
    jobId: j.jobId,
    url: j.src!.url,
    auto: !!j.src!.ytdlpAuto,
    height: v.height,
    audioOnly: j.audioOnly || !!v.audioOnly,
    container: state.settings.container,
    subfolder: j.ytSubfolder,
    filename: j.filename,
    target: j.targetPath,
    unique: !!j.uniqueTarget,
    private: !!j.incognito,
  };
}

async function start(j: JobInternal, v: Variant) {
  refreshTitle(j);
  j.state = "downloading";
  resetSpeed(j);
  changed();
  const resumeBase = j.resuming ? j.ytBase : undefined;
  j.resuming = undefined;
  j.ytSubfolder ??= state.settings.subfolder;
  if (j.src!.live) {
    const r = await companionCall<{ base?: string }>("recStart", ytdlpArgs(j, v));
    j.live = true;
    j.startedAt ??= Date.now();
    if (r?.base) j.ytBase = r.base;
    return;
  }
  const r = await companionCall<{ base?: string }>("download", {
    ...ytdlpArgs(j, v),
    audioFormat: v.audioFormat,
    // 이어받기: 지난번과 같은 이름으로 받아야 yt-dlp가 받다 만 .part 파일에 이어 붙인다
    resumeBase,
  });
  if (r?.base) j.ytBase = r.base;
}

/**
 * yt-dlp 녹화가 실패했을 때: 같은 탭·같은 페이지에서 브라우저가 찾은 생방송이 있으면 그것으로 녹화를 새로 시작한다.
 * 브라우저 녹화는 사용자의 로그인 상태로 받으므로 로그인이 필요한 방송도 된다. 바꿨으면 true
 */
function switchToBrowserRecording(j: JobInternal, err: string): boolean {
  const page = j.src?.pageUrl ?? j.src?.url;
  const alt = [...tabMedia(j.tabId).values()].find((m) => m.live && m.kind !== "youtube" && !m.drm && !m.blockedReason && (!m.pageUrl || m.pageUrl === page));
  if (!alt) return false;
  const why = needsLogin(err) ? "로그인이 필요한 방송이라 yt-dlp로 녹화할 수 없어" : `yt-dlp로 녹화하지 못해 (${err.slice(0, ERROR_SNIPPET_MAX)})`;
  fail(j, `${why} 브라우저 녹화로 바꿨습니다. 새로 생긴 녹화 항목을 보세요.`);
  // 원래 고른 화질 이하에서 가장 좋은 것 (없으면 가장 낮은 화질)
  const want = resolveChoice(j.src!, j.variantId)?.height ?? Infinity;
  const vids = alt.variants.filter((v) => !v.audioOnly).sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
  const v = vids.find((x) => (x.height ?? 0) <= want) ?? vids[vids.length - 1] ?? alt.variants[0];
  if (!v) return false;
  try {
    // 고른 저장 위치를 그대로 쓰되, 덮어쓰지 않게 번호를 붙인다
    enqueue(j.tabId, alt.id, v.id, j.audioOnly, { targetPath: j.targetPath, uniqueTarget: j.targetPath ? true : j.uniqueTarget, incognito: j.incognito });
  } catch (e2: any) {
    j.error += ` (브라우저 녹화도 시작하지 못했습니다: ${String(e2?.message ?? e2)})`;
    changed();
  }
  return true;
}

export const ytdlpRunner: JobRunner = {
  name: "yt-dlp",
  handles: (j) => __PERSONAL__ && j.kind === "youtube",
  start,
  async cancel(j) {
    await companionCall("cancel", { jobId: j.jobId });
  },
  async stopLive(j) {
    await companionCall("recStop", { jobId: j.jobId });
    j.state = "muxing"; // 녹화기가 MP4로 정리하는 중
    changed();
  },
  fallback: (j, err) => !!j.live && switchToBrowserRecording(j, err),
  discardPartial(j) {
    if (!j.ytBase || j.state === "done") return;
    companionCall("discardPartial", { base: j.ytBase, target: j.targetPath, subfolder: j.ytSubfolder ?? state.settings.subfolder }).catch(() => {});
    j.ytBase = undefined;
  },
  runsOutsideBrowser: isRecording,
};

function onCompanion(e: CompanionEvent) {
  if (e.ev === "mcp") return; // AI 요청은 mcp.ts가 처리
  if (e.ev === "disconnected") {
    for (const j of state.jobs.values()) {
      if (j.kind !== "youtube" || !ACTIVE_STATES.has(j.state)) continue;
      // 녹화기는 컴패니언과 따로 돌므로 녹화는 계속된다: 잠시 뒤 새 컴패니언으로 다시 이어 본다
      if (isRecording(j) && j.state !== "queued" && j.state !== "preparing") continue;
      fail(j, e.error);
    }
    if ([...state.jobs.values()].some(isRecording)) setTimeout(reattachRecordings, REATTACH_DELAY_MS);
    return;
  }
  const j = state.jobs.get(e.jobId);
  if (!j || FINAL_STATES.has(j.state)) return;
  if (e.ev === "progress") {
    j.bytes = e.bytes ?? j.bytes;
    j.percent = e.total ? (j.bytes / e.total) * 100 : undefined;
    if (typeof e.speed === "number") j.speed = e.speed;
    changed();
  } else if (e.ev === "done") {
    j.ytBase = undefined;
    if (e.warning) j.warnings = [...(j.warnings ?? []), e.warning];
    j.localPath = e.path;
    j.bytes = e.size ?? j.bytes;
    completeJob(j);
  } else if (e.ev === "failed") {
    // 생방송: 같은 페이지에서 브라우저가 찾은 방송이 있으면 브라우저 녹화로 바꿔 바로 이어서 녹화한다
    if (e.error !== CANCELED_ERROR && j.live && switchToBrowserRecording(j, e.error)) return;
    // 유튜브가 아닌 사이트는 브라우저 방식으로 다시 받을 수 있다고 알려 준다
    const site = j.src?.site;
    const hint =
      e.error !== CANCELED_ERROR && site && site !== "YouTube"
        ? needsLogin(e.error)
          ? ` (로그인이 필요해 yt-dlp로 받지 못했습니다. 브라우저 방식은 로그인 상태로 받으므로, 찾은 영상 목록에서 브라우저가 찾은 ${site} 영상으로 받아 보세요.)`
          : ` (yt-dlp로 받지 못했습니다. 찾은 영상 목록에서 브라우저가 찾은 ${site} 영상으로 다시 받아 보세요.)`
        : "";
    fail(j, `${e.error}${hint}`);
  }
}

/** 브라우저를 다시 켰을 때: 녹화기에 다시 이어 붙는다. 그사이 끝났으면 완료가, 녹화 기록이 없으면 실패가 온다 */
export function reattachRecordings() {
  for (const j of state.jobs.values()) {
    if (!isRecording(j)) continue;
    companionCall<{ state: string }>("recAttach", { jobId: j.jobId }).then(
      (r) => {
        if (r?.state === "finishing") j.state = "muxing";
        changed();
      },
      (e) => fail(j, `녹화를 이어 보지 못했습니다: ${String(e?.message ?? e)}`),
    );
  }
}

export function installYtdlpRunner() {
  onCompanionEvent(onCompanion);
}
