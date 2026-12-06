// e2e 시험용: 브라우저가 실제로 띄우는 컴패니언은 레지스트리(Chrome 키)에 등록된 것이다.
// 설치 프로그램으로 설치했으면 개발 폴더가 아니라 설치본이 돌므로, 버전이 다르면 경고한다.
// (개발 폴더 것으로 시험하려면 npm run companion:install, 끝나면 설치.cmd로 되돌리기)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const versionOf = (dir) => {
  try {
    return fs.readFileSync(path.join(dir, "host.mjs"), "utf8").match(/const VERSION = "([^"]+)"/)?.[1];
  } catch {
    return undefined;
  }
};

/** 개발 폴더의 컴패니언 버전 */
export const DEV_COMPANION_VERSION = versionOf(path.join(root, "companion"));

/** 등록된 컴패니언 폴더와 버전. 개발 폴더와 다르면 경고를 찍는다 */
export function checkRegisteredCompanion() {
  let dir;
  try {
    const out = execFileSync("reg", ["query", "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.vidkeep.ytdlp", "/ve"], { encoding: "utf8" });
    const man = out.match(/REG_SZ\s+(.+?)\s*$/m)?.[1];
    dir = man && path.dirname(JSON.parse(fs.readFileSync(man, "utf8")).path);
  } catch {
    console.log("경고: 컴패니언이 등록되어 있지 않습니다 (npm run companion:install).");
    return {};
  }
  const version = versionOf(dir);
  const same = path.resolve(dir).toLowerCase() === path.join(root, "companion").toLowerCase();
  if (!same && version !== DEV_COMPANION_VERSION)
    console.log(`경고: 시험은 등록된 컴패니언 ${version} (${dir})으로 돕니다. 개발 폴더는 ${DEV_COMPANION_VERSION}입니다.`);
  else if (!same) console.log(`참고: 등록된 컴패니언은 설치본 ${dir} (버전 ${version}, 개발 폴더와 같음)`);
  return { dir, version, same };
}
