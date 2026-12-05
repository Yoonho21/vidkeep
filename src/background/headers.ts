// 확장 프로그램이 직접 보내는 요청에 원래 페이지의 Referer/Origin/Cookie를 다시 붙인다.
//  - Chrome(MV3): declarativeNetRequest 세션 규칙. 탭이 없는 요청(tabId -1)과 지정한 호스트에만 적용
//  - Firefox(MV2): webRequest.onBeforeSendHeaders blocking. 이 확장 프로그램이 보낸 요청에만 적용
import type { HeaderList } from "../shared/types";
import { api } from "../shared/util";

interface Entry {
  hosts: Set<string>;
  headers: HeaderList;
  ruleIds: number[];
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
      const origin: string = d.originUrl || d.documentUrl || "";
      if (origin && !origin.startsWith(extBase)) return;
      let host: string;
      try {
        host = new URL(d.url).hostname;
      } catch {
        return;
      }
      const add: HeaderList = [];
      for (const e of entries.values()) if (e.hosts.has(host)) add.push(...e.headers);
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

export async function addHeaderRules(key: string, hosts: string[], headers: HeaderList): Promise<void> {
  await removeHeaderRules(key);
  if (!headers.length || !hosts.length) return;
  const entry: Entry = { hosts: new Set(hosts), headers, ruleIds: [] };
  entries.set(key, entry);
  if ((__BROWSER__ === "firefox")) {
    installFirefoxListener();
    return;
  }
  const id = randomRuleId();
  entry.ruleIds.push(id);
  const rule: chrome.declarativeNetRequest.Rule = {
    id,
    priority: 1,
    action: {
      type: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType,
      requestHeaders: headers.map(([header, value]) => ({ header, operation: "set" as chrome.declarativeNetRequest.HeaderOperation, value })),
    },
    condition: {
      requestDomains: hosts,
      tabIds: [-1],
      resourceTypes: ["xmlhttprequest", "media", "other"] as chrome.declarativeNetRequest.ResourceType[],
    },
  };
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule] });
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
  const obj: Record<string, { hosts: string[]; headers: HeaderList; ruleIds: number[] }> = {};
  for (const [k, e] of entries) obj[k] = { hosts: [...e.hosts], headers: e.headers, ruleIds: e.ruleIds };
  await chrome.storage.session.set({ headerRules: obj });
}

/** Chrome 서비스 워커가 다시 깨어났을 때 규칙 목록 복원 */
export async function restoreHeaderRules(activeKeys: Set<string>) {
  if ((__BROWSER__ === "firefox")) return;
  const { headerRules } = (await chrome.storage.session.get("headerRules")) as any;
  const keep: number[] = [];
  for (const [k, e] of Object.entries<any>(headerRules ?? {})) {
    if (activeKeys.has(k)) {
      entries.set(k, { hosts: new Set(e.hosts), headers: e.headers, ruleIds: e.ruleIds });
      keep.push(...e.ruleIds);
    }
  }
  const existing = await chrome.declarativeNetRequest.getSessionRules();
  const stale = existing.map((r) => r.id).filter((id) => !keep.includes(id));
  if (stale.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: stale });
  await persistRuleIds();
}
