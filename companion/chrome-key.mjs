// 개인용 Chrome/Brave 빌드의 고정 확장 ID용 공개키.
// 압축 해제 설치는 폴더 경로로 ID가 정해지는데, manifest의 "key"를 넣으면 어디서 불러와도 같은 ID가 된다.
// 컴패니언은 이 ID의 확장만 연결을 허용한다.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "chrome-key.pub.b64");

export function readPublicKey() {
  if (!fs.existsSync(file)) {
    // 개인 키는 확장 ID를 고정하는 데만 쓰이므로 보관하지 않는다 (.crx 서명에는 쓰지 않음)
    const { publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    fs.writeFileSync(file, publicKey.export({ type: "spki", format: "der" }).toString("base64"));
  }
  return fs.readFileSync(file, "utf8").trim();
}

export function chromeIdFromKey(b64) {
  const hex = crypto.createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode("a".charCodeAt(0) + parseInt(c, 16))).join("");
}

/** 개인용 Chrome/Brave 빌드의 확장 ID (공개키에서 계산) */
export function chromeExtensionId() {
  return chromeIdFromKey(readPublicKey());
}

/** Firefox 빌드의 확장 ID (manifest의 browser_specific_settings.gecko.id) */
export const FIREFOX_ID = "vidkeep@local.dev";
