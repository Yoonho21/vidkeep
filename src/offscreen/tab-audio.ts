// 탭 소리 녹음기 (Chrome offscreen 문서).
// tabCapture가 넘겨준 탭 소리를 MediaStreamTrackProcessor로 받아 float 샘플 그대로 WAV에 쓴다.
//  - AudioContext를 거치지 않는다: 거치면 AudioContext의 샘플링 레이트로 한 번 더 바뀔 수 있다.
//  - 정수로 바꾸지 않는다: 32비트 float로 저장해 음량이 1을 넘는 부분도 잘리지 않는다.
//  - 탭 소리를 녹음하면 그 탭의 소리가 스피커로 나오지 않으므로, 받은 소리를 <audio>로 다시 들려준다(녹음에는 영향 없음).
import type { TabAudioCommand, TabAudioEvent, TabAudioResult } from "../shared/messages";
import { interleaveF32, WAV_F32_HEADER_BYTES, WAV_MAX_BYTES, wavF32Header } from "../shared/wav";

/** 조각 시각이 이만큼 넘게 건너뛰면 "건너뜀"으로 센다 (시각의 흔들림은 무시) */
const GAP_TOLERANCE_SEC = 0.05;

/**
 * 아직 읽지 않은 소리 조각을 몇 개까지 쌓아 둘지. 넘치면 브라우저가 오래된 조각을 버린다.
 * 조각 하나는 약 10 ms라 200개면 약 2초: 문서가 잠깐 바빠도 버려지지 않게 넉넉히 둔다
 */
const PROCESSOR_MAX_BUFFER = 200;

interface Rec {
  recId: string;
  stream: MediaStream;
  track: MediaStreamTrack;
  monitor: HTMLAudioElement;
  file: FileSystemFileHandle;
  writable: FileSystemWritableFileStream;
  opfsName: string;
  reader?: ReadableStreamDefaultReader<AudioData>;
  sampleRate: number;
  channels: number;
  frames: number;
  bytes: number;
  gaps: number;
  peak: number;
  /** 다음 조각이 시작해야 할 시각(µs) */
  nextTs?: number;
  /** 파일 쓰기를 순서대로 잇는다 */
  chain: Promise<void>;
  stopping?: Promise<TabAudioResult>;
  reason?: string;
}

const recs = new Map<string, Rec>();
const blobUrls = new Map<string, string>();
export const tabAudioName = (recId: string) => `vka-${recId}.wav`;

export class TabAudioRecorder {
  constructor(private emit: (e: TabAudioEvent) => void) {}

  async handle(c: TabAudioCommand): Promise<unknown> {
    switch (c.cmd) {
      case "start":
        await this.start(c.recId, c.streamId);
        return true;
      case "stop": {
        const r = recs.get(c.recId);
        if (!r) throw new Error("진행 중인 녹음이 없습니다.");
        return this.finish(r);
      }
      case "release": {
        const url = blobUrls.get(c.recId);
        if (url) URL.revokeObjectURL(url);
        blobUrls.delete(c.recId);
        const dir = await navigator.storage.getDirectory();
        await dir.removeEntry(tabAudioName(c.recId)).catch(() => {});
        return true;
      }
      case "list":
        return [...recs.keys()];
      default:
        return false;
    }
  }

