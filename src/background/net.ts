// 확장 프로그램이 직접 보내는 요청 (매니페스트 받기). 원래 페이지의 헤더를 헤더 규칙으로 다시 붙인다.
import type { HeaderList } from "../shared/types";
import { MANIFEST_MAX_CHARS } from "../shared/limits";
import { hashString, splitHeaders } from "../shared/util";
import { addHeaderRules, hostsOf, removeHeaderRules } from "./headers";

/** 매니페스트 요청의 제한 시간 */
const FETCH_TIMEOUT_MS = 15_000;

/**
 * 글자 응답을 받는다 (HLS/DASH 매니페스트).
 * source: headers를 잡은 요청의 주소 (Cookie는 그 사이트에만 다시 붙인다). 없으면 url
 * incognito: 시크릿 탭의 영상. 일반 프로필의 쿠키를 붙이거나 저장하지 않는다 (잡은 Cookie는 헤더 규칙이 붙임)
 */
export async function fetchText(url: string, headers: HeaderList, source = url, incognito = false): Promise<string> {
  const { rule, fetch: fh } = splitHeaders(headers);
  const key = `probe-${hashString(url + Math.random())}`;
  await addHeaderRules(key, hostsOf([url]), rule, source);
  try {
    const h = new Headers();
    for (const [k, v] of fh) {
      try {
        h.set(k, v);
      } catch {
        /* 무시 */
      }
    }
    const res = await fetch(url, { headers: h, credentials: incognito ? "omit" : "include", cache: "no-store", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > MANIFEST_MAX_CHARS) throw new Error("매니페스트가 너무 큽니다");
    return text;
  } finally {
    await removeHeaderRules(key);
  }
}
