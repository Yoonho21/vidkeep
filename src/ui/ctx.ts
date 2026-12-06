// 팝업 화면들이 함께 보는 상태
import type { UiState } from "../shared/messages";

export const ui = {
  state: undefined as UiState | undefined,
  /** 이 화면이 기준으로 삼는 브라우저 탭 */
  tabId: -1,
  windowId: undefined as number | undefined,
  /** 사용자가 고른 화질을 다시 그릴 때 유지 (mediaId → variantId) */
  chosen: new Map<string, string>(),
};
