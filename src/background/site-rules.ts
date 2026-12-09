// 사이트별 "받을 수 없음" 규칙. 감지기(detector.ts)는 사이트를 모르고 이 목록만 묻는다.
// 새 사이트 규칙은 BLOCK_RULES에 한 줄 더하면 된다.
import { safeUrl } from "../shared/util";

interface BlockRule {
  /** 이 규칙이 적용되는 페이지(탭 주소)의 호스트 */
  pageHost: RegExp;
  /** 받을 수 없는 미디어 주소의 경로 */
  mediaPath: RegExp;
  /** 목록에 보여 줄 이유와 안내 */
  reason: string;
}

const BLOCK_RULES: readonly BlockRule[] = [
  {
    // Suno 재생용 음성(…/clip/<곡 id>.m4a)은 암호화되어 있어 받아도 열리지 않는다. 페이지가 풀어서 blob으로 재생한다.
    // 정식 다운로드는 Suno의 "더 많은 옵션 → 다운로드"(플랜별 횟수 제한)로만 받게 하고, 보호를 풀지 않는다.
    pageHost: /(^|\.)suno\.com$/i,
    mediaPath: /\/clip\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.m4a$/i,
    reason: "Suno는 재생용 음성을 암호화해 보내므로 받을 수 없습니다. Suno의 곡 메뉴(더 많은 옵션 → 다운로드)를 이용하세요.",
  },
];

/** 이 페이지에서 이 미디어를 받을 수 없는 이유 (받을 수 있으면 undefined) */
export function blockedReasonFor(media: URL, pageUrl?: string): string | undefined {
  const host = safeUrl(pageUrl)?.hostname ?? "";
  return BLOCK_RULES.find((r) => r.pageHost.test(host) && r.mediaPath.test(media.pathname))?.reason;
}
