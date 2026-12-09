// 개인용 빌드 후처리: "음성만 · MP3"로 고른 작업(브라우저가 받은 HLS/DASH 음성)은 끝나기 전에 컴패니언이 MP3로 바꾼다.
// 바꾸지 못하면 M4A 그대로 두고 경고를 남긴다.
import { resolveChoice } from "../../shared/choices";
import { api } from "../../shared/util";
import { COMPANION_LONG_TIMEOUT_MS, companionCall } from "../companion";
import { changed, JobInternal } from "../store";
import { findDownload } from "./browser-download";
import type { PostProcessor } from "./runner";

export const mp3PostProcessor: PostProcessor = {
  name: "MP3로 바꾸지 못해 M4A로 저장했습니다",
  applies: (j) => __PERSONAL__ && j.kind !== "youtube" && !!j.src && resolveChoice(j.src, j.variantId)?.audioFormat === "mp3",
  async run(j: JobInternal) {
    const dlId = j.downloadId;
    let p = j.localPath;
    if (!p && dlId != null) p = (await findDownload(dlId))?.filename;
    if (!p) throw new Error("받은 파일 경로를 알 수 없습니다.");
    const r = await companionCall<{ path: string; size: number }>("toMp3", { path: p, private: !!j.incognito }, COMPANION_LONG_TIMEOUT_MS);
    j.localPath = r.path;
    j.bytes = r.size;
    j.ext = "mp3";
    // 브라우저 다운로드 기록은 지워진 M4A를 가리키므로 지운다 (열기·폴더 열기는 컴패니언이 localPath로 한다)
    if (dlId != null) {
      j.downloadId = undefined;
      await api.downloads.erase({ id: dlId }).catch(() => {});
    }
    changed();
  },
};
