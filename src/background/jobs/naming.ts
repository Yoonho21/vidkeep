// 저장 파일 이름 만들기
import type { DetectedMedia, Variant } from "../../shared/types";
import { isDefaultVariantLabel } from "../../shared/types";
import { resolveChoice } from "../../shared/choices";
import { sanitizeFilename } from "../../shared/util";
import { JobInternal, state } from "../store";

/** 파일 이름에 쓰는 제목의 최대 길이 */
const TITLE_MAX = 100;
/** 파일 이름 끝에 붙이는 화질 표시의 최대 길이 */
const LABEL_MAX = 40;

export function buildFilename(m: DetectedMedia, v: Variant, audioOnly: boolean): string {
  let base = sanitizeFilename(m.title || "video", TITLE_MAX);
  if (v.audioFormat) base += " [음성]";
  else if (m.variants.length > 1 && !isDefaultVariantLabel(v.label)) base += ` [${sanitizeFilename(v.label.replace(/ · /g, " "), LABEL_MAX)}]`;
  else if (audioOnly) base += " [음성]";
  return base;
}

/** 작업을 만들 때 페이지 제목이 아직 없었다면 저장 직전에 최신 제목으로 파일명을 다시 만든다. */
export function refreshTitle(j: JobInternal) {
  const src = j.src;
  if (!src || (src.title && !j.titleFromPage)) return;
  const meta = state.meta.get(j.tabId);
  const t = meta?.title;
  // 다운로드 중에 탭이 다른 페이지로 이동했으면 그 제목을 쓰지 않는다
  if (!t || t === src.title || (src.pageUrl && meta?.pageUrl && meta.pageUrl !== src.pageUrl)) return;
  src.title = t;
  j.title = t;
  const v = resolveChoice(src, j.variantId);
  if (v) j.filename = buildFilename(src, v, j.audioOnly);
}
