// Generates build/icon.png (1024×1024): the Blockcast mark, a waveform stacked from colored blocks on a navy
// rounded square with a faint grid. Same cells as src/components/Logo.tsx and public/logo.svg (64-unit grid).
// electron-builder converts it to .ico / .icns. Pure Node (zlib), no image libraries needed.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";

const S = 1024;
const px = Buffer.alloc(S * S * 4);

const inRoundedRect = (x, y, x0, y0, x1, y1, r) => {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

// [x, y, color, opacity] in logo units; each block is 8×8 with 1.5 corner radius.
const CELLS = [
  [7, 28, "#f43f5e"],
  [17, 18, "#f43f5e"], [17, 28, "#ef4444"], [17, 38, "#f43f5e"],
  [27, 8, "#ef4444"], [27, 18, "#f97316"], [27, 28, "#f97316"], [27, 38, "#f97316"], [27, 48, "#ef4444"],
  [37, 18, "#fb923c"], [37, 28, "#fbbf24"], [37, 38, "#fb923c"],
  [47, 28, "#fbbf24"], [47, 8, "#38bdf8", 0.55],
].map(([x, y, c, a = 1]) => ({ x, y, rgb: hex(c), a }));

const U = 12.5; // px per logo unit: the 48-unit mark spans 600 px
const toPx = (u, centre) => 512 + (u - centre) * U;
const blocks = CELLS.map((c) => ({ ...c, x0: toPx(c.x, 31), y0: toPx(c.y, 32), x1: toPx(c.x + 8, 31), y1: toPx(c.y + 8, 32) }));
const BODY = [64, 64, S - 64, S - 64, 200];
const top = hex("#141e38");
const bottom = hex("#080c19");

const N = 4; // supersamples per axis
for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    let r = 0, g = 0, b = 0, cover = 0;
    for (let sy = 0; sy < N; sy++) {
      for (let sx = 0; sx < N; sx++) {
        const fx = x + (sx + 0.5) / N;
        const fy = y + (sy + 0.5) / N;
        if (!inRoundedRect(fx, fy, ...BODY)) continue;
        cover++;
        const t = fy / S;
        let c = top.map((v, i) => v + (bottom[i] - v) * t);
        // Faint grid through the gaps between blocks (every 10 units, offset to sit mid-gap).
        const gx = (((fx - toPx(6, 31)) % (10 * U)) + 10 * U) % (10 * U);
        const gy = (((fy - toPx(7, 32)) % (10 * U)) + 10 * U) % (10 * U);
        if (gx < 3 || gy < 3) c = c.map((v) => v + (255 - v) * 0.05);
        for (const k of blocks) {
          if (inRoundedRect(fx, fy, k.x0, k.y0, k.x1, k.y1, 1.5 * U)) c = c.map((v, i) => v + (k.rgb[i] - v) * k.a);
        }
        r += c[0];
        g += c[1];
        b += c[2];
      }
    }
    if (!cover) continue;
    const i = (y * S + x) * 4;
    px[i] = Math.round(r / cover);
    px[i + 1] = Math.round(g / cover);
    px[i + 2] = Math.round(b / cover);
    px[i + 3] = Math.round((cover / (N * N)) * 255);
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
