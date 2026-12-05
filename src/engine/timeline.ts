// fMP4 조각의 시작 시각(tfdt)을 고쳐 불연속 구간(HLS #EXT-X-DISCONTINUITY: 인트로·광고·이어 붙인 영상)을
// 앞 구간이 끝난 지점에 이어 붙인다. 고치지 않으면 새 구간의 시각이 0 근처로 되돌아가
// 앞부분과 겹치면서 영상이 잘리거나 멈춘다.
//
// 상자 구조: moov/trak(tkhd: track_ID, mdia/mdhd: timescale), moov/mvex/trex(기본 샘플 길이)
//            moof/traf(tfhd, tfdt, trun)

interface TrackTime {
  timescale: number;
  defaultDuration: number;
  /** 지금까지 쓴 마지막 샘플의 끝 (트랙 단위, 보정 후) */
  end?: number;
  /** 원래 시각에 더할 값 (트랙 단위) */
  offset: number;
  /** 새 구간이 시작됐는데 이 트랙은 아직 보정값을 받지 못함 */
  pending: boolean;
}


function u32(d: DataView, o: number) {
  return d.getUint32(o);
}
function type(d: Uint8Array, o: number) {
  return String.fromCharCode(d[o + 4], d[o + 5], d[o + 6], d[o + 7]);
}
/** [시작, 크기, 종류] 목록. 크기가 이상하면 거기서 멈춘다 */
function* boxes(d: Uint8Array, dv: DataView, start: number, end: number): Generator<[number, number, string]> {
  let o = start;
  while (o + 8 <= end) {
    let size = u32(dv, o);
    let hdr = 8;
    if (size === 1) {
      if (o + 16 > end) return;
      size = Number(dv.getBigUint64(o + 8));
      hdr = 16;
    } else if (size === 0) size = end - o;
    if (size < hdr || o + size > end) return;
    yield [o, size, type(d, o)];
    o += size;
  }
}

export class TimelineFixer {
  private tracks = new Map<number, TrackTime>();
  /** 현재 구간의 보정값(초). 구간의 첫 조각에서 정해진다 */
  private periodShiftSec?: number;
  private discPending = false;
  warnings = new Set<string>();
  /** 실제로 보정한 불연속 구간 수 */
  fixedPeriods = 0;

  private track(id: number): TrackTime {
    let t = this.tracks.get(id);
    if (!t) this.tracks.set(id, (t = { timescale: 90000, defaultDuration: 0, offset: 0, pending: false }));
    return t;
  }

  /** init(moov)에서 트랙별 timescale과 기본 샘플 길이를 읽는다 */
  readInit(data: Uint8Array) {
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (const [mo, ms, mt] of boxes(data, dv, 0, data.length)) {
      if (mt !== "moov") continue;
      for (const [to, ts, tt] of boxes(data, dv, mo + 8, mo + ms)) {
        if (tt === "trak") {
          let id = 0;
          let scale = 0;
          for (const [bo, bs, bt] of boxes(data, dv, to + 8, to + ts)) {
            if (bt === "tkhd") id = u32(dv, bo + 8 + 4 + (data[bo + 8] === 1 ? 16 : 8));
            if (bt === "mdia")
              for (const [ho, , ht] of boxes(data, dv, bo + 8, bo + bs)) if (ht === "mdhd") scale = u32(dv, ho + 8 + 4 + (data[ho + 8] === 1 ? 16 : 8));
          }
          if (id && scale) this.track(id).timescale = scale;
        } else if (tt === "mvex") {
          for (const [xo, , xt] of boxes(data, dv, to + 8, to + ts)) if (xt === "trex") this.track(u32(dv, xo + 12)).defaultDuration = u32(dv, xo + 20);
        }
      }
    }
  }

  /** 다음 조각부터 새 구간이다 (HLS 불연속 표시) */
  markDiscontinuity() {
    if (![...this.tracks.values()].some((t) => t.end !== undefined)) return; // 아직 아무것도 안 썼으면 보정할 필요 없음
    this.discPending = true;
  }

  private startPeriod() {
    this.discPending = false;
    this.periodShiftSec = undefined;
    for (const t of this.tracks.values()) t.pending = true;
    this.fixedPeriods++;
  }

  /** 지금까지 쓴 부분의 끝(초) — 새 구간은 여기서 시작한다 */
  private endSec() {
    let e = 0;
    for (const t of this.tracks.values()) if (t.end !== undefined) e = Math.max(e, t.end / t.timescale);
    return e;
  }

  /** 조각 바이트(styp/sidx/moof/mdat …)의 tfdt를 제자리에서 고친다 */
  process(data: Uint8Array): Uint8Array {
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (this.discPending) this.startPeriod();
    for (const [mo, ms, mt] of boxes(data, dv, 0, data.length)) {
      if (mt !== "moof") continue;
      for (const [fo, fs, ft] of boxes(data, dv, mo + 8, mo + ms)) {
        if (ft === "traf") this.fixTraf(data, dv, fo, fs);
      }
    }
    return data;
  }

  private fixTraf(data: Uint8Array, dv: DataView, start: number, size: number) {
    let id = 0;
    let defDur = 0;
    let tfdtAt = -1;
    let tfdtV1 = false;
    let dur = 0;
    for (const [bo, , bt] of boxes(data, dv, start + 8, start + size)) {
      if (bt === "tfhd") {
        const flags = u32(dv, bo + 8) & 0xffffff;
        id = u32(dv, bo + 12);
        let p = bo + 16;
        if (flags & 0x01) p += 8;
        if (flags & 0x02) p += 4;
        if (flags & 0x08) defDur = u32(dv, p);
      } else if (bt === "tfdt") {
        tfdtAt = bo + 12;
        tfdtV1 = data[bo + 8] === 1;
      } else if (bt === "trun") {
        const flags = u32(dv, bo + 8) & 0xffffff;
        const count = u32(dv, bo + 12);
        let p = bo + 16;
        if (flags & 0x01) p += 4;
        if (flags & 0x04) p += 4;
        const per = (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0);
        if (flags & 0x100) for (let i = 0; i < count; i++) dur += u32(dv, p + i * per);
        else dur += count * (defDur || this.tracks.get(id)?.defaultDuration || 0);
      }
    }
    if (!id || tfdtAt < 0) return;
    const t = this.track(id);
    const orig = tfdtV1 ? Number(dv.getBigUint64(tfdtAt)) : u32(dv, tfdtAt);

    // 표시 없는 시각 되돌아감은 보정하지 않는다: 원본에 영상이 빠진 구간이 있으면 변환기가 늦게 내보낸
    // 조각이 뒤로 간 것처럼 보여 오판하고, 그 결과 공백이 더 커진다 (Dailymotion 실측).
    if (t.pending) {
      if (this.periodShiftSec === undefined) this.periodShiftSec = this.endSec() - orig / t.timescale;
      t.offset = Math.round(this.periodShiftSec * t.timescale);
      t.pending = false;
    }
    let fixed = orig + t.offset;
    if (fixed < 0) {
      t.offset -= fixed;
      fixed = 0;
    }
    if (fixed !== orig) {
      if (tfdtV1) dv.setBigUint64(tfdtAt, BigInt(fixed));
      else if (fixed <= 0xffffffff) dv.setUint32(tfdtAt, fixed);
      else this.warnings.add("시각 보정값이 너무 커서 일부 구간을 보정하지 못했습니다.");
    }
    t.end = fixed + dur;
  }
}
