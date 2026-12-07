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

/* --------------------------------------- shared --------------------------------------- */

/** Other mics with their speaking level, for telling a mic's own sounds from someone else's leaking in. */
export type OtherMics = { t: TrackFeatures; speechDb: number }[];

/**
 * Someone else is talking over hops [a, b): another mic is near its speaking level and clearly louder than `level`
 * (this mic's loudest hop there). Quiet sounds on a mic at such moments are usually that person's speech leaking in.
 */
function louderElsewhere(others: OtherMics, a: number, b: number, level: number): boolean {
  return others.some(({ t: u, speechDb }) => {
    let um = -120;
    for (let i = Math.max(0, a); i < Math.min(b, u.rmsDb.length); i++) um = Math.max(um, u.rmsDb[i]);
    return um > level + 6 && um > speechDb - 15;
  });
}

const otherMics = (f: TimelineFeatures, t: TrackFeatures): OtherMics =>
  f.tracks.filter((o) => o !== t).map((o) => ({ t: o, speechDb: levelStats(o.rmsDb).speechDb }));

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

function detectBreathsOnTrack(t: TrackFeatures, f: TimelineFeatures, p: BreathParams, others: OtherMics): Detection[] {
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
    if (louderElsewhere(others, a, b, maxDb)) continue;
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
  return f.tracks.flatMap((t) => detectBreathsOnTrack(t, f, p, otherMics(f, t))).sort((a, b) => a.start - b.start);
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
    const { noiseFloorDb, speechDb } = levelStats(t.rmsDb);
    const others = otherMics(f, t);
    const ctx = Math.round(0.08 / hopS);
    // Lip smacks and breathy "wh"/"h" starts come up to 0.25 s before the word reaches speaking level.
    const onset = Math.round(0.3 / hopS);
    /**
     * Not a bump or click to remove: the start of a word (P and B pops, T and K bursts reach speaking level right
     * after), or someone else's sound leaking in while their mic is much louder.
     */
    const partOfSpeech = (a: number, b: number) => {
      for (let k = b; k < Math.min(f.count, b + onset); k++) if (t.rmsDb[k] > speechDb - 12) return true;
      let level = -120;
      for (let k = a; k < b; k++) level = Math.max(level, t.rmsDb[k]);
      return louderElsewhere(others, a, b, level);
    };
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
        if (partOfSpeech(i, e)) {
          i = e;
          continue;
        }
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
        if (partOfSpeech(i, i + 1)) continue;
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

/** Where a filler actually sits in a mic's audio. Frames, like the input. */
export interface FillerFit {
  start: number;
  end: number;
  /** Quiet on both sides: cutting it won't clip the words around it. */
  clean: boolean;
  /** False when nothing near the transcript's timing is loud enough to be the filler (a mistimed word). */
  audible: boolean;
}

/**
 * Fit a transcript filler's loose timing (Whisper often stretches "uh" over the following pause or into the next
 * word) to the sound on the speaker's own mic: take the loudest moment near the word's start, then walk out to the
 * first real pause on each side (`dipDb` under the filler and `pauseDb` under the speaker's usual speech level, so a
 * slight dip between loud words doesn't count), and step `padHops` into each pause.
 */
export function fitFiller(
  rmsDb: Float32Array,
  { noiseFloorDb, speechDb }: { noiseFloorDb: number; speechDb: number },
  hop: number,
  sampleRate: number,
  start: number,
  end: number,
  {
    dipDb = 12,
    pauseDb = 15,
    padHops = 2,
    notBefore = 0,
    notAfter = Infinity,
  }: {
    dipDb?: number;
    pauseDb?: number;
    padHops?: number;
    /** End of the speaker's previous word and start of their next one (frames): the filler can't reach into them. */
    notBefore?: number;
    notAfter?: number;
  } = {},
): FillerFit {
  const n = rmsDb.length;
  const hopS = hop / sampleRate;
  const hs = Math.max(0, Math.min(n - 1, Math.floor(start / hop)));
  const he = Math.max(hs + 1, Math.min(n, Math.ceil(end / hop)));
  const span = Math.max(hs + 1, Math.min(he, hs + Math.round(0.4 / hopS)));
  let anchor = hs;
  for (let i = hs; i < span; i++) if (rmsDb[i] > rmsDb[anchor]) anchor = i;
  const peak = rmsDb[anchor];
  if (peak < noiseFloorDb + 15) return { start, end, clean: false, audible: false };
  const thr = Math.max(Math.min(peak - dipDb, speechDb - pauseDb), noiseFloorDb + 6);
  const limA = Math.min(anchor, Math.max(0, hs - Math.round(0.25 / hopS), Math.ceil(notBefore / hop)));
  const limB = Math.max(anchor, Math.min(n - 1, he + Math.round(0.3 / hopS), Math.floor(notAfter / hop) - 1));
  let a = anchor;
  while (a > limA && rmsDb[a - 1] >= thr) a--;
  let b = anchor;
  while (b < limB && rmsDb[b + 1] >= thr) b++;
  // Stopped by a dip, not by the search limit.
  const cleanA = a > 0 && rmsDb[a - 1] < thr;
  const cleanB = b + 1 < n && rmsDb[b + 1] < thr;
  const quietest = (lo: number, hi: number) => {
    let q = lo;
    for (let i = lo; i <= hi; i++) if (rmsDb[i] < rmsDb[q]) q = i;
    return q;
  };
  if (!cleanA) a = quietest(limA, anchor);
  if (!cleanB) b = quietest(anchor, limB);
  if (cleanA) for (let k = 0; k < padHops && a > 0 && rmsDb[a - 1] < thr; k++) a--;
  if (cleanB) for (let k = 0; k < padHops && b + 1 < n && rmsDb[b + 1] < thr; k++) b++;
  const clean = cleanA && cleanB && (b - a + 1) * hopS >= 0.06;
  return { start: a * hop, end: (b + 1) * hop, clean, audible: true };
}

export function isFillerWord(text: string, extra: readonly string[] = []): boolean {
  const w = text.toLowerCase().replace(/[^a-z']/g, "");
  return FILLER_WORDS.includes(w) || extra.includes(w);
}
