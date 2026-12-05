// libav.js(FFmpeg WASM, remux-cli 변형)로 트랙 파일들을 재인코딩 없이 하나의 파일로 합친다.
import type { SinkFile } from "./opfs";
import { createSink } from "./opfs";

let libavPromise: Promise<any> | undefined;
function libavBase(): string {
  return new URL("../vendor/libav", self.location.href).href;
}
async function getLibav(): Promise<any> {
  if (!libavPromise) {
    libavPromise = (async () => {
      const base = libavBase();
      (self as any).LibAV = { base };
      const mod: any = await import(/* @vite-ignore */ `${base}/libav-remux-cli.mjs`);
      const LibAV = mod.default ?? mod;
      return LibAV.LibAV({ noworker: true, nothreads: true, base });
    })();
    libavPromise.catch(() => (libavPromise = undefined));
  }
  return libavPromise;
}

export interface RemuxInput {
  file: SinkFile;
  role: "muxed" | "video" | "audio";
}

let seq = 0;

// libav 인스턴스 하나를 모든 작업이 함께 쓴다. FFmpeg 명령은 동시에 두 개를 돌릴 수 없고(onwrite도 하나뿐)
// 겹치면 WASM 메모리가 깨지므로, 병합은 한 번에 하나씩 차례로 실행한다 (내려받기는 계속 동시에 진행).
let chain: Promise<unknown> = Promise.resolve();

/** 성공하면 결과 파일(SinkFile, 닫힘 상태)을 돌려준다 */
export function remux(inputs: RemuxInput[], outName: string, format: "mp4" | "matroska" | "webm" | "ipod", audioOnly: boolean): Promise<SinkFile> {
  const run = chain.then(() => remuxOne(inputs, outName, format, audioOnly));
  chain = run.catch(() => {});
  return run;
}

async function remuxOne(inputs: RemuxInput[], outName: string, format: "mp4" | "matroska" | "webm" | "ipod", audioOnly: boolean): Promise<SinkFile> {
  const av = await getLibav();
  const out = await createSink(outName);
  const id = ++seq;
  const names: string[] = [];
  const devName = `out${id}`;
  try {
    for (let i = 0; i < inputs.length; i++) {
      const n = `in${id}_${i}`;
      await av.mkreadaheadfile(n, await inputs[i].file.blob());
      names.push(n);
    }
    await av.mkwriterdev(devName);
    av.onwrite = (name: string, pos: number, buf: Uint8Array) => {
      if (name === devName) out.write(new Uint8Array(buf), pos);
    };
    const args: string[] = ["-hide_banner", "-loglevel", "error", "-nostdin"];
    for (const n of names) args.push("-i", n);
    const vi = inputs.findIndex((t) => t.role === "video");
    const ai = inputs.findIndex((t) => t.role === "audio");
    if (audioOnly) {
      args.push("-map", `${ai >= 0 ? ai : 0}:a:0`, "-vn");
    } else if (vi >= 0 && ai >= 0) {
      args.push("-map", `${vi}:v:0`, "-map", `${ai}:a:0?`);
    } else {
      args.push("-map", "0:v?", "-map", "0:a?");
    }
    args.push("-c", "copy", "-avoid_negative_ts", "make_zero", "-f", format, "-y", devName);
    const ret = await av.ffmpeg(...args);
    if (ret !== 0) throw new Error(`FFmpeg 리먹싱 실패 (코드 ${ret}, 형식 ${format})`);
    await out.close();
    if (out.size < 1024) throw new Error("병합 결과가 비어 있습니다");
    return out;
  } catch (e) {
    await out.remove();
    // WASM 내부 오류(메모리 접근 등) 뒤에는 인스턴스가 망가졌을 수 있으므로 다음 병합 때 새로 만든다
    if (!(e instanceof Error && /리먹싱 실패|비어 있습니다/.test(e.message))) libavPromise = undefined;
    throw e;
  } finally {
    for (const n of names) await av.unlinkreadaheadfile(n).catch(() => {});
    await av.unlink(devName).catch(() => {});
    av.onwrite = undefined;
  }
}
