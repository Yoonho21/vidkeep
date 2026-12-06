// yt-dlp로 받는 사이트 목록. 확장(src/background/youtube.ts)과 컴패니언(host.mjs)이 함께 쓴다.
//  - match: 영상 한 편을 가리키는 페이지 주소만 잡는다 (사이트 첫 화면·목록 페이지는 잡지 않음)
//  - prefer: 로그인 없이 받히는 사이트라 yt-dlp 쪽을 추천(목록 맨 위)한다.
//    로그인이 필요하거나 막히는 일이 잦은 곳(Vimeo, TikTok, 인스타그램, X)은 브라우저 방식이 로그인 상태를 그대로 쓰므로 추천하지 않고 함께 보여만 준다
//    (2026-12 확인: Vimeo는 로그인 필요, TikTok은 IP 차단이 잦음, 네이버TV는 yt-dlp 처리기 오류로 뺌)
//  - 유튜브는 약관상 브라우저 방식으로 받지 않으므로 yt-dlp만 쓴다

/** @typedef {{ key: string, name: string, prefer: boolean, host: RegExp, match: (u: URL) => string | undefined }} Site */

const p = (re) => (u) => u.pathname.match(re)?.[1];

/** @type {Site[]} */
export const SITES = [
  {
    key: "youtube",
    name: "YouTube",
    prefer: true,
    host: /^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)$/,
    match: (u) => {
      const ok = (id) => (id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : undefined);
      if (u.hostname === "youtu.be") return ok(u.pathname.slice(1, 12));
      if (u.pathname === "/watch") return ok(u.searchParams.get("v"));
      return ok(u.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{11})/)?.[1]);
    },
  },
  { key: "vimeo", name: "Vimeo", prefer: false, host: /^(www\.)?vimeo\.com$/, match: p(/^\/(\d{5,})(?:\/|$)/) },
  { key: "vimeo", name: "Vimeo", prefer: false, host: /^player\.vimeo\.com$/, match: p(/^\/video\/(\d{5,})/) },
  { key: "dailymotion", name: "Dailymotion", prefer: true, host: /^(www\.)?dailymotion\.com$/, match: p(/^\/video\/([a-z0-9]+)/i) },
  { key: "twitch", name: "Twitch", prefer: true, host: /^(www\.|m\.)?twitch\.tv$/, match: p(/^\/(videos\/\d+|[^/]+\/clip\/[\w-]+)/) },
  { key: "twitch", name: "Twitch", prefer: true, host: /^clips\.twitch\.tv$/, match: p(/^\/([\w-]{6,})$/) },
  { key: "tiktok", name: "TikTok", prefer: false, host: /^(www\.)?tiktok\.com$/, match: p(/^\/(@[^/]+\/video\/\d+)/) },
  { key: "chzzk", name: "치지직", prefer: true, host: /^chzzk\.naver\.com$/, match: p(/^\/video\/(\d+)/) },
  { key: "soop", name: "SOOP", prefer: true, host: /^vod\.(sooplive\.co\.kr|afreecatv\.com)$/, match: p(/^\/player\/(\d+)/) },
  { key: "bilibili", name: "bilibili", prefer: true, host: /^(www\.|m\.)?bilibili\.com$/, match: p(/^\/video\/(BV[0-9A-Za-z]{10}|av\d+)/) },
  { key: "x", name: "X", prefer: false, host: /^(www\.|mobile\.)?(x|twitter)\.com$/, match: p(/^\/[^/]+\/status\/(\d+)/) },
  { key: "instagram", name: "Instagram", prefer: false, host: /^(www\.)?instagram\.com$/, match: p(/^\/(?:[^/]+\/)?(?:p|reels?|tv)\/([\w-]+)/) },
];

/**
 * 페이지 주소가 yt-dlp로 받을 영상 페이지면 사이트 정보를 돌려준다.
 * @returns {{ site: Site, id: string, url: string } | undefined}
 */
export function ytdlpPage(raw) {
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    return;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return;
  const host = u.hostname.toLowerCase();
  for (const site of SITES) {
    if (!site.host.test(host)) continue;
    const id = site.match(u);
    if (!id) continue;
    // 유튜브는 같은 영상을 하나의 주소로 맞춘다. 나머지는 # 뒤만 떼고 그대로 쓴다
    const url = site.key === "youtube" ? `https://www.youtube.com/watch?v=${id}` : (u.hash = "", u.href);
    return { site, id: `${site.key}-${id}`, url };
  }
}
