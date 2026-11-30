// Generates synthetic "podcast" WAVs with cue markers for local testing.
//   node scripts/generate-samples.mjs  → public/dev-samples/*.wav
import { mkdirSync, writeFileSync } from "node:fs";

const SR = 48000;
const DUR = Number(process.argv[2] ?? 180);
const N = SR * DUR;
let seed = 1234;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const noise = () => rnd() * 2 - 1;

function voice(buf, start, seconds, f0, level) {
  // Harmonic "vowel" bursts at ~4 syllables/s with a little fricative noise.
  const n = Math.round(seconds * SR);
  let phase = 0;
  for (let i = 0; i < n && start + i < buf.length; i++) {
    const t = i / SR;
    const syl = Math.max(0, Math.sin(2 * Math.PI * 4.2 * t + Math.sin(t * 1.3) * 2)) ** 0.6;
    const f = f0 * (1 + 0.08 * Math.sin(2 * Math.PI * 0.7 * t));
    phase += (2 * Math.PI * f) / SR;
    let s = 0;
    for (let h = 1; h <= 12; h++) s += Math.sin(phase * h) / h ** 1.1 * (h === 3 || h === 4 ? 1.8 : 1);
    s = s * 0.25 * syl + noise() * 0.03 * (syl < 0.2 ? 1 : 0.2);
    const env = Math.min(1, i / 2400, (n - i) / 2400);
    buf[start + i] += s * level * env;
  }
}
function breath(buf, start, seconds, level) {
  const n = Math.round(seconds * SR);
  let y1 = 0, y2 = 0;
  for (let i = 0; i < n && start + i < buf.length; i++) {
    const env = Math.sin((Math.PI * i) / n) ** 2;
    // crude band-pass noise
    const x = noise();
    y1 += 0.35 * (x - y1);
    y2 += 0.05 * (y1 - y2);
    buf[start + i] += (y1 - y2) * level * env;
  }
}
function thump(buf, start, level) {
  const n = Math.round(0.18 * SR);
  for (let i = 0; i < n && start + i < buf.length; i++) {
    buf[start + i] += Math.sin((2 * Math.PI * 45 * i) / SR) * Math.exp(-i / (SR * 0.04)) * level;
  }
}
function roomNoise(buf, level) {
  for (let i = 0; i < buf.length; i++) buf[i] += noise() * level;
}

const host = new Float32Array(N);
const guest = new Float32Array(N);
let t = 1.5;
let who = 0;
const events = [];
while (t < DUR - 4) {
  const talk = 3 + rnd() * 9;
  const target = who === 0 ? host : guest;
  const start = Math.round(t * SR);
  if (rnd() < 0.7) breath(target, start - Math.round(0.45 * SR), 0.35, 0.05);
  voice(target, start, talk, who === 0 ? 120 : 210, who === 0 ? 0.35 : 0.18);
  events.push({ t, who, talk });
  t += talk;
  // Pauses: mostly short, sometimes long dead air
  t += rnd() < 0.25 ? 2 + rnd() * 3 : 0.25 + rnd() * 0.6;
  who = 1 - who;
}
thump(host, Math.round(DUR * 0.4 * SR), 0.6);
thump(guest, Math.round(DUR * 0.7 * SR), 0.5);
roomNoise(host, 0.0015);
roomNoise(guest, 0.0012);
// Bleed of each mic into the other
const hostMic = host.map((v, i) => v + guest[i] * 0.06);
const guestMic = guest.map((v, i) => v + host[i] * 0.06);
const mixL = hostMic.map((v, i) => (v + guestMic[i]) * 0.7);
const mixR = mixL;

const markers = [
  { pos: Math.round(2 * SR), label: "Intro" },
  { pos: Math.round(DUR * 0.33 * SR), label: "Topic 1" },
  { pos: Math.round(DUR * 0.66 * SR), label: "Ad break" },
];

function wav(channels, bits, markers) {
  const frames = channels[0].length;
  const bps = bits / 8;
  const dataBytes = frames * channels.length * bps;
  const enc = new TextEncoder();
  const labels = markers.map((m) => enc.encode(m.label));
  const cueSize = 4 + markers.length * 24;
  let adtl = 4;
  for (const l of labels) { const s = 4 + l.length + 1; adtl += 8 + s + (s & 1); }
  const mkBytes = markers.length ? 8 + cueSize + 8 + adtl : 0;
  const header = 12 + 24 + 8;
  const buf = Buffer.alloc(header + dataBytes + (dataBytes & 1) + mkBytes);
  let o = 0;
  buf.write("RIFF", 0); buf.writeUInt32LE(buf.length - 8, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(channels.length, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * channels.length * bps, 28); buf.writeUInt16LE(channels.length * bps, 32); buf.writeUInt16LE(bits, 34);
  buf.write("data", 36); buf.writeUInt32LE(dataBytes, 40);
  o = 44;
  for (let i = 0; i < frames; i++) for (const ch of channels) {
    const v = Math.max(-1, Math.min(1, ch[i]));
    if (bits === 16) { buf.writeInt16LE(Math.round(v * 32767), o); o += 2; }
    else { buf.writeIntLE(Math.round(v * 8388607), o, 3); o += 3; }
  }
  if (dataBytes & 1) o++;
  if (markers.length) {
    buf.write("cue ", o); buf.writeUInt32LE(cueSize, o + 4); buf.writeUInt32LE(markers.length, o + 8); o += 12;
    markers.forEach((m, i) => {
      buf.writeUInt32LE(i + 1, o); buf.writeUInt32LE(m.pos, o + 4); buf.write("data", o + 8);
      buf.writeUInt32LE(0, o + 12); buf.writeUInt32LE(0, o + 16); buf.writeUInt32LE(m.pos, o + 20); o += 24;
    });
    buf.write("LIST", o); buf.writeUInt32LE(adtl, o + 4); buf.write("adtl", o + 8); o += 12;
    labels.forEach((l, i) => {
      const s = 4 + l.length + 1;
      buf.write("labl", o); buf.writeUInt32LE(s, o + 4); buf.writeUInt32LE(i + 1, o + 8); l.forEach((b, k) => (buf[o + 12 + k] = b));
      o += 8 + s + (s & 1);
    });
  }
  return buf;
}

mkdirSync("public/dev-samples", { recursive: true });
writeFileSync("public/dev-samples/demo-stereo.wav", wav([mixL, mixR], 24, markers));
writeFileSync("public/dev-samples/demo-poly.wav", wav([mixL, mixR, hostMic, guestMic], 24, markers));
writeFileSync("public/dev-samples/demo-host.wav", wav([hostMic], 24, markers));
writeFileSync("public/dev-samples/demo-guest.wav", wav([guestMic], 24, markers));
console.log(`Wrote ${DUR}s samples with ${events.length} speech turns to public/dev-samples/`);
