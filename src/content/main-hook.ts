// 페이지(MAIN world)에서 실행: 페이지 자신의 fetch/XHR 응답과 EME 사용을 관찰만 한다.
// 응답을 바꾸거나 막지 않으며, 결과는 window.postMessage로 격리된 콘텐츠 스크립트에 넘긴다.
import { PAGE_SNIFF_MAX_BYTES, SNIFF_HEAD_CHARS } from "../shared/limits";
(() => {
  const w = window as any;
  if (w.__vidkeepHooked) return;
  Object.defineProperty(w, "__vidkeepHooked", { value: true });
  const TAG = "__vidkeep__";
  const send = (data: Record<string, unknown>) => {
    try {
      window.postMessage({ [TAG]: true, ...data }, "*");
    } catch {
      /* 무시 */
    }
  };
  const reported = new Set<string>();
  const check = (url: string, head: string) => {
    if (!url || reported.has(url) || !/^https?:/i.test(url)) return;
    const s = head.replace(/^﻿/, "").trimStart();
    let kind: "hls" | "dash" | undefined;
    if (s.startsWith("#EXTM3U")) kind = "hls";
    else if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<MPD[\s>]/.test(s)) kind = "dash";
    if (!kind) return;
    reported.add(url);
    send({ type: "sniff", url, kind });
  };
  const maybeManifest = (ct: string | null, len: string | null) => {
    if (len && Number(len) > PAGE_SNIFF_MAX_BYTES) return false;
    if (!ct) return true;
    return /mpegurl|dash|xml|text|octet-stream|binary|json/i.test(ct) && !/html|javascript|css|image|font|video\/mp4|audio\//i.test(ct);
  };
  const skipUrl = (u: string) => /\.(m3u8|mpd)(\?|$)/i.test(u); // 네트워크 감지가 이미 처리

  // 네이버 영상 플레이어(치지직 클립 등): 재생 정보(DASH)를 JSON 안에 넣어 보내고 목록 파일을 따로 받지 않는다.
  // JSON에서 화질별 MP4 주소와, 재생 중인지 알아볼 조각 주소 앞부분(key)을 뽑아 넘긴다.
  // 어느 것이 실제로 재생되는지는 격리된 스크립트가 페이지가 받은 조각 주소로 확인한다.
  const checkJson = (text: string) => {
    if (text.length > PAGE_SNIFF_MAX_BYTES || !/"MPD"\s*:/.test(text) || !/\.mp4/.test(text)) return;
    let root: any;
    try {
      root = JSON.parse(text);
    } catch {
      return;
    }
    const first = (v: any) => (Array.isArray(v) ? v[0] : v);
    const found: { title?: string; mp4s: { url: string; height?: number }[]; keys: string[] }[] = [];
    const walk = (o: any, title: string | undefined, depth: number) => {
      if (!o || typeof o !== "object" || depth > 12 || found.length >= 40) return;
      if (typeof o.title === "string" && o.title) title = o.title;
      const mpd = first(o.MPD);
      if (mpd && typeof mpd === "object" && mpd.Period) {
        const mp4s: { url: string; height?: number }[] = [];
        const keys: string[] = [];
        for (const per of [].concat(mpd.Period || []) as any[])
          for (const as of [].concat(per?.AdaptationSet || []) as any[]) {
            const asBase = first(as?.BaseURL);
            for (const r of [].concat(as?.Representation || []) as any[]) {
              const base = String(first(r?.BaseURL) ?? asBase ?? "");
              if (!/^https?:/i.test(base)) continue;
              const label = [].concat(r?.["nvod:Label"] || []).find((l: any) => l?.["@kind"] === "resolution")?.["#text"];
              const height = Number(r?.["@height"] ?? label) || undefined;
              if (/\.mp4(\?|$)/i.test(base)) {
                mp4s.push({ url: base, height });
                keys.push(base.split("?")[0]);
              } else if (r?.["@id"]) keys.push(base.split("?")[0] + r["@id"]);
            }
          }
        if (mp4s.length) found.push({ title, mp4s, keys });
        return;
      }
      for (const k in o) if (o[k] && typeof o[k] === "object") walk(o[k], title, depth + 1);
    };
    walk(root, undefined, 0);
    if (found.length) send({ type: "nvod", items: found });
  };

  // fetch
  const origFetch = w.fetch;
  if (typeof origFetch === "function") {
    w.fetch = function (this: unknown, ...args: unknown[]) {
      const p: Promise<Response> = origFetch.apply(this, args);
      p.then((res) => {
        try {
          if (!res.ok || skipUrl(res.url) || !maybeManifest(res.headers.get("content-type"), res.headers.get("content-length"))) return;
          const json = /json/i.test(res.headers.get("content-type") || "");
          res
            .clone()
            .text()
            .then((t) => (json ? checkJson(t) : check(res.url, t.slice(0, SNIFF_HEAD_CHARS))))
            .catch(() => {});
        } catch {
          /* 무시 */
        }
      }).catch(() => {});
      return p;
    };
  }

  // XMLHttpRequest
  const XHR = w.XMLHttpRequest;
  if (XHR?.prototype) {
    const origOpen = XHR.prototype.open;
    XHR.prototype.open = function (this: XMLHttpRequest, ...args: any[]) {
      try {
        this.addEventListener("load", () => {
          try {
            const url = this.responseURL;
            if (this.status < 200 || this.status > 299 || skipUrl(url)) return;
            if (!maybeManifest(this.getResponseHeader("content-type"), this.getResponseHeader("content-length"))) return;
            const rt = this.responseType;
            const json = /json/i.test(this.getResponseHeader("content-type") || "");
            if (json && (rt === "" || rt === "text")) checkJson(String(this.responseText));
            else if (json && rt === "json" && this.response) checkJson(JSON.stringify(this.response));
            else if (rt === "" || rt === "text") check(url, String(this.responseText).slice(0, SNIFF_HEAD_CHARS));
            else if (rt === "arraybuffer" && this.response) check(url, new TextDecoder().decode(new Uint8Array(this.response, 0, Math.min(SNIFF_HEAD_CHARS, this.response.byteLength))));
          } catch {
            /* 무시 */
          }
        });
      } catch {
        /* 무시 */
      }
      return origOpen.apply(this, args as any);
    };
  }

  // EME(DRM) 사용 여부
  const nav = w.navigator;
  const origRmksa = nav?.requestMediaKeySystemAccess;
  if (typeof origRmksa === "function") {
    let sent = false;
    nav.requestMediaKeySystemAccess = function (this: unknown, keySystem: string, ...rest: unknown[]) {
      const p = origRmksa.call(this, keySystem, ...rest);
      if (!sent) {
        p.then(() => {
          if (!sent) {
            sent = true;
            send({ type: "eme", keySystem: String(keySystem) });
          }
        }).catch(() => {});
      }
      return p;
    };
  }
})();
