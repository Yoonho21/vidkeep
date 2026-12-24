// 작업이 끝났을 때 데스크톱 알림
import { api, NOTIFY_ICON } from "../../shared/util";
import { JobInternal, state } from "../store";

export function notifyFinished(j: JobInternal) {
  if (!state.settings.notify || j.state === "canceled") return;
  const ok = j.state === "done";
  // 시크릿 작업은 파일 이름·오류 내용을 알림에 쓰지 않는다 (Windows 알림 센터에 기록이 남음)
  const message = j.incognito ? "시크릿 창의 다운로드" : ok ? j.filename : `${j.filename}\n${j.error ?? ""}`;
  try {
    const p: any = api.notifications?.create(`vk-${j.jobId}`, {
      type: "basic",
      iconUrl: api.runtime.getURL(NOTIFY_ICON),
      title: ok ? "다운로드 완료" : "다운로드 실패",
      message,
    });
    p?.catch?.(() => {});
  } catch {
    /* 알림 권한 없음 */
  }
}
