import { peakRange, PEAK_BASE_BIN, type PeakData } from "@/lib/audio/peaks";
import { dbToGain } from "@/lib/audio/dsp";
import { clipEnd, regionGainAt } from "@/lib/project/ops";
import type { Clip, GainRegion, Track } from "@/lib/project/types";
import type { TimelineWord } from "@/lib/transcription/timeline";

export const HEADER_W = 210;
export const CLIP_HEADER_H = 14;

/** Gain edits narrower than this (px) are shown only by the dimmed waveform, not by overlay/envelope. */
const GAIN_DETAIL_MIN_PX = 24;
/** Cut ticks closer than this (px) to the previous one are skipped so dense edits do not smear together. */
const TICK_MIN_GAP_PX = 5;
/** Above this many pixels per second, cuts also get a faint full-height guide line. */
const CUT_LINE_MIN_PPS = 40;

export interface DisplayOptions {
  /** Ticks where audio was cut (ripple-delete joins). */
  editPoints: boolean;
  /** Ducks / mutes / fades: dimmed waveform plus, when wide enough, the gain envelope. */
  gainEdits: boolean;
}

export const DEFAULT_DISPLAY: DisplayOptions = { editPoints: true, gainEdits: true };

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
  display: DisplayOptions;
}

function hexA(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/** Splice fades only (clip gain and gain regions are handled separately). */
function fadeGainAt(c: Clip, posInClip: number): number {
  let g = 1;
  if (posInClip < c.fadeIn) g *= posInClip / c.fadeIn;
  const fromEnd = c.length - posInClip;
  if (fromEnd <= c.fadeOut) g *= fromEnd / c.fadeOut;
  return g;
}

function regionsGainAt(regions: GainRegion[], s: number): number {
  let g = 1;
  for (const r of regions) if (s >= r.start && s < r.end) g *= regionGainAt(r, s);
  return g;
}

/**
 * Clips that butt up against each other on the timeline (the result of ripple deletes) form one
 * "run": drawn as a single continuous block with small ticks at the cuts instead of full clip edges.
 */
export interface ClipRun {
  start: number;
  end: number;
  clips: Clip[];
}

export function clipRuns(clips: readonly Clip[]): ClipRun[] {
  const sorted = [...clips].sort((a, b) => a.start - b.start);
  const runs: ClipRun[] = [];
  for (const c of sorted) {
    const last = runs[runs.length - 1];
    if (last && Math.abs(c.start - last.end) <= 1) {
      last.clips.push(c);
      last.end = Math.max(last.end, clipEnd(c));
    } else runs.push({ start: c.start, end: clipEnd(c), clips: [c] });
  }
  return runs;
}

export function drawTrack(ctx: CanvasRenderingContext2D, p: DrawParams) {
  const { track, spp, scroll, width: w, height: h, display } = p;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = p.selected ? "#111a2e" : "#0c1324";
  ctx.fillRect(0, 0, w, h);

  const waveTop = CLIP_HEADER_H;
  const wordsH = p.words && p.words.length && p.sampleRate / spp >= 60 ? 16 : 0;
  const waveH = h - waveTop - wordsH - 2;
  const mid = waveTop + waveH / 2;
  const half = waveH / 2 - 1;
  const viewEnd = scroll + w * spp;
  const pps = p.sampleRate / spp;

  const clips = track.clips.map((c) => (p.dragClip?.clipId === c.id ? { ...c, start: c.start + p.dragClip.offset } : c));
  const colNormal = hexA(track.color, 0.95);
  const colDucked = hexA(track.color, 0.45);
  const colMuted = "rgba(138,147,163,0.35)";

  for (const run of clipRuns(clips)) {
    if (run.end < scroll || run.start > viewEnd) continue;
    const x0 = (run.start - scroll) / spp;
    const x1 = (run.end - scroll) / spp;
    const dragged = run.clips.some((c) => c.id === p.dragClip?.clipId);

    // One body + header for the whole run.
    ctx.fillStyle = hexA(track.color, 0.07);
    ctx.fillRect(x0, 0, x1 - x0, h);
    ctx.fillStyle = hexA(track.color, dragged ? 0.6 : 0.3);
    ctx.fillRect(x0, 0, x1 - x0, CLIP_HEADER_H - 1);
    if (x1 - x0 > 70) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(Math.max(0, x0), 0, Math.min(w, x1) - Math.max(0, x0), CLIP_HEADER_H);
      ctx.clip();
      ctx.fillStyle = "#e7eaf4";
      ctx.font = "10px ui-sans-serif, system-ui";
      ctx.fillText(track.name, Math.max(0, x0) + 4, 10);
      ctx.restore();
    }

    for (const c of run.clips) {
      const ce = clipEnd(c);
      if (ce < scroll || c.start > viewEnd) continue;
      const cx0 = Math.max(0, Math.floor((c.start - scroll) / spp));
      const cx1 = Math.min(w, Math.ceil((ce - scroll) / spp));
      const peaks = p.peaks.get(c.sourceId);
      const detail = p.detail?.clips.get(c.id);
      const clipGain = dbToGain(c.gainDb);
      const regions = track.gainRegions.filter((r) => r.sourceId === c.sourceId && r.end > c.srcStart && r.start < c.srcStart + c.length);
      let style = "";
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
        const posMid = Math.round((a + b) / 2 - c.start);
        const sMid = c.srcStart + posMid;
        // Colour by the strongest gain change in this column so a short duck still reads when zoomed out;
        // amplitude uses the gain at the column centre so the waveform shape stays honest.
        const rgMid = regions.length ? regionsGainAt(regions, sMid) : 1;
        const rgMin = regions.length ? Math.min(rgMid, regionsGainAt(regions, s0), regionsGainAt(regions, s1 - 1)) : 1;
        const want = !display.gainEdits || rgMin >= 0.99 ? colNormal : rgMin < 0.01 ? colMuted : colDucked;
        if (want !== style) ctx.fillStyle = style = want;
        let g = clipGain * fadeGainAt(c, posMid) * rgMid;
        // Muted parts keep a faint outline of the original audio so you can see what was silenced.
        if (display.gainEdits && rgMid < 0.01) g = clipGain * 0.25;
        const top = mid - Math.min(1, mx * g) * half;
        const bot = mid - Math.max(-1, mn * g) * half;
        ctx.fillRect(x, top, 1, Math.max(1, bot - top));
      }

      if (display.gainEdits) drawGainDetail(ctx, c, regions, scroll, spp, w, waveTop, waveH);
    }

    // Cuts inside the run: small tick in the header, plus a faint guide line when zoomed in.
    if (display.editPoints) {
      let lastTick = -Infinity;
      for (let i = 1; i < run.clips.length; i++) {
        const x = Math.round((run.clips[i].start - scroll) / spp);
        if (x < 0 || x > w || x - lastTick < TICK_MIN_GAP_PX) continue;
        lastTick = x;
        ctx.fillStyle = "rgba(230,233,239,0.7)";
        ctx.fillRect(x, CLIP_HEADER_H - 6, 1, 5);
        if (pps >= CUT_LINE_MIN_PPS) {
          ctx.fillStyle = "rgba(230,233,239,0.14)";
          ctx.fillRect(x, CLIP_HEADER_H, 1, h - CLIP_HEADER_H);
        }
      }
    }

    // Real clip edges (where audio starts/stops) keep a full-height line.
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

/** Overlay + envelope + label for gain edits that are wide enough on screen to read. */
function drawGainDetail(
  ctx: CanvasRenderingContext2D,
  c: Clip,
  regions: GainRegion[],
  scroll: number,
  spp: number,
  w: number,
  waveTop: number,
  waveH: number,
) {
  for (const r of regions) {
    const a = Math.max(r.start, c.srcStart);
    const b = Math.min(r.end, c.srcStart + c.length);
    if (b <= a) continue;
    const rx0 = (c.start + (a - c.srcStart) - scroll) / spp;
    const rx1 = (c.start + (b - c.srcStart) - scroll) / spp;
    if (rx1 < 0 || rx0 > w || rx1 - rx0 < GAIN_DETAIL_MIN_PX) continue;
    ctx.fillStyle = r.kind === "mute" ? "rgba(0,0,0,0.35)" : "rgba(250,204,21,0.06)";
    ctx.fillRect(rx0, waveTop, rx1 - rx0, waveH);
    ctx.strokeStyle = "rgba(250,204,21,0.75)";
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
      ctx.fillText(gainLabel(r), rx0 + 3, waveTop + 10);
    }
  }
}

export function gainLabel(r: GainRegion): string {
  return r.kind === "mute" ? "muted" : r.kind === "duck" ? `${r.gainDb.toFixed(0)} dB` : r.kind === "fadeIn" ? "fade in" : "fade out";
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
