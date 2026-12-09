// 팝업·옆 패널 공용 도구: 요소 만들기, 알림, 백그라운드 호출, 썸네일
import type { UiRequest } from "../shared/messages";
import { api } from "../shared/util";

/** 알림이 보이는 시간 */
const TOAST_MS = 3500;

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export async function call<T = unknown>(req: UiRequest): Promise<T> {
  const r: any = await api.runtime.sendMessage(req);
  if (!r?.ok) throw new Error(r?.error ?? "응답이 없습니다");
  return r.result as T;
}

let toastTimer: any;
export function toast(msg: string) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), TOAST_MS);
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, ...children: (Node | string | undefined | false)[]) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) (e as any)[k] = v;
    else if (k === "text") e.textContent = v;
    else e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c) e.append(c);
  return e;
}

export const KIND_LABEL: Record<string, string> = { hls: "HLS", dash: "DASH", http: "파일", youtube: "YouTube" };

export function thumb(m: { thumbnail?: string; kind: string; ext?: string; site?: string }, cls = "thumb") {
  const box = el("div", { class: cls });
  // yt-dlp로 받는 유튜브 밖 사이트는 "YOUTUBE"가 아니라 "YT-DLP"
  const label = (m.ext || (m.kind === "youtube" && m.site && m.site !== "YouTube" ? "yt-dlp" : KIND_LABEL[m.kind]) || "").toUpperCase();
  if (m.thumbnail) {
    const img = el("img", { src: m.thumbnail, alt: "", referrerpolicy: "no-referrer", loading: "lazy" });
    img.onerror = () => {
      img.remove();
      box.textContent = label;
    };
    box.append(img);
  } else box.textContent = label;
  return box;
}

export function urlName(u: string) {
  try {
    const x = new URL(u);
    return decodeURIComponent(x.pathname.split("/").pop() || x.hostname);
  } catch {
    return u;
  }
}

export function hostOf(u?: string) {
  try {
    return u ? new URL(u).hostname.replace(/^www\./, "") : "";
  } catch {
    return "";
  }
}
