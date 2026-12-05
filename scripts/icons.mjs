// 외부 이미지 도구 없이 PNG 아이콘을 직접 그린다 (둥근 사각형 + 아래 화살표).
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x + 0.5, y + 0.5, size);
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
// 4x4 슈퍼샘플링으로 가장자리를 부드럽게
function draw(size) {
  const inShape = (x, y) => {
    const s = size, r = s * 0.22, m = s * 0.04;
    const cx = Math.min(Math.max(x, m + r), s - m - r), cy = Math.min(Math.max(y, m + r), s - m - r);
    const inBox = (x - cx) ** 2 + (y - cy) ** 2 <= r * r && x >= m && x <= s - m && y >= m && y <= s - m;
    if (!inBox) return 0;
    // 흰색 화살표: 세로 막대 + 삼각형 + 바닥 선
    const u = x / s, v = y / s;
    const stem = u > 0.42 && u < 0.58 && v > 0.18 && v < 0.52;
    const tri = v >= 0.45 && v <= 0.7 && Math.abs(u - 0.5) <= (0.7 - v) * 0.95;
    const base = v > 0.76 && v < 0.84 && u > 0.24 && u < 0.76;
    return stem || tri || base ? 2 : 1;
  };
  return png(size, (x, y) => {
    let bg = 0, fg = 0;
    for (let i = 0; i < 4; i++)
      for (let j = 0; j < 4; j++) {
        const k = inShape(x - 0.5 + (i + 0.5) / 4, y - 0.5 + (j + 0.5) / 4);
        if (k === 1) bg++;
        else if (k === 2) fg++;
      }
    const a = (bg + fg) / 16;
    if (a === 0) return [0, 0, 0, 0];
    const t = y / size;
    const base = [Math.round(13 + 20 * t), Math.round(148 - 40 * t), Math.round(136 - 10 * t)]; // 청록 그라데이션
    const f = fg / (bg + fg);
    return [
      Math.round(base[0] * (1 - f) + 255 * f),
      Math.round(base[1] * (1 - f) + 255 * f),
      Math.round(base[2] * (1 - f) + 255 * f),
      Math.round(255 * a),
    ];
  });
}
export function makeIcons(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const s of [16, 32, 48, 128]) fs.writeFileSync(path.join(dir, `${s}.png`), draw(s));
}
