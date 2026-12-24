// 세그먼트 바이트를 받아 컨테이너를 판별하고, 이어 붙일 수 있는 하나의 파일로 기록한다.
//  - MPEG-TS / ADTS AAC → mux.js로 fMP4 변환
//  - fMP4 / WebM → init 한 번 + 조각을 그대로 이어 붙임
//  - 그 밖 → 원본 그대로 이어 붙임
import muxjs from "mux.js";
import type { SinkFile } from "./opfs";
import { TimelineFixer } from "./timeline";

export type Container = "ts" | "aac" | "fmp4" | "webm" | "raw";

const MP4_BOXES = new Set(["ftyp", "styp", "moof", "moov", "sidx", "emsg", "prft", "free", "mdat", "skip"]);

/** MPEG-TS 패킷 크기와 패킷 첫 바이트(동기 바이트) */
const TS_PACKET = 188;
const TS_SYNC = 0x47;
/** 형식을 판별할 때 보는 앞부분 길이 */
export const SNIFF_BYTES = 4096;

/** TS 패킷이 시작하는 위치: 동기 바이트가 패킷 간격으로 세 번 이어지는 첫 곳 */
export function findTsStart(d: Uint8Array): number {
  const lim = Math.min(d.length - 2 * TS_PACKET, SNIFF_BYTES);
  for (let i = 0; i < lim; i++) if (d[i] === TS_SYNC && d[i + TS_PACKET] === TS_SYNC && d[i + 2 * TS_PACKET] === TS_SYNC) return i;
  if (d.length >= TS_PACKET && d[0] === TS_SYNC) return 0;
  return -1;
}

export function sniff(d: Uint8Array): Container {
  if (d.length >= 8) {
    const box = String.fromCharCode(d[4], d[5], d[6], d[7]);
    if (MP4_BOXES.has(box)) return "fmp4";
  }
  if (d.length >= 4 && d[0] === 0x1a && d[1] === 0x45 && d[2] === 0xdf && d[3] === 0xa3) return "webm";
  if (findTsStart(d) >= 0) return "ts";
  let o = 0;
  if (d.length > 10 && d[0] === 0x49 && d[1] === 0x44 && d[2] === 0x33) {
    // ID3 태그 건너뛰기
    o = 10 + ((d[6] & 0x7f) << 21) + ((d[7] & 0x7f) << 14) + ((d[8] & 0x7f) << 7) + (d[9] & 0x7f);
  }
  if (d.length > o + 2 && d[o] === 0xff && (d[o + 1] & 0xf6) === 0xf0) return "aac";
  return "raw";
}

const VIDEO_ENTRIES = ["avc1", "avc3", "hvc1", "hev1", "vp09", "av01", "dvh1", "dvhe"];
const AUDIO_ENTRIES = ["mp4a", "ac-3", "ec-3", "Opus", "fLaC", "alac"];
/** init 안 샘플 설명의 핵심(코덱 종류, 해상도, 음성 채널·샘플레이트)만 모은 서명.
 *  이 값이 같으면 다음 구간을 첫 init 그대로 이어 붙여도 재생에 문제가 없다. */
export function codecSignature(d: Uint8Array): string {
  const parts: string[] = [];
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  for (let i = 4; i + 36 <= d.length; i++) {
    const t = String.fromCharCode(d[i], d[i + 1], d[i + 2], d[i + 3]);
    const base = i + 4; // 상자 머리(크기+종류) 다음
    if (VIDEO_ENTRIES.includes(t)) parts.push(`${t}:${dv.getUint16(base + 24)}x${dv.getUint16(base + 26)}`);
    else if (AUDIO_ENTRIES.includes(t)) parts.push(`${t}:${dv.getUint16(base + 16)}ch:${dv.getUint16(base + 24)}Hz`);
  }
  return parts.join("|");
}

export class TrackSink {
  container?: Container;
  private transmuxer: any;
  private initWritten = false;
  private lastInitKey?: string;
  private initSig?: string;
  private timeline = new TimelineFixer();
  private _warnings: string[] = [];
  get warnings(): string[] {
    return [...this._warnings, ...this.timeline.warnings];
  }
  /** fMP4 변환 결과에 실제로 들어간 트랙 종류 */
  hasVideo = false;
  hasAudio = false;

  constructor(public file: SinkFile, public role: "muxed" | "video" | "audio") {}

  /** init 세그먼트(fMP4/WebM). 같은 init은 한 번만 쓴다 */
  writeInit(key: string, data: Uint8Array) {
    if (this.lastInitKey === key) return;
    if (this.lastInitKey && this.lastInitKey !== key) {
      this.lastInitKey = key;
      // 주소만 다르고 코덱 설정(stsd)이 같으면 그대로 이어 붙여도 된다
      if (codecSignature(data) !== this.initSig) {
        this._warnings.push("중간에 영상 형식(해상도·코덱)이 다른 구간이 있습니다 (광고 등). 그 구간은 깨져 보일 수 있습니다.");
      }
      return;
    }
    this.lastInitKey = key;
    this.initSig = codecSignature(data);
    if (!this.container) this.container = sniff(data) === "webm" ? "webm" : "fmp4";
    if (this.container === "fmp4") this.timeline.readInit(data);
    this.file.write(data);
    this.initWritten = true;
  }

  addWarning(w: string) {
    this._warnings.push(w);
  }

  /** 다음 세그먼트부터 새 구간 (HLS 불연속) */
  markDiscontinuity() {
    this.timeline.markDiscontinuity();
    // mux.js는 구간이 바뀌면 시각이 되돌아간 프레임을 버리므로 새 변환기로 시작한다
    if (this.transmuxer) {
      this.transmuxer.dispose?.();
      this.transmuxer = undefined;
    }
  }

  write(data: Uint8Array) {
    if (!this.container) this.container = sniff(data);
    switch (this.container) {
      case "ts":
      case "aac":
        this.pushTransmux(data);
        break;
      case "fmp4":
        if (sniff(data) === "fmp4" && !this.initWritten) {
          // init 없이 moov가 세그먼트 안에 들어 있는 경우
          this.timeline.readInit(data);
        }
        this.file.write(this.timeline.process(data));
        break;
      default:
        this.file.write(data);
    }
  }

  private pushTransmux(data: Uint8Array) {
    if (!this.transmuxer) {
      this.transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: true, remux: true });
      this.transmuxer.on("data", (seg: any) => {
        if (!this.initWritten) {
          const init = new Uint8Array(seg.initSegment);
          this.timeline.readInit(init);
          this.file.write(init);
          this.initWritten = true;
          const types: string[] = (seg.info?.tracks ?? seg.tracks ?? []).map((t: any) => t.type);
          if (seg.type === "combined" || seg.type === "video" || types.includes("video")) this.hasVideo = true;
          if (seg.type === "combined" || seg.type === "audio" || types.includes("audio")) this.hasAudio = true;
        }
        this.file.write(this.timeline.process(new Uint8Array(seg.data)));
      });
    }
    if (this.container === "ts") {
      const s = findTsStart(data);
      if (s > 0) data = data.subarray(s); // 앞에 붙은 가짜 헤더(이미지 등) 제거
    }
    this.transmuxer.push(data);
    this.transmuxer.flush();
  }

  async close() {
    await this.file.close();
  }
}
