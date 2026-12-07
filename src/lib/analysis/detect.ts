/**
 * Heuristic detectors that run on pre-computed features. Every result is a reviewable
 * suggestion: the user sees it on the timeline and can toggle it before applying.
 */
import type { TimelineFeatures, TrackFeatures } from "./features";

export type DetectionKind = "silence" | "breath" | "bump" | "click" | "filler" | "bleed";
export type DetectionAction = "shorten" | "cut" | "duck" | "mute";

export interface Detection {
  id: string;
  kind: DetectionKind;
  /** Timeline range of the event. */
  start: number;
  end: number;
  /** Tracks the action applies to (empty = all tracks / sync-locked cut). */
  trackIds: string[];
  action: DetectionAction;
  /** For "shorten": the sub-range that gets ripple-deleted. */
  cutStart?: number;
  cutEnd?: number;
  /** For "duck": how far to turn down (default depends on the kind). */
  gainDb?: number;
  /** For "duck"/"mute": fade length at each edge (default 15 ms). */
  rampSeconds?: number;
  enabled: boolean;
  label: string;
}

let seq = 0;
const did = (k: string) => `${k}_${Date.now().toString(36)}_${(seq++).toString(36)}`;

export function percentile(arr: Float32Array | number[], p: number, minValue = -100): number {
  const vals: number[] = [];
  for (let i = 0; i < arr.length; i++) if (arr[i] > minValue) vals.push(arr[i]);
  if (!vals.length) return minValue;
  vals.sort((a, b) => a - b);
  return vals[Math.min(vals.length - 1, Math.max(0, Math.floor(p * (vals.length - 1))))];
}

export interface LevelStats {
  noiseFloorDb: number;
  speechDb: number;
}

export function levelStats(rmsDb: Float32Array): LevelStats {
  const noiseFloorDb = percentile(rmsDb, 0.1, -110);
  const loud: number[] = [];
  for (let i = 0; i < rmsDb.length; i++) if (rmsDb[i] > noiseFloorDb + 15) loud.push(rmsDb[i]);
  const speechDb = loud.length ? percentile(loud, 0.5, -110) : noiseFloorDb + 20;
  return { noiseFloorDb, speechDb };
}

/** Find runs where `pred(i)` holds; allows `gap` false hops inside a run. */
function runs(count: number, pred: (i: number) => boolean, gap = 0): [number, number][] {
  const out: [number, number][] = [];
  let s = -1;
  let miss = 0;
  for (let i = 0; i <= count; i++) {
    const ok = i < count && pred(i);
    if (ok) {
      if (s < 0) s = i;
      miss = 0;
    } else if (s >= 0) {
      miss++;
      if (miss > gap || i === count) {
        out.push([s, i - miss + 1]);
        s = -1;
        miss = 0;
      }
    }
  }
  return out;
}

/* --------------------------------------- dead air --------------------------------------- */

export interface SilenceParams {
  /** dBFS threshold, or null for automatic (noise floor + margin). */
  thresholdDb: number | null;
  minSeconds: number;
  /** How much pause to leave behind. */
  keepSeconds: number;
}

export const DEFAULT_SILENCE: SilenceParams = { thresholdDb: null, minSeconds: 1.0, keepSeconds: 0.5 };

export function autoSilenceThreshold(f: TimelineFeatures): number {
  const { noiseFloorDb, speechDb } = levelStats(f.mixRmsDb);
  // Halfway-ish between floor and speech, but never closer than 8 dB to the floor.
  const t = Math.max(noiseFloorDb + 8, Math.min(noiseFloorDb + 14, speechDb - 22));
  return Math.max(-70, Math.min(-30, t));
}

export function detectSilences(f: TimelineFeatures, p: SilenceParams): Detection[] {
  const thr = p.thresholdDb ?? autoSilenceThreshold(f);
  const minHops = Math.round(p.minSeconds / (f.hop / f.sampleRate));
  const keep = Math.round(p.keepSeconds * f.sampleRate);
  const out: Detection[] = [];
  for (const [a, b] of runs(f.count, (i) => f.mixRmsDb[i] < thr, 1)) {
    if (b - a < minHops) continue;
    const start = a * f.hop;
    const end = b * f.hop;
    const cutStart = start + Math.floor(keep / 2);
    const cutEnd = end - Math.ceil(keep / 2);
    if (cutEnd - cutStart < f.hop) continue;
    out.push({
      id: did("sil"),
      kind: "silence",
      start,
      end,
      trackIds: [],
      action: "shorten",
      cutStart,
      cutEnd,
      enabled: true,
      label: `Dead air ${((end - start) / f.sampleRate).toFixed(1)}s`,
    });
  }
  return out;
}

/* --------------------------------------- breaths --------------------------------------- */

export interface BreathParams {
  /** 0 (conservative) .. 1 (aggressive). */
  sensitivity: number;
  action: "duck" | "mute" | "cut";
  duckDb: number;
}

export const DEFAULT_BREATH: BreathParams = { sensitivity: 0.5, action: "duck", duckDb: -15 };

/**
 * A hiss counts as an S (or a T's release), not a breath, once its energy above 5 kHz reaches this share of its
 * 0.5–2.5 kHz energy. Measured on a real episode: breaths sat at 0.4 or below, S and T sounds at 0.9 and up.
 */
const SIBILANT_RATIO = 0.8;

