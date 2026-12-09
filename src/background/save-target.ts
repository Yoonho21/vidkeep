// 저장 위치를 미리 고른 작업(개인용 빌드)의 마무리: 컴패니언이 고른 위치에 직접 쓰거나 옮긴다.
// 브라우저 다운로드(chrome.downloads)를 거치면 브라우저의 "저장 위치 확인" 설정 때문에 창이 한 번 더 뜨기 때문
import { api } from "../shared/util";
import { companionCall } from "./companion";
import { changed, JobInternal } from "./store";

/** 다운로드 폴더에 받은 파일을 사용자가 미리 고른 위치로 옮긴다 (실패하면 경고만 남기고 그대로 둔다) */
export async function moveToTarget(j: JobInternal) {
  const id = j.downloadId!;
  try {
    const [d] = await api.downloads.search({ id });
    if (!d?.filename) throw new Error("받은 파일 경로를 알 수 없습니다.");
    const r = await companionCall<{ path: string }>("move", { from: d.filename, to: j.targetPath, unique: !!j.uniqueTarget, private: !!j.incognito });
    j.localPath = r.path;
    j.downloadId = undefined;
    // 파일은 옮겼으므로 브라우저 다운로드 기록만 지운다 (파일은 지우지 않음)
    await api.downloads.erase({ id }).catch(() => {});
  } catch (e: any) {
    j.warnings = [...(j.warnings ?? []), `고른 위치로 옮기지 못해 다운로드 폴더에 두었습니다: ${String(e?.message ?? e)}`];
  }
}

/** 컴패니언에 한 번에 넘기는 크기 */
const WRITE_CHUNK_BYTES = 4 * 1024 * 1024;
/** 조각 하나를 쓰는 데 기다리는 최대 시간 (느린 외장 디스크·네트워크 드라이브) */
const WRITE_CHUNK_TIMEOUT_MS = 5 * 60_000;

function toBase64(u8: Uint8Array): string {
  const native = (u8 as any).toBase64;
  if (typeof native === "function") return native.call(u8);
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000) as unknown as number[]);
  return btoa(s);
}

/** 엔진 결과 파일(OPFS, 없으면 blob: URL)을 연다 */
async function openResult(opfsName: string, blobUrl: string, size: number): Promise<Blob> {
  try {
    const dir = await navigator.storage.getDirectory();
    const f = await (await dir.getFileHandle(opfsName)).getFile();
    if (f.size === size) return f;
  } catch {
    /* OPFS가 아니면 blob: URL로 */
  }
  return (await fetch(blobUrl)).blob();
}

/**
 * 엔진 결과를 컴패니언에 조각으로 보내 고른 위치에 쓴다.
 * "done": 다 씀(호출한 쪽이 작업을 끝냄), "canceled": 취소됨(호출한 쪽이 엔진 결과를 놓음)
 * "fallback": 컴패니언이 이 기능을 모름(옛 버전) → 브라우저 다운로드로 저장
 */
export async function writeToTarget(j: JobInternal, opfsName: string, blobUrl: string, ext: string, size: number): Promise<"done" | "canceled" | "fallback"> {
  let handle: string | undefined;
  try {
    const blob = await openResult(opfsName, blobUrl, size);
    try {
      const r = await companionCall<{ handle: string }>("writeOpen", { target: j.targetPath, unique: !!j.uniqueTarget, ext, private: !!j.incognito });
      handle = r.handle;
    } catch (err: any) {
      if (/알 수 없는 명령/.test(String(err?.message))) return "fallback";
      throw err;
    }
    j.bytes = 0;
    for (let off = 0; off < blob.size; off += WRITE_CHUNK_BYTES) {
      if ((j.state as string) === "canceled") {
        await companionCall("writeClose", { handle, abort: true }).catch(() => {});
        return "canceled";
      }
      const part = new Uint8Array(await blob.slice(off, off + WRITE_CHUNK_BYTES).arrayBuffer());
      await companionCall("writeChunk", { handle, data: toBase64(part) }, WRITE_CHUNK_TIMEOUT_MS);
      j.bytes = Math.min(blob.size, off + part.length);
      j.percent = blob.size ? (j.bytes / blob.size) * 100 : 100;
      changed();
    }
    const r = await companionCall<{ path: string }>("writeClose", { handle });
    handle = undefined;
    j.localPath = r.path;
    j.bytes = blob.size;
    return "done";
  } catch (err: any) {
    if (handle) await companionCall("writeClose", { handle, abort: true }).catch(() => {});
    if ((j.state as string) === "canceled") return "canceled";
    // 받은 결과를 버리지 않도록 브라우저 다운로드로라도 저장한다
    j.bytes = size;
    j.warnings = [...(j.warnings ?? []), `고른 위치에 바로 쓰지 못해 브라우저 다운로드로 저장합니다: ${String(err?.message ?? err)}`];
    changed();
    return "fallback";
  }
}
