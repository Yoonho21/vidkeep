// 감지(페이지·백그라운드)가 함께 쓰는 크기 기준

/** 매니페스트인지 보려고 응답 앞부분을 읽는 길이 (글자 수) */
export const SNIFF_HEAD_CHARS = 4096;
/** 백그라운드가 받아 해석하는 매니페스트의 최대 길이 (글자 수) */
export const MANIFEST_MAX_CHARS = 20_000_000;
/**
 * 페이지 안(MAIN world)에서 내용을 들여다볼 응답의 최대 크기.
 * 페이지의 메모리와 속도에 영향을 주지 않도록 백그라운드 기준(MANIFEST_MAX_CHARS)보다 작게 둔다.
 */
export const PAGE_SNIFF_MAX_BYTES = 8_000_000;
