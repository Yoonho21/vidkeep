// 사용자가 저장 창에서 고른 위치 기록 (%LOCALAPPDATA%\VidKeep\companion.json).
// 컴패니언은 이 목록에 있는 경로(또는 고른 폴더 바로 아래)에만 쓰고, 이 목록과 다운로드 폴더의 파일만 연다.
import fs from "node:fs";
import path from "node:path";
import { STORE_DIR } from "./lib.mjs";

const STORE = path.join(STORE_DIR, "companion.json");
const RECENT_MS = 3 * 24 * 3600e3;
function loadStore() {
  try {
    const s = JSON.parse(fs.readFileSync(STORE, "utf8"));
    const strs = (a) => (Array.isArray(a) ? a.filter((x) => typeof x === "string") : []);
    // 지웠거나 옮긴 파일·폴더는 기록에서 뺀다 (저장한 파일 목록을 필요 이상 남기지 않음)
    const exists = (x) => {
      try {
        return fs.existsSync(x);
      } catch {
        return false;
      }
    };
    // 아직 파일이 없는 위치라도 최근(3일)에 고른 것은 남긴다: 받거나 녹화하던 중에 브라우저가 꺼졌다가 다시 켜서 마저 저장할 수 있게
    const at = s.at && typeof s.at === "object" ? s.at : {};
    const recent = (x) => typeof at[x] === "number" && Date.now() - at[x] < RECENT_MS;
    const targets = strs(s.targets).filter((x) => exists(x) || recent(x));
    return {
      lastDir: typeof s.lastDir === "string" ? s.lastDir : undefined,
      targets,
      folders: strs(s.folders).filter(exists),
      at: Object.fromEntries(targets.filter(recent).map((x) => [x, at[x]])),
    };
  } catch {
    return { targets: [], folders: [], at: {} };
  }
}
export const store = loadStore();
export function saveStore() {
  try {
    fs.mkdirSync(STORE_DIR, { recursive: true });
    store.targets = store.targets.slice(-500);
    const keep = new Set(store.targets);
    store.at = Object.fromEntries(Object.entries(store.at ?? {}).filter(([k, v]) => keep.has(k) && Date.now() - v < RECENT_MS));
    store.folders = store.folders.slice(-50);
    fs.writeFileSync(STORE, JSON.stringify(store));
  } catch {}
}
export const norm = (p) => path.resolve(p).toLowerCase();
const stem = (p) => norm(p).slice(0, norm(p).length - path.extname(p).length);

// 시크릿 창에서 고른 위치는 디스크(companion.json)에 쓰지 않고 이 프로세스 메모리에만 둔다.
// 브라우저가 컴패니언을 끝내면 함께 사라진다.
const temp = { targets: [], folders: [] };

/** 고른(저장한) 파일 경로를 기억한다. temp: 시크릿 창 작업 (메모리에만) */
export function rememberTarget(p, { temp: priv = false } = {}) {
  if (priv) {
    temp.targets.push(path.resolve(p));
    temp.targets = temp.targets.slice(-500);
    return;
  }
  store.targets = store.targets.filter((x) => norm(x) !== norm(p));
  store.targets.push(path.resolve(p));
  (store.at ??= {})[path.resolve(p)] = Date.now();
  saveStore();
}
const allTargets = () => [...store.targets, ...temp.targets];
const allFolders = () => [...store.folders, ...temp.folders];
/** 저장 창에서 고른(또는 그 위치에 저장한) 파일인가 */
export const isRememberedTarget = (p) => allTargets().some((x) => norm(x) === norm(p));
/**
 * 저장 창에서 고른 경로인가 (확장자만 다른 것은 허용: 실제 결과 형식이 다를 수 있음).
 * "file": 파일 저장 창에서 고른 경로 (같은 이름 덮어쓰기는 그 창에서 이미 확인받음)
 * "folder": 폴더 선택 창에서 고른 폴더 바로 아래 (대기열 모두 받기). 이미 있는 파일은 덮어쓰지 않는다
 */
export function chosenTarget(p) {
  if (!p || !path.isAbsolute(String(p))) return false;
  if (allTargets().some((x) => stem(x) === stem(String(p)))) return "file";
  const dir = norm(path.dirname(String(p)));
  return allFolders().some((f) => norm(f) === dir) ? "folder" : false;
}

/** 폴더 선택 창에서 고른 폴더를 기억한다. last: 다음 창을 이 폴더에서 연다. temp: 시크릿 창 작업 (메모리에만, 마지막 폴더도 바꾸지 않음) */
export function rememberFolder(dir, { last = true, temp: priv = false } = {}) {
  if (priv) {
    temp.folders.push(dir);
    temp.folders = temp.folders.slice(-50);
    return;
  }
  if (last) store.lastDir = dir;
  store.folders = store.folders.filter((x) => norm(x) !== norm(dir));
  store.folders.push(dir);
  saveStore();
}

/** 저장 창을 처음 열 폴더: 마지막으로 고른 폴더, 없으면 fallback */
export function startDir(fallback) {
  return store.lastDir && fs.existsSync(store.lastDir) ? store.lastDir : fallback;
}
