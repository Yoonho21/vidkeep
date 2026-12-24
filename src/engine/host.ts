// 엔진 호스트: 다운로드 워커를 띄우고, 결과 파일로 blob: URL을 만든다.
// Chrome에서는 offscreen 문서, Firefox에서는 백그라운드 페이지 안에서 동작한다(둘 다 DOM 문서).
import type { EngineCommand, EngineEvent, WorkerOut } from "../shared/messages";
import { api } from "../shared/util";
import { KEEP_RECORDING_FILES_MS, KEEP_RESUME_FILES_MS } from "./limits";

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

  /**
   * 이전 실행에서 남은 임시 파일 정리.
   * "vkr-"(이어받기용 단일 파일)는 브라우저를 다시 켠 뒤 이어받을 수 있게 남긴다. 백그라운드가 목록에서 지울 때 지우고,
   * 기록을 잃어 남은 것은 14일이 지나면 지운다.
   * "vkl-"(생방송 녹화의 트랙 파일)는 브라우저가 갑자기 꺼졌을 때 백그라운드가 복구(recover)하도록 남긴다. 3일이 지나면 지운다.
   * "vka-"(탭 소리 녹음 WAV)도 같은 이유로 남겨 두고 3일이 지나면 지운다.
   */
  private async cleanup() {
    try {
      const dir = await navigator.storage.getDirectory();
      const old = Date.now() - KEEP_RESUME_FILES_MS;
      const oldLive = Date.now() - KEEP_RECORDING_FILES_MS;
      for await (const [name, h] of (dir as any).entries()) {
        const n = String(name);
        if (n.startsWith("vk-")) await dir.removeEntry(n).catch(() => {});
        else if (n.startsWith("vkr-") || n.startsWith("vkl-") || n.startsWith("vka-")) {
          const f = await (h as FileSystemFileHandle).getFile().catch(() => undefined);
          if (f && f.lastModified < (n.startsWith("vkr-") ? old : oldLive)) await dir.removeEntry(n).catch(() => {});
        }
      }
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
      case "recover":
        this.worker.postMessage({ cmd: "recover", jobId: c.jobId, roles: c.roles, ext: c.ext, audioOnly: c.audioOnly });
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