function detectBreathsOnTrack(t: TrackFeatures, f: TimelineFeatures, p: BreathParams, others: { t: TrackFeatures; speechDb: number }[]): Detection[] {
  const { noiseFloorDb, speechDb } = levelStats(t.rmsDb);
  const hopS = f.hop / f.sampleRate;
  const s = p.sensitivity;
  const lo = noiseFloorDb + 6 - s * 3;
  const hi = speechDb - (14 - s * 6);
  const hfMin = 0.22 - s * 0.1;
  const quiet = noiseFloorDb + 6;
  const breathy = (i: number) =>
    t.rmsDb[i] > lo && t.rmsDb[i] < hi && t.hfRatio[i] > hfMin && t.lfRatio[i] < 0.3;
  const out: Detection[] = [];
  const near = Math.round(0.15 / hopS);
  for (const [a, b] of runs(f.count, breathy, 2)) {
    const dur = (b - a) * hopS;
    if (dur < 0.12 || dur > 0.9) continue;
    // Breaths sit in pauses: require quiet (or the start/end of the file) on at least one side.
    let quietSide = a === 0 || b >= f.count;
    for (let k = 1; k <= near && !quietSide; k++) {
      if ((a - k >= 0 && t.rmsDb[a - k] < quiet) || (b + k - 1 < f.count && t.rmsDb[b + k - 1] < quiet)) quietSide = true;
    }
    if (!quietSide) continue;
    let maxDb = -120;
    let vhf = 0;
    let mid = 0;
    for (let i = a; i < b; i++) {
      maxDb = Math.max(maxDb, t.rmsDb[i]);
      vhf += t.vhfRatio[i];
      mid += t.midRatio[i];
    }
    if (maxDb > speechDb - 6) continue;
    // A hiss concentrated above 5 kHz is an S (or the tail of a T), not a breath: breath noise sits lower.
    if (vhf > mid * SIBILANT_RATIO) continue;
    // Another mic is talking much louder at the same moment: this is their speech leaking into this mic.
    const bleed = others.some(({ t: u, speechDb: uSpeech }) => {
      let um = -120;
      for (let i = a; i < b; i++) um = Math.max(um, u.rmsDb[i]);
      return um > maxDb + 6 && um > uSpeech - 15;
    });
    if (bleed) continue;
    const start = a * f.hop;
    const end = b * f.hop;
    out.push({
      id: did("br"),
      kind: "breath",
      start,
      end,
      trackIds: [t.trackId],
      action: p.action,
      enabled: true,
      label: `Breath ${(dur * 1000).toFixed(0)}ms`,
    });
  }
  return out;
}

export function detectBreaths(f: TimelineFeatures, p: BreathParams): Detection[] {
  const tracks = f.tracks.map((t) => ({ t, speechDb: levelStats(t.rmsDb).speechDb }));
  return f.tracks
    .flatMap((t) => detectBreathsOnTrack(t, f, p, tracks.filter((o) => o.t !== t)))
    .sort((a, b) => a.start - b.start);
}

/* --------------------------------------- bumps & clicks --------------------------------------- */

export interface BumpParams {
  sensitivity: number;
  duckDb: number;
}

export const DEFAULT_BUMP: BumpParams = { sensitivity: 0.5, duckDb: -20 };

export function detectBumps(f: TimelineFeatures, p: BumpParams): Detection[] {
  const out: Detection[] = [];
  const hopS = f.hop / f.sampleRate;
  const s = p.sensitivity;
  for (const t of f.tracks) {
    const { noiseFloorDb } = levelStats(t.rmsDb);
    const ctx = Math.round(0.08 / hopS);
    for (let i = ctx; i < f.count; i++) {
      // Average level just before this hop.
      let prev = 0;
      for (let k = i - ctx; k < i; k++) prev += Math.pow(10, t.rmsDb[k] / 10);
      const prevDb = 10 * Math.log10(prev / ctx + 1e-12);
      const jump = t.peakDb[i] - Math.max(prevDb, noiseFloorDb);
      // Low-frequency thump (desk / mic bump, plosive pop).
      if (t.lfRatio[i] > 0.6 - s * 0.15 && jump > 20 - s * 8 && t.peakDb[i] > noiseFloorDb + 24) {
        let e = i + 1;
        while (e < f.count && e - i < Math.round(0.35 / hopS) && t.lfRatio[e] > 0.4 && t.rmsDb[e] > noiseFloorDb + 8) e++;
        out.push({
          id: did("bmp"),
          kind: "bump",
          start: Math.max(0, (i - 1) * f.hop),
          end: (e + 1) * f.hop,
          trackIds: [t.trackId],
          action: "duck",
          enabled: true,
          label: "Low thump / bump",
        });
        i = e + ctx;
        continue;
      }
      // Click / pop: very high crest factor on a single hop in otherwise quiet audio.
      const crest = t.peakDb[i] - t.rmsDb[i];
      if (crest > 24 - s * 6 && jump > 22 - s * 8 && t.hfRatio[i] > 0.3 && prevDb < noiseFloorDb + 12) {
        out.push({
          id: did("clk"),
          kind: "click",
          start: i * f.hop,
          end: (i + 1) * f.hop,
          trackIds: [t.trackId],
          action: "duck",
          enabled: true,
          label: "Click / pop",
        });
        i += ctx;
      }
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/* --------------------------------------- fillers --------------------------------------- */

export const FILLER_WORDS = ["um", "umm", "uh", "uhh", "uhm", "er", "erm", "ah", "ahh", "hmm", "mm", "mhm", "eh"];

export function isFillerWord(text: string, extra: readonly string[] = []): boolean {
  const w = text.toLowerCase().replace(/[^a-z']/g, "");
  return FILLER_WORDS.includes(w) || extra.includes(w);
}
