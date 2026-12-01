// Generates build/icon.png (1024×1024): a rounded blue square with a white waveform.
// electron-builder converts it to .ico / .icns. Pure Node (zlib), no image libraries needed.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";

const S = 1024;
const px = Buffer.alloc(S * S * 4);

const inRoundedRect = (x, y, x0, y0, x1, y1, r) => {
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};

// Waveform bars (symmetric envelope).
const bars = [0.18, 0.34, 0.55, 0.42, 0.72, 0.9, 0.62, 0.8, 0.48, 0.66, 0.38, 0.26, 0.16];
const barW = 44;
const gap = 22;
const totalW = bars.length * barW + (bars.length - 1) * gap;
const bx0 = (S - totalW) / 2;

for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const i = (y * S + x) * 4;
    // Supersample the rounded square edge for smooth corners.
    let cover = 0;
    for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) if (inRoundedRect(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4, 64, 64, S - 64, S - 64, 200)) cover++;
    if (!cover) continue;
    const t = y / S;
    // Gradient #3b82f6 → #1d4ed8
    let r = Math.round(59 + (29 - 59) * t);
    let g = Math.round(130 + (78 - 130) * t);
    let b = Math.round(246 + (216 - 246) * t);
    const k = Math.floor((x - bx0) / (barW + gap));
    if (k >= 0 && k < bars.length && x - bx0 - k * (barW + gap) < barW) {
      const h = bars[k] * 560;
      const mid = S / 2;
      if (inRoundedRect(x, y, bx0 + k * (barW + gap), mid - h / 2, bx0 + k * (barW + gap) + barW, mid + h / 2, barW / 2)) r = g = b = 255;
    }
    px[i] = r;
    px[i + 1] = g;
    px[i + 2] = b;
    px[i + 3] = Math.round((cover / 16) * 255);
  }
}

// PNG encode
const crcTable = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc = (buf) => {
  let c = -1;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4);
  c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
};
const raw = Buffer.alloc((S * 4 + 1) * S);
for (let y = 0; y < S; y++) px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4);
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0);
ihdr.writeUInt32BE(S, 4);
ihdr[8] = 8;
ihdr[9] = 6;
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
mkdirSync("build", { recursive: true });
writeFileSync("build/icon.png", png);
console.log(`build/icon.png (${(png.length / 1024).toFixed(0)} KB)`);