  private async start(recId: string, streamId: string) {
    if (recs.has(recId)) return;
    if (typeof MediaStreamTrackProcessor === "undefined") throw new Error("이 브라우저는 소리 조각을 직접 받을 수 없습니다 (MediaStreamTrackProcessor 없음).");
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        // 탭 소리는 원래 소리 보정(에코 제거 등)을 하지 않지만, 확실히 꺼 둔다
        mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId, echoCancellation: false },
      } as any,
      video: false,
    });
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error("탭 소리를 받을 수 없습니다.");
    const monitor = new Audio();
    monitor.srcObject = stream;
    monitor.play().catch(() => {});

    const opfsName = tabAudioName(recId);
    const dir = await navigator.storage.getDirectory();
    const file = await dir.getFileHandle(opfsName, { create: true });
    const writable = await file.createWritable({ keepExistingData: false });
    const s = track.getSettings();
    const r: Rec = {
      recId,
      stream,
      track,
      monitor,
      file,
      writable,
      opfsName,
      sampleRate: Number(s.sampleRate) || 0,
      channels: Number(s.channelCount) || 0,
      frames: 0,
      bytes: 0,
      gaps: 0,
      peak: 0,
      chain: Promise.resolve(),
    };
    // 크기 칸은 끝낼 때 다시 쓴다
    r.chain = writable.write(wavF32Header(r.sampleRate || 48000, r.channels || 2, 0) as any);
    recs.set(recId, r);
    track.addEventListener("ended", () => this.selfStop(r, "탭이 닫히거나 녹음이 끊겨 끝냈습니다."));
    this.pump(r).catch((e) => this.selfStop(r, `녹음 중 오류: ${e?.message ?? e}`));
  }

  private async pump(r: Rec) {
    // TypeScript의 정의는 워커용(트랙을 넘겨받는 형태)뿐이라, 문서에서 트랙을 바로 넘기는 Chrome 형태로 부른다
    const processor: { readable: ReadableStream<AudioData> } = new (MediaStreamTrackProcessor as any)({ track: r.track, maxBufferSize: PROCESSOR_MAX_BUFFER });
    r.reader = processor.readable.getReader();
    let first = true;
    for (;;) {
      const { value: data, done } = await r.reader.read();
      if (done || !data) return;
      try {
        if (r.stopping) continue;
        if (first) {
          first = false;
          // 실제 형식은 첫 조각에서 정한다 (트랙 설정값보다 정확함)
          r.sampleRate = data.sampleRate;
          r.channels = data.numberOfChannels;
          this.emit({ ev: "format", recId: r.recId, sampleRate: r.sampleRate, channels: r.channels });
        } else if (data.sampleRate !== r.sampleRate) {
          // 출력 장치가 바뀌는 등으로 레이트가 달라지면 한 WAV에 이어 쓸 수 없다
          this.selfStop(r, `샘플링 레이트가 ${r.sampleRate} Hz에서 ${data.sampleRate} Hz로 바뀌어 녹음을 끝냈습니다.`);
          continue;
        }
        this.take(r, data);
      } finally {
        data.close();
      }
    }
  }

  private take(r: Rec, data: AudioData) {
    const n = data.numberOfFrames;
    // 조각 시각이 건너뛴 곳은 세기만 한다. 시험해 보니 시각만 건너뛰고 소리는 이어진 경우가 있어,
    // 무음을 끼워 넣으면 오히려 멀쩡한 소리를 망친다 (test/e2e-tabaudio.mjs)
    if (r.nextTs != null && (data.timestamp - r.nextTs) / 1e6 > GAP_TOLERANCE_SEC) r.gaps++;
    r.nextTs = data.timestamp + (n / r.sampleRate) * 1e6;
    const planes: Float32Array[] = [];
    for (let c = 0; c < r.channels; c++) {
      const p = new Float32Array(n);
      // 채널 수가 도중에 줄면 빈 채널은 무음으로 둔다
      if (c < data.numberOfChannels) data.copyTo(p, { planeIndex: c, format: "f32-planar" });
      for (let i = 0; i < n; i++) {
        const a = Math.abs(p[i]);
        if (a > r.peak) r.peak = a;
      }
      planes.push(p);
    }
    this.write(r, planes, n);
  }

  private write(r: Rec, planes: Float32Array[], frames: number) {
    const bytes = interleaveF32(planes, frames);
    if (WAV_F32_HEADER_BYTES + r.bytes + bytes.length > WAV_MAX_BYTES) {
      this.selfStop(r, "WAV 파일 크기 한도(4 GiB)에 닿아 녹음을 끝냈습니다.");
      return;
    }
    r.frames += frames;
    r.bytes += bytes.length;
    r.chain = r.chain.then(() => r.writable.write(bytes as any));
  }

  /** 스스로 끝날 때: 결과를 백그라운드에 알린다 */
  private selfStop(r: Rec, reason: string) {
    if (r.stopping) return;
    r.reason = reason;
    this.finish(r).then((result) => this.emit({ ev: "ended", result }));
  }

  private finish(r: Rec): Promise<TabAudioResult> {
    r.stopping ??= (async () => {
      r.track.stop();
      r.monitor.pause();
      r.monitor.srcObject = null;
      r.reader?.cancel().catch(() => {});
      const base = { recId: r.recId, sampleRate: r.sampleRate, channels: r.channels, frames: r.frames, gaps: r.gaps, peak: r.peak, reason: r.reason };
      try {
        await r.chain;
        // 머리말의 크기 칸을 실제 값으로 고쳐 쓴다
        await r.writable.write({ type: "write", position: 0, data: wavF32Header(r.sampleRate || 48000, r.channels || 2, r.frames) } as any);
        await r.writable.close();
        recs.delete(r.recId);
        if (!r.frames) return { ...base, error: "녹음된 소리가 없습니다." };
        const blob = await r.file.getFile();
        const url = URL.createObjectURL(blob);
        blobUrls.set(r.recId, url);
        return { ...base, blobUrl: url };
      } catch (e: any) {
        recs.delete(r.recId);
        await r.writable.abort().catch(() => {});
        return { ...base, error: `녹음 파일을 마무리하지 못했습니다: ${e?.message ?? e}` };
      }
    })();
    return r.stopping;
  }
}
