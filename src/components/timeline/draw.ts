import { peakRange, PEAK_BASE_BIN, type PeakData } from "@/lib/audio/peaks";
import { dbToGain } from "@/lib/audio/dsp";
import { clipEnd, regionGainAt } from "@/lib/project/ops";
import type { Clip, Track } from "@/lib/project/types";
import type { TimelineWord } from "@/lib/transcription/timeline";

export const HEADER_W = 210;
export const CLIP_HEADER_H = 14;

export interface DetailData {
  /** clip id → raw samples per channel starting at srcStart */
  clips: Map<string, { srcStart: number; data: Float32Array[] }>;
}

export interface DrawParams {
  track: Track;
  spp: number;
  scroll: number;
  width: number;
  height: number;
  peaks: Map<string, PeakData>;
  detail?: DetailData;
  words?: TimelineWord[];
  sampleRate: number;
  selected: boolean;
  dragClip?: { clipId: string; offset: number };
}

function hexA(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function clipGainAt(c: Clip, track: Track, posInClip: number): number {
  let g = dbToGain(c.gainDb);
  if (posInClip < c.fadeIn) g *= posInClip / c.fadeIn;
  const fromEnd = c.length - posInClip;
  if (fromEnd <= c.fadeOut) g *= fromEnd / c.fadeOut;
  const s = c.srcStart + posInClip;
  for (const r of track.gainRegions) if (r.sourceId === c.sourceId && s >= r.start && s < r.end) g *= regionGainAt(r, s);
  return g;
}

export function drawTrack(ctx: CanvasRenderingContext2D, p: DrawParams) {
  const { track, spp, scroll, width: w, height: h } = p;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = p.selected ? "#141a24" : "#11151b";
  ctx.fillRect(0, 0, w, h);

  const waveTop = CLIP_HEADER_H;
  const wordsH = p.words && p.words.length && p.sampleRate / spp >= 60 ? 16 : 0;
  const waveH = h - waveTop - wordsH - 2;
  const mid = waveTop + waveH / 2;
  const half = waveH / 2 - 1;
  const viewEnd = scroll + w * spp;

  for (const c0 of track.clips) {
    const c = p.dragClip?.clipId === c0.id ? { ...c0, start: c0.start + p.dragClip.offset } : c0;
    const ce = clipEnd(c);
    if (ce < scroll || c.start > viewEnd) continue;
    const x0 = (c.start - scroll) / spp;
    const x1 = (ce - scroll) / spp;
    const cx0 = Math.max(0, Math.floor(x0));
    const cx1 = Math.min(w, Math.ceil(x1));
    // clip body + header
    ctx.fillStyle = hexA(track.color, 0.07);
    ctx.fillRect(x0, 0, x1 - x0, h);
    ctx.fillStyle = hexA(track.color, p.dragClip?.clipId === c0.id ? 0.6 : 0.3);
    ctx.fillRect(x0, 0, x1 - x0, CLIP_HEADER_H - 1);
    if (x1 - x0 > 70) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(Math.max(0, x0), 0, Math.min(w, x1) - Math.max(0, x0), CLIP_HEADER_H);
      ctx.clip();
      ctx.fillStyle = "#e6e9ef";
      ctx.font = "10px ui-sans-serif, system-ui";
      ctx.fillText(track.name, Math.max(0, x0) + 4, 10);
      ctx.restore();
    }
    // waveform
    const peaks = p.peaks.get(c.sourceId);
    const detail = p.detail?.clips.get(c0.id);
    ctx.fillStyle = hexA(track.color, 0.95);
    for (let x = cx0; x < cx1; x++) {
      const t = scroll + x * spp;
      const a = Math.max(t, c.start);
      const b = Math.min(t + spp, ce);
      if (b <= a) continue;
      const s0 = c.srcStart + (a - c.start);
      const s1 = c.srcStart + (b - c.start);
      let mn = 0;
      let mx = 0;
      if (detail && spp < PEAK_BASE_BIN) {
        mn = 1;
        mx = -1;
        const i0 = Math.max(0, Math.floor(s0 - detail.srcStart));
        const i1 = Math.min(detail.data[0].length, Math.max(i0 + 1, Math.ceil(s1 - detail.srcStart)));
        for (const d of detail.data) for (let i = i0; i < i1; i++) { if (d[i] < mn) mn = d[i]; if (d[i] > mx) mx = d[i]; }
        if (mx < mn) mn = mx = 0;
      } else if (peaks) {
        [mn, mx] = peakRange(peaks, c.channels, s0, s1);
      }
      const g = clipGainAt(c, track, Math.round((a + b) / 2 - c.start));
      const top = mid - Math.min(1, mx * g) * half;
      const bot = mid - Math.max(-1, mn * g) * half;
      ctx.fillRect(x, top, 1, Math.max(1, bot - top));
    }
    // gain regions (ducks, mutes, fades)
    for (const r of track.gainRegions) {
      if (r.sourceId !== c.sourceId) continue;
      const a = Math.max(r.start, c.srcStart);
      const b = Math.min(r.end, c.srcStart + c.length);
      if (b <= a) continue;
      const rx0 = (c.start + (a - c.srcStart) - scroll) / spp;
      const rx1 = (c.start + (b - c.srcStart) - scroll) / spp;
      if (rx1 < 0 || rx0 > w) continue;
      ctx.fillStyle = r.kind === "mute" ? "rgba(0,0,0,0.45)" : "rgba(250,204,21,0.08)";
      ctx.fillRect(rx0, waveTop, rx1 - rx0, waveH);
      ctx.strokeStyle = "rgba(250,204,21,0.8)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      const steps = Math.max(2, Math.min(64, Math.ceil(rx1 - rx0)));
      for (let k = 0; k <= steps; k++) {
        const s = a + ((b - a) * k) / steps;
        const g = regionGainAt(r, Math.min(r.end - 1, s));
        const y = waveTop + (1 - g) * (waveH - 2) + 1;
        const x = rx0 + ((rx1 - rx0) * k) / steps;
        if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      if (rx1 - rx0 > 46) {
        ctx.fillStyle = "rgba(250,204,21,0.9)";
        ctx.font = "9px ui-sans-serif, system-ui";
        const label = r.kind === "mute" ? "muted" : r.kind === "duck" ? `${r.gainDb.toFixed(0)} dB` : r.kind === "fadeIn" ? "fade in" : "fade out";
        ctx.fillText(label, rx0 + 3, waveTop + 10);
      }
    }
    // clip edges
    ctx.fillStyle = hexA(track.color, 0.9);
    if (x0 >= 0 && x0 <= w) ctx.fillRect(Math.round(x0), 0, 1, h);
    if (x1 >= 0 && x1 <= w) ctx.fillRect(Math.round(x1) - 1, 0, 1, h);
  }

  // centre line
  ctx.fillStyle = "rgba(255,255,255,0.06)";
  ctx.fillRect(0, Math.round(mid), w, 1);

  // transcript words
  if (wordsH && p.words) {
    const y = h - wordsH;
    ctx.fillStyle = "rgba(0,0,0,0.25)";
    ctx.fillRect(0, y, w, wordsH);
    ctx.font = "11px ui-sans-serif, system-ui";
    for (const word of p.words) {
      if (word.end < scroll || word.start > viewEnd) continue;
      const wx0 = (word.start - scroll) / spp;
      const wx1 = (word.end - scroll) / spp;
      ctx.fillStyle = "rgba(167,139,250,0.18)";
      ctx.fillRect(wx0, y + 1, Math.max(1, wx1 - wx0 - 1), wordsH - 2);
      ctx.save();
      ctx.beginPath();
      ctx.rect(wx0, y, Math.max(0, wx1 - wx0), wordsH);
      ctx.clip();
      ctx.fillStyle = "#ddd6fe";
      ctx.fillText(word.text.trim(), wx0 + 2, y + 12);
      ctx.restore();
    }
  }
}

/** Pick a "nice" ruler tick interval in seconds for the zoom level. */
export function tickInterval(spp: number, sr: number, minPx = 90): number {
  const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  for (const s of steps) if ((s * sr) / spp >= minPx) return s;
  return 3600;
}

export function fmtRuler(seconds: number, step: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const sec = step < 1 ? s.toFixed(step < 0.01 ? 3 : step < 0.1 ? 2 : 1).padStart(step < 0.01 ? 6 : step < 0.1 ? 5 : 4, "0") : String(Math.floor(s)).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}
