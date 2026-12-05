// 엔진 호스트: 다운로드 워커를 띄우고, 결과 파일로 blob: URL을 만든다.
// Chrome에서는 offscreen 문서, Firefox에서는 백그라운드 페이지 안에서 동작한다(둘 다 DOM 문서).
import type { EngineCommand, EngineEvent, WorkerOut } from "../shared/messages";
import { api } from "../shared/util";

export class EngineHost {
  private worker: Worker;
  private ready: Promise<void>;
  private blobUrls = new Map<string, string>();

  constructor(private emit: (e: EngineEvent) => void) {
    this.worker = new Worker(api.runtime.getURL("engine/worker.js"), { type: "module" });
    this.ready = new Promise((res) => {
      const onFirst = (e: MessageEvent<WorkerOut>) => {
        if (e.data.ev === "progress" && e.data.p.jobId === "__ready__") {
          this.worker.removeEventListener("message", onFirst);
          res();
        }
      };
      this.worker.addEventListener("message", onFirst);
    });
    this.worker.addEventListener("message", (e: MessageEvent<WorkerOut>) => this.onWorker(e.data));
    this.worker.addEventListener("error", (e) => console.error("[VidKeep] 워커 오류", e.message));
    this.cleanup();
  }

  private async cleanup() {
    try {
      const dir = await navigator.storage.getDirectory();
      for await (const [name] of (dir as any).entries()) if (String(name).startsWith("vk-")) await dir.removeEntry(name).catch(() => {});
    } catch {
      /* OPFS 미지원 */
    }
  }

  private async onWorker(m: WorkerOut) {
    if (m.ev === "progress") {
      if (m.p.jobId !== "__ready__") this.emit(m);
      return;
    }
    if (m.ev === "failed") {
      this.emit(m);
      return;
    }
    try {
      let blob: Blob;
      if (m.r.blob) blob = m.r.blob;
      else {
        const dir = await navigator.storage.getDirectory();
        blob = await (await dir.getFileHandle(m.r.opfsName)).getFile();
      }
      const url = URL.createObjectURL(blob);
      this.blobUrls.set(m.r.jobId, url);
      const { blob: _omit, ...r } = m.r;
      this.emit({ ev: "done", r, blobUrl: url });
    } catch (e: any) {
      this.emit({ ev: "failed", jobId: m.r.jobId, error: `결과 파일을 열 수 없습니다: ${e?.message ?? e}` });
    }
  }

  async handle(c: EngineCommand): Promise<unknown> {
    await this.ready;
    switch (c.cmd) {
      case "start":
        this.worker.postMessage({ cmd: "start", plan: c.plan });
        return true;
      case "cancel":
        this.worker.postMessage({ cmd: "cancel", jobId: c.jobId });
        return true;
      case "stopLive":
        this.worker.postMessage({ cmd: "stopLive", jobId: c.jobId });
        return true;
      case "release": {
        const url = c.blobUrl ?? this.blobUrls.get(c.jobId);
        if (url) URL.revokeObjectURL(url);
        this.blobUrls.delete(c.jobId);
        try {
          const dir = await navigator.storage.getDirectory();
          await dir.removeEntry(c.opfsName);
        } catch {
          /* 이미 없음 */
        }
        return true;
      }
      case "ping":
        return true;
      default:
        return false;
    }
  }
}
