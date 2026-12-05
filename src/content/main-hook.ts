// 페이지(MAIN world)에서 실행: 페이지 자신의 fetch/XHR 응답과 EME 사용을 관찰만 한다.
// 응답을 바꾸거나 막지 않으며, 결과는 window.postMessage로 격리된 콘텐츠 스크립트에 넘긴다.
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
    else if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<MPD[\s>]/.test(s.slice(0, 2048))) kind = "dash";
    if (!kind) return;
    reported.add(url);
    send({ type: "sniff", url, kind });
  };
  const maybeManifest = (ct: string | null, len: string | null) => {
    if (len && Number(len) > 8_000_000) return false;
    if (!ct) return true;
    return /mpegurl|dash|xml|text|octet-stream|binary|json/i.test(ct) && !/html|javascript|css|image|font|video\/mp4|audio\//i.test(ct);
  };
  const skipUrl = (u: string) => /\.(m3u8|mpd)(\?|$)/i.test(u); // 네트워크 감지가 이미 처리

  // fetch
  const origFetch = w.fetch;
  if (typeof origFetch === "function") {
    w.fetch = function (this: unknown, ...args: unknown[]) {
      const p: Promise<Response> = origFetch.apply(this, args);
      p.then((res) => {
        try {
          if (!res.ok || skipUrl(res.url) || !maybeManifest(res.headers.get("content-type"), res.headers.get("content-length"))) return;
          res
            .clone()
            .text()
            .then((t) => check(res.url, t.slice(0, 4096)))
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
            if (rt === "" || rt === "text") check(url, String(this.responseText).slice(0, 4096));
            else if (rt === "arraybuffer" && this.response) check(url, new TextDecoder().decode(new Uint8Array(this.response, 0, Math.min(4096, this.response.byteLength))));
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
