// 배포·설치에 들어가는 컴패니언 파일 목록 (bundle.mjs, sign-firefox.mjs, setup.mjs가 함께 쓴다).
// 새 파일을 만들면 여기에 넣어야 설치본에 복사된다. 등록 때 생기는 vidkeep-host.cmd·manifests와 시험 파일은 넣지 않는다.
export const COMPANION_FILES = [
  "host.mjs",
  "dialogs.mjs",
  "targets.mjs",
  "mcp-pipe.mjs",
  "lib.mjs",
  "sites.mjs",
  "recorder.mjs",
  "mcp.mjs",
  "install.mjs",
  "setup.mjs",
  "files.mjs",
  "chrome-key.mjs",
  "chrome-key.pub.b64",
];
