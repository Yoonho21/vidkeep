// 확장 프로그램이 직접 보내는 요청에 원래 페이지의 Referer/Origin/Cookie를 다시 붙인다.
//  - Chrome(MV3): declarativeNetRequest 세션 규칙. 이 확장이 보낸 탭 없는 요청(tabId -1)과 지정한 호스트에만 적용
//  - Firefox(MV2): webRequest.onBeforeSendHeaders blocking. 이 확장 프로그램이 보낸 요청에만 적용
//  - Cookie는 쿠키를 잡은 주소와 같은 사이트(기본 도메인이 같은 호스트)에만 붙인다.
//    매니페스트가 다른 회사 주소(광고·추적 서버 등)를 가리켜도 그 사이트의 로그인 쿠키가 넘어가지 않게 하기 위함
import type { HeaderList } from "../shared/types";
import { api } from "../shared/util";

interface Entry {
  hosts: Set<string>;
  headers: HeaderList;
  /** Cookie를 붙여도 되는 호스트 (쿠키를 잡은 주소와 같은 사이트) */
  cookieHosts: Set<string>;
  ruleIds: number[];
}

const isCookie = (k: string) => k.toLowerCase() === "cookie";

/** 기본 도메인(대략적인 eTLD+1): www.example.co.kr → example.co.kr, cdn.example.com → example.com */
export function siteOf(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (/^[\d.]+$/.test(h) || h.includes(":")) return h; // IP 주소
  const p = h.split(".");
  if (p.length <= 2) return h;
  const tld = p[p.length - 1];
  const sld = p[p.length - 2];
  if (tld.length === 2 && /^(co|or|ne|go|ac|re|pe|com|net|org|gov|edu|mil)$/.test(sld)) return p.slice(-3).join(".");
  return p.slice(-2).join(".");
}
const entries = new Map<string, Entry>();

export function hostsOf(urls: Iterable<string>): string[] {
  const s = new Set<string>();
  for (const u of urls) {
    try {
      s.add(new URL(u).hostname);
    } catch {
      /* 무시 */
    }
  }
  return [...s];
}

// ---------- Firefox ----------
let ffInstalled = false;
const extBase = api.runtime.getURL("");
function installFirefoxListener() {
  if (ffInstalled) return;
  ffInstalled = true;
  (api.webRequest.onBeforeSendHeaders as any).addListener(
    (d: any) => {
      if (d.tabId !== -1) return;
      // 이 확장 프로그램(백그라운드·워커)이 보낸 요청에만 붙인다. 보낸 곳을 모르는 요청(브라우저 내부 등)에는 붙이지 않는다
      const origin: string = d.originUrl || d.documentUrl || "";
      if (!origin.startsWith(extBase)) return;
      let host: string;
      try {
        host = new URL(d.url).hostname;
      } catch {
        return;
      }
      const add: HeaderList = [];
      for (const e of entries.values()) if (e.hosts.has(host)) add.push(...e.headers.filter(([k]) => !isCookie(k) || e.cookieHosts.has(host)));
      if (!add.length) return;
      const out = (d.requestHeaders as { name: string; value?: string }[]).filter((h) => !add.some(([k]) => k.toLowerCase() === h.name.toLowerCase()));
      for (const [k, v] of add) out.push({ name: k, value: v });
      return { requestHeaders: out };
    },
    { urls: ["<all_urls>"] },
    ["blocking", "requestHeaders"],
  );
}

// ---------- Chrome ----------
function randomRuleId() {
  return 1 + Math.floor(Math.random() * 2_000_000_000);
}

/**
 * hosts로 가는 요청에 headers를 다시 붙인다.
 * source: 이 헤더를 잡은 요청의 주소. Cookie는 이 주소와 같은 사이트인 호스트에만 붙인다 (없으면 hosts[0] 기준)
 */
export async function addHeaderRules(key: string, hosts: string[], headers: HeaderList, source?: string): Promise<void> {
  await removeHeaderRules(key);
  if (!headers.length || !hosts.length) return;
  let srcHost = hosts[0];
  try {
    if (source) srcHost = new URL(source).hostname;
  } catch {
    /* 무시 */
  }
  const site = siteOf(srcHost);
  const cookieHosts = hosts.filter((h) => siteOf(h) === site);
  const entry: Entry = { hosts: new Set(hosts), headers, cookieHosts: new Set(cookieHosts), ruleIds: [] };
  entries.set(key, entry);
  if ((__BROWSER__ === "firefox")) {
    installFirefoxListener();
    return;
  }
  const make = (domains: string[], list: HeaderList): chrome.declarativeNetRequest.Rule => {
    const id = randomRuleId();
    entry.ruleIds.push(id);
    return {
      id,
      priority: 1,
      action: {
        type: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType,
        requestHeaders: list.map(([header, value]) => ({ header, operation: "set" as chrome.declarativeNetRequest.HeaderOperation, value })),
      },
      condition: {
        requestDomains: domains,
        // 이 확장 프로그램이 보낸 요청만 (다른 확장·브라우저 내부 요청에는 붙이지 않음)
        initiatorDomains: [api.runtime.id],
        tabIds: [-1],
        resourceTypes: ["xmlhttprequest", "media", "other"] as chrome.declarativeNetRequest.ResourceType[],
      },
    };
  };
  const plain = headers.filter(([k]) => !isCookie(k));
  const cookie = headers.filter(([k]) => isCookie(k));
  const rules: chrome.declarativeNetRequest.Rule[] = [];
  const others = hosts.filter((h) => !entry.cookieHosts.has(h));
  // 같은 사이트: Cookie 포함 전부, 다른 사이트: Cookie 빼고
  if (cookieHosts.length && plain.length + cookie.length) rules.push(make(cookieHosts, [...plain, ...cookie]));
  if (others.length && plain.length) rules.push(make(others, plain));
  if (!rules.length) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: rules });
    await persistRuleIds();
  } catch (e) {
    console.warn("[VidKeep] 헤더 규칙 추가 실패", e);
  }
}

export async function removeHeaderRules(key: string): Promise<void> {
  const e = entries.get(key);
  entries.delete(key);
  if (!e || (__BROWSER__ === "firefox") || !e.ruleIds.length) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: e.ruleIds });
    await persistRuleIds();
  } catch {
    /* 이미 없음 */
  }
}

async function persistRuleIds() {
  const obj: Record<string, { hosts: string[]; headers: HeaderList; cookieHosts: string[]; ruleIds: number[] }> = {};
  for (const [k, e] of entries) obj[k] = { hosts: [...e.hosts], headers: e.headers, cookieHosts: [...e.cookieHosts], ruleIds: e.ruleIds };
  await chrome.storage.session.set({ headerRules: obj });
}

/** Chrome 서비스 워커가 다시 깨어났을 때 규칙 목록 복원 */
export async function restoreHeaderRules(activeKeys: Set<string>) {
  if ((__BROWSER__ === "firefox")) return;
  const { headerRules } = (await chrome.storage.session.get("headerRules")) as any;
  const keep: number[] = [];
  for (const [k, e] of Object.entries<any>(headerRules ?? {})) {
    if (activeKeys.has(k)) {
      entries.set(k, { hosts: new Set(e.hosts), headers: e.headers, cookieHosts: new Set(e.cookieHosts ?? []), ruleIds: e.ruleIds });
      keep.push(...e.ruleIds);
    }
  }
  const existing = await chrome.declarativeNetRequest.getSessionRules();
  const stale = existing.map((r) => r.id).filter((id) => !keep.includes(id));
  if (stale.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: stale });
  await persistRuleIds();
}
