/**
 * Waveform overview data: min/max pairs per channel at several resolutions.
 * Base resolution is 256 frames per bin; each further level combines 4 bins.
 * Stored as Int16 (min, max interleaved) to keep a 1 h, 14-channel file around 40 MB.
 */
import type { WavSource } from "./source";

export const PEAK_BASE_BIN = 256;
export const PEAK_LEVELS = 5; // 256, 1024, 4096, 16384, 65536

export interface PeakData {
  sourceId: string;
  /** levels[level][channel] → Int16Array of [min,max,min,max,...] */
  levels: Int16Array[][];
}

export function binSizeForLevel(level: number) {
  return PEAK_BASE_BIN * Math.pow(4, level);
}

function q(v: number) {
  return Math.max(-32767, Math.min(32767, Math.round(v * 32767)));
}

export async function computePeaks(
  src: WavSource,
  onProgress?: (fraction: number) => void,
): Promise<{ peaks: PeakData; channelPeak: number[] }> {
  const m = src.meta;
  const channels = Array.from({ length: m.channels }, (_, i) => i);
  const bins = Math.ceil(m.frames / PEAK_BASE_BIN);
  const base = channels.map(() => new Int16Array(bins * 2));
  const channelPeak = channels.map(() => 0);
  const chunkBins = 2048;
  const chunkFrames = chunkBins * PEAK_BASE_BIN;
  for (let start = 0, bin = 0; start < m.frames; start += chunkFrames) {
    const n = Math.min(chunkFrames, m.frames - start);
    const data = await src.readUncached(start, n, channels);
    const nb = Math.ceil(n / PEAK_BASE_BIN);
    for (let c = 0; c < channels.length; c++) {
      const d = data[c];
      const out = base[c];
      for (let b = 0; b < nb; b++) {
        let mn = 1;
        let mx = -1;
        const e = Math.min(n, (b + 1) * PEAK_BASE_BIN);
        for (let i = b * PEAK_BASE_BIN; i < e; i++) {
          const v = d[i];
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
        if (mx < mn) mn = mx = 0;
        out[(bin + b) * 2] = q(mn);
        out[(bin + b) * 2 + 1] = q(mx);
        const a = Math.max(Math.abs(mn), Math.abs(mx));
        if (a > channelPeak[c]) channelPeak[c] = a;
      }
    }
    bin += nb;
    onProgress?.(Math.min(1, (start + n) / m.frames));
  }
  return { peaks: { sourceId: m.id, levels: buildLevels(base) }, channelPeak };
}

export function buildLevels(base: Int16Array[]): Int16Array[][] {
  const levels: Int16Array[][] = [base];
  for (let l = 1; l < PEAK_LEVELS; l++) {
    const prev = levels[l - 1];
    levels.push(
      prev.map((p) => {
        const pb = p.length / 2;
        const nb = Math.ceil(pb / 4);
        const out = new Int16Array(nb * 2);
        for (let b = 0; b < nb; b++) {
          let mn = 32767;
          let mx = -32767;
          for (let k = b * 4; k < Math.min(pb, b * 4 + 4); k++) {
            if (p[k * 2] < mn) mn = p[k * 2];
            if (p[k * 2 + 1] > mx) mx = p[k * 2 + 1];
          }
          out[b * 2] = mn;
          out[b * 2 + 1] = mx;
        }
        return out;
      }),
    );
  }
  return levels;
}

/**
 * Min/max (as -1..1 floats) for source range [s0, s1) across the given channels.
 * Picks the coarsest level whose bin size is <= the range length.
 */
export function peakRange(
  peaks: PeakData,
  channels: readonly number[],
  s0: number,
  s1: number,
): [number, number] {
  const span = Math.max(1, s1 - s0);
  let level = 0;
  while (level + 1 < peaks.levels.length && binSizeForLevel(level + 1) <= span) level++;
  const bs = binSizeForLevel(level);
  const b0 = Math.floor(s0 / bs);
  const b1 = Math.max(b0 + 1, Math.ceil(s1 / bs));
  let mn = 32767;
  let mx = -32767;
  for (const ch of channels) {
    const arr = peaks.levels[level][ch];
    if (!arr) continue;
    const nb = arr.length / 2;
    for (let b = Math.max(0, b0); b < Math.min(nb, b1); b++) {
      if (arr[b * 2] < mn) mn = arr[b * 2];
      if (arr[b * 2 + 1] > mx) mx = arr[b * 2 + 1];
    }
  }
  if (mx < mn) return [0, 0];
  return [mn / 32767, mx / 32767];
}
