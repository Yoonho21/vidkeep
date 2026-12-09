// 32비트 float WAV(WAVE_FORMAT_IEEE_FLOAT) 머리말과 샘플 묶기.
// 탭 소리 녹음은 브라우저가 넘겨준 float 샘플을 바꾸지 않고 그대로 쓴다 (정수로 깎지 않음).

/** 머리말 길이: RIFF(12) + fmt(8+18) + fact(8+4) + data(8) */
export const WAV_F32_HEADER_BYTES = 58;

/** WAV는 크기 칸이 32비트라 4 GiB를 넘을 수 없다 */
export const WAV_MAX_BYTES = 0xffffffff;

/**
 * 32비트 float WAV 머리말을 만든다.
 * frames: 채널당 샘플 수. 녹음 중에는 0으로 두고, 끝낼 때 실제 값으로 다시 쓴다.
 */
export function wavF32Header(sampleRate: number, channels: number, frames: number): Uint8Array {
  if (!(sampleRate > 0) || !(channels > 0)) throw new Error(`잘못된 WAV 형식: ${sampleRate} Hz, ${channels}채널`);
  const blockAlign = channels * 4;
  const dataBytes = frames * blockAlign;
  if (WAV_F32_HEADER_BYTES - 8 + dataBytes > WAV_MAX_BYTES) throw new Error("WAV 파일 크기 한도(4 GiB)를 넘었습니다.");
  const b = new Uint8Array(WAV_F32_HEADER_BYTES);
  const v = new DataView(b.buffer);
  const tag = (at: number, s: string) => {
    for (let i = 0; i < 4; i++) b[at + i] = s.charCodeAt(i);
  };
  tag(0, "RIFF");
  v.setUint32(4, WAV_F32_HEADER_BYTES - 8 + dataBytes, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  v.setUint32(16, 18, true);
  v.setUint16(20, 3, true); // WAVE_FORMAT_IEEE_FLOAT
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, 32, true);
  v.setUint16(36, 0, true); // cbSize
  tag(38, "fact");
  v.setUint32(42, 4, true);
  v.setUint32(46, frames, true);
  tag(50, "data");
  v.setUint32(54, dataBytes, true);
  return b;
}

/** 채널별(planar) float 샘플을 WAV 순서(interleaved, little-endian)의 바이트로 묶는다 */
export function interleaveF32(planes: Float32Array[], frames: number): Uint8Array {
  const ch = planes.length;
  const out = new Float32Array(frames * ch);
  for (let c = 0; c < ch; c++) {
    const p = planes[c];
    for (let i = 0; i < frames; i++) out[i * ch + c] = p[i];
  }
  // Float32Array는 기기 바이트 순서를 따른다. 브라우저가 도는 기기(x86, ARM)는 모두 little-endian이다
  return new Uint8Array(out.buffer);
}
