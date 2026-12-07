/**
 * Who's talking, from multitrack mic levels.
 *
 * Every mic hears the other people in the room (bleed). How loud that bleed is depends on the hardware:
 * mixers like the RØDECaster gate each mic channel, so bleed sits near the floor while the talker is
 * moderate, jumps to 15–20 dB below the talker once they're loud enough to open the gate, and stays that
 * close for the gate's release even after the talker gets quieter. A single fixed offset per pair of mics
 * gets this wrong both ways, so for every pair we learn from the recording itself:
 *
 * - a curve of how loud the talker's voice is on the other mic at each talker level, and
 * - how close bleed gets with the gate open (the floor under any prediction).
 *
 * Both are learned only from moments when one person clearly has the floor and the other mic moves in
 * lockstep with them, which is what bleed does (a mic's own speaker comes and goes independently). A mic
 * then counts as "talking" only while it is clearly louder than the bleed predicted from everyone else.
 * When two people talk over each other, both mics sit well above that, so both count as talking.
 *
 * Level-based, so it works with different mic gains and with loud or quiet speakers, and needs no
 * speaker-recognition model.
 */
import type { Detection } from "./detect";
import { levelStats, percentile } from "./detect";
import type { TimelineFeatures } from "./features";

export interface SpeakerMap {
  hop: number;
  sampleRate: number;
  count: number;
  trackIds: string[];
  /** Per track, per hop: 1 while that mic carries its own speech (not just bleed). */
  own: Uint8Array[];
  /** Estimated bleed offset in dB: bleedDb[u][t] = how far below mic u its speaker is on mic t. */
  bleedDb: number[][];
}

export interface SpeakerOptions {
  /** How far above the predicted bleed a mic must be to count as talking. */
  marginDb: number;
  /** Which share of bleed levels (at a given talker level) the prediction covers. */
  bleedQuantile: number;
  /** A talker "has the floor" within this many dB of their normal level... */
  talkerWithinDb: number;
  /** ...and this far ahead of every other mic. */
  talkerLeadDb: number;
  /** Which low share of talker-to-mic differences counts as "gate open" bleed. */
  openQuantile: number;
  /** Never assume bleed closer than this to the talker. */
  minOpenDb: number;
  /** Largest standard deviation (dB) of the talker-to-mic difference that still counts as moving in lockstep. */
  steadyDb: number;
}

export const DEFAULT_SPEAKER_OPTIONS: SpeakerOptions = { marginDb: 6, bleedQuantile: 0.75, talkerWithinDb: 15, talkerLeadDb: 6, openQuantile: 0.1, minOpenDb: 8, steadyDb: 2 };

/** Offsets below this mean two tracks are essentially the same audio: they can't be told apart. */
const SAME_AUDIO_DB = 4;
/** Used when a pair has too little solo talk to measure (e.g. a guest who barely speaks). */
const FALLBACK_BLEED_DB = 18;

const toPow = (db: number) => Math.pow(10, db / 10);

/** Power-average over ±radius hops: steadier than raw 10 ms levels, still word-accurate. */
function smooth(db: Float32Array, radius: number): Float32Array {
  const n = db.length;
  const pow = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pow[i + 1] = pow[i] + toPow(db[i]);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - radius);
    const b = Math.min(n, i + radius + 1);
    const m = (pow[b] - pow[a]) / (b - a);
    out[i] = m > 1e-12 ? 10 * Math.log10(m) : -120;
  }
  return out;
}

/** Bleed curves: talker level in 2 dB bins from -100 dB, listener level in 1 dB steps from -120 dB. */
const BIN_DB = 2;
const LOW_DB = -100;
const BINS = 50;
const LEVELS = 121;
const binOf = (db: number) => Math.max(0, Math.min(BINS - 1, Math.floor((db - LOW_DB) / BIN_DB)));
const levelOf = (db: number) => Math.max(0, Math.min(LEVELS - 1, Math.round(db) + 120));

/**
 * Predicted bleed level per talker-level bin: the `q` quantile of what the listening mic showed, made
 * non-decreasing (louder talk never bleeds less). Bins with too little data take the bin below; above the
 * loudest measured bin, bleed rises with the talker.
 */
function fitCurve(hist: Uint32Array, q: number): Float32Array {
  const out = new Float32Array(BINS).fill(NaN);
  for (let b = 0; b < BINS; b++) {
    let total = 0;
    for (let l = 0; l < LEVELS; l++) total += hist[b * LEVELS + l];
    if (total < 30) continue;
    let acc = 0;
    for (let l = 0; l < LEVELS; l++) {
      acc += hist[b * LEVELS + l];
      if (acc >= q * total) {
        out[b] = l - 120;
        break;
      }
    }
  }
  const first = out.findIndex((v) => !Number.isNaN(v));
  if (first < 0) return out.fill(-120);
  let last = BINS - 1;
  while (Number.isNaN(out[last])) last--;
  for (let b = 0; b < BINS; b++) {
    if (b < first) out[b] = out[first];
    else if (b > last) out[b] = out[last] + (b - last) * BIN_DB;
    else if (Number.isNaN(out[b]) || out[b] < out[b - 1]) out[b] = out[b - 1];
  }
  return out;
}

/** Hops where the level difference a − b stays within ±`db` of its local mean over ±`r` hops. */
function lockstep(a: Float32Array, b: Float32Array, r: number, db: number): Uint8Array {
  const n = a.length;
  const s1 = new Float64Array(n + 1);
  const s2 = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const d = a[i] - b[i];
    s1[i + 1] = s1[i] + d;
    s2[i + 1] = s2[i] + d * d;
  }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const x = Math.max(0, i - r);
    const y = Math.min(n, i + r + 1);
    const m = (s1[y] - s1[x]) / (y - x);
    const v = (s2[y] - s2[x]) / (y - x) - m * m;
    if (v <= db * db) out[i] = 1;
  }
  return out;
}

function quantile(vals: number[], q: number): number {
  const s = [...vals].sort((a, b) => a - b);
  return s[Math.floor(q * (s.length - 1))];
}

function median(vals: number[]): number {
  vals.sort((a, b) => a - b);
  return vals[Math.floor(vals.length / 2)];
}

/** Fill gaps up to `gap` hops, then drop runs shorter than `min` hops. */
function tidy(mask: Uint8Array, gap: number, min: number) {
  const n = mask.length;
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    if (last >= 0 && i - last - 1 <= gap) for (let k = last + 1; k < i; k++) mask[k] = 1;
    last = i;
  }
  for (let i = 0; i < n; ) {
    if (!mask[i]) {
      i++;
      continue;
    }
    let e = i;
    while (e < n && mask[e]) e++;
    if (e - i < min) for (let k = i; k < e; k++) mask[k] = 0;
    i = e;
  }
}

export function speakerActivity(f: TimelineFeatures, opts: SpeakerOptions = DEFAULT_SPEAKER_OPTIONS): SpeakerMap {
  const n = f.tracks.length;
  const hopS = f.hop / f.sampleRate;
  const sm = f.tracks.map((t) => smooth(t.rmsDb, Math.max(1, Math.round(0.03 / hopS))));
  const speech = f.tracks.map((t) => levelStats(t.rmsDb).speechDb);

  // Moments when one person clearly has the floor: their mic is the loudest by a clear margin and near their
  // normal speaking level. Only these teach us what bleed looks like.
  const talker = new Int8Array(f.count).fill(-1);
  for (let i = 0; i < f.count; i++) {
    let top = -1, best = -Infinity, second = -Infinity;
    for (let k = 0; k < n; k++) {
      const v = sm[k][i];
      if (v > best) { second = best; best = v; top = k; } else if (v > second) second = v;
    }
    if (top >= 0 && best >= speech[top] - opts.talkerWithinDb && best - second >= opts.talkerLeadDb) talker[i] = top;
  }

  // Per pair, how loud u's voice is on mic t. Not a fixed offset: mic channels are often gated or expanded
  // (the RØDECaster's are), so bleed stays near the floor while u is moderate and jumps to 15–20 dB below u
  // once u is loud enough to open t's gate. Measured only where t moves in lockstep with u (the level
  // difference holds steady), which is what bleed does; t's own voice would come and go on its own.
  const curve: (Float32Array | undefined)[][] = Array.from({ length: n }, () => new Array(n).fill(undefined));
  const bleedDb: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const openDb: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const minFrames = Math.round(2 / hopS);
  const steadyR = Math.max(1, Math.round(0.05 / hopS));
  for (let u = 0; u < n; u++) {
    for (let t = 0; t < n; t++) {
      if (u === t) continue;
      const steady = lockstep(sm[u], sm[t], steadyR, opts.steadyDb);
      const hist = new Uint32Array(BINS * LEVELS);
      const diffs: number[] = [];
      for (let i = 0; i < f.count; i++) {
        if (talker[i] !== u || !steady[i]) continue;
        hist[binOf(sm[u][i]) * LEVELS + levelOf(sm[t][i])]++;
        diffs.push(sm[u][i] - sm[t][i]);
      }
      // Too little solo talk to measure (e.g. a guest who barely speaks): assume a plain offset.
      const known = diffs.length >= minFrames;
      bleedDb[u][t] = known ? Math.min(40, median(diffs)) : FALLBACK_BLEED_DB;
      curve[u][t] = known ? fitCurve(hist, opts.bleedQuantile) : undefined;
      // Bleed with t's gate open: the closest t gets to u. A gate releases slowly, so right after a loud
      // moment bleed can sit this close while u is already quieter, which the curve alone can't know.
      openDb[u][t] = known ? Math.max(opts.minOpenDb, quantile(diffs, opts.openQuantile)) : FALLBACK_BLEED_DB;
    }
  }

  const own = f.tracks.map(() => new Uint8Array(f.count));
  for (let t = 0; t < n; t++) {
    // The true background (room tone), not levelStats' floor: on a podcast mic the quieter moments are
    // mostly other people's bleed, which would hide the soft ends of this speaker's sentences.
    const floor = percentile(sm[t], 0.02, -110) + 8;
    for (let i = 0; i < f.count; i++) {
      const level = sm[t][i];
      if (level < floor) continue;
      let predicted = -Infinity;
      for (let u = 0; u < n; u++) {
        if (u === t || bleedDb[u][t] < SAME_AUDIO_DB) continue;
        const c = curve[u][t];
        predicted = Math.max(predicted, sm[u][i] - openDb[u][t], c ? c[binOf(sm[u][i])] : -Infinity);
      }
      if (level > predicted + opts.marginDb) own[t][i] = 1;
    }
    tidy(own[t], Math.round(0.15 / hopS), Math.round(0.06 / hopS));
  }
  return { hop: f.hop, sampleRate: f.sampleRate, count: f.count, trackIds: f.tracks.map((t) => t.trackId), own, bleedDb };
}

/**
 * Whether a word on `trackId` (timeline ranges) is that mic's own speech. Transcription word times can be
 * off by a fraction of a second, so this only rejects a word when the time around it clearly belongs to
 * someone else and hardly at all to this mic. Errs on the side of keeping words.
 */
export function isOwnSpeech(map: SpeakerMap, trackId: string, ranges: { start: number; end: number }[]): boolean {
  const t = map.trackIds.indexOf(trackId);
  if (t < 0 || map.trackIds.length < 2) return true;
  const pad = Math.round((0.25 * map.sampleRate) / map.hop);
  let mine = 0;
  let others = 0;
  for (const r of ranges) {
    const a = Math.max(0, Math.floor(r.start / map.hop) - pad);
    const b = Math.min(map.count, Math.ceil(r.end / map.hop) + pad);
    for (let i = a; i < b; i++) {
      if (map.own[t][i]) mine++;
      else if (map.own.some((o, u) => u !== t && o[i])) others++;
    }
  }
  return mine + others === 0 || mine / (mine + others) >= 0.15;
}

/** Share of the time around [start, end) (timeline frames, ±0.25 s) in which this mic carries its own speech. */
export function ownFraction(map: SpeakerMap, trackId: string, start: number, end: number): number {
  const t = map.trackIds.indexOf(trackId);
  if (t < 0) return 0;
  const pad = Math.round((0.25 * map.sampleRate) / map.hop);
  const a = Math.max(0, Math.floor(start / map.hop) - pad);
  const b = Math.min(map.count, Math.ceil(end / map.hop) + pad);
  let mine = 0;
  for (let i = a; i < b; i++) mine += map.own[t][i];
  return b > a ? mine / (b - a) : 0;
}

export interface MicWords {
  trackId: string;
  /** Timeline frames, sorted by start. */
  words: { text: string; start: number; end: number }[];
}

const normWord = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");

/**
 * Phrases two mics both transcribed at about the same time: one of them only heard the other person, as
 * bleed that the separation let through (at the very start of a recording, or around crosstalk). Word
 * times differ between mics by up to a second, so words are matched by text within `withinS`, and only
 * runs of two or more words in a row count (two people both saying "yeah" at once is normal). The copy
 * on the mic with clearly less of its own speech around the phrase is returned, as [mic, word] indexes;
 * when that isn't clear, both copies stay.
 */
export function duplicatePhrases(map: SpeakerMap, mics: readonly MicWords[], withinS = 1.25): [mic: number, word: number][] {
  const within = withinS * map.sampleRate;
  const out = new Map<string, [number, number]>();
  for (let a = 0; a < mics.length; a++) {
    for (let b = a + 1; b < mics.length; b++) {
      if (mics[a].trackId === mics[b].trackId) continue;
      const A = mics[a].words;
      const B = mics[b].words;
      const na = A.map((w) => normWord(w.text));
      const nb = B.map((w) => normWord(w.text));
      const key = (i: number, j: number) => i * B.length + j;
      const match = new Set<number>();
      let lo = 0;
      for (let i = 0; i < A.length; i++) {
        if (!na[i]) continue;
        while (lo < B.length && B[lo].start < A[i].start - within) lo++;
        for (let j = lo; j < B.length && B[j].start <= A[i].start + within; j++) if (na[i] === nb[j]) match.add(key(i, j));
      }
      for (const k of match) {
        const i = Math.floor(k / B.length);
        const j = k % B.length;
        if (i > 0 && j > 0 && match.has(key(i - 1, j - 1))) continue; // not the start of a run
        let n = 1;
        while (i + n < A.length && j + n < B.length && match.has(key(i + n, j + n))) n++;
        if (n < 2) continue;
        const sa = ownFraction(map, mics[a].trackId, A[i].start, A[i + n - 1].end);
        const sb = ownFraction(map, mics[b].trackId, B[j].start, B[j + n - 1].end);
        if (Math.abs(sa - sb) < 0.2) continue;
        const [mic, from] = sa < sb ? [a, i] : [b, j];
        for (let m = 0; m < n; m++) out.set(`${mic}:${from + m}`, [mic, from + m]);
      }
    }
  }
  return [...out.values()];
}

/**
 * Timeline ranges (frames) where someone else is clearly talking and this mic isn't, keeping `holdS`
 * seconds clear around this mic's own speech and bridging the other speaker's pauses up to `bridgeS`.
 * Never includes moments where people talk over each other, or where nobody talks.
 */
export function othersTalking(map: SpeakerMap, trackId: string, o: { holdS: number; bridgeS: number; minS: number }): { start: number; end: number }[] {
  const t = map.trackIds.indexOf(trackId);
  if (t < 0 || map.trackIds.length < 2) return [];
  const hopS = map.hop / map.sampleRate;
  const hold = Math.round(o.holdS / hopS);
  const near = new Uint8Array(map.count);
  for (let i = 0; i < map.count; i++) {
    if (!map.own[t][i]) continue;
    for (let k = Math.max(0, i - hold); k <= Math.min(map.count - 1, i + hold); k++) near[k] = 1;
  }
  const mask = new Uint8Array(map.count);
  for (let i = 0; i < map.count; i++) {
    if (near[i]) continue;
    for (let u = 0; u < map.trackIds.length; u++) if (u !== t && map.own[u][i]) mask[i] = 1;
  }
  let last = -1;
  const bridge = Math.round(o.bridgeS / hopS);
  for (let i = 0; i < map.count; i++) {
    if (!mask[i]) continue;
    if (last >= 0 && i - last - 1 <= bridge) {
      let clear = true;
      for (let k = last + 1; k < i && clear; k++) if (near[k]) clear = false;
      if (clear) for (let k = last + 1; k < i; k++) mask[k] = 1;
    }
    last = i;
  }
  const out: { start: number; end: number }[] = [];
  const minLen = Math.round(o.minS / hopS);
  for (let i = 0; i < map.count; ) {
    if (!mask[i]) {
      i++;
      continue;
    }
    let e = i;
    while (e < map.count && mask[e]) e++;
    if (e - i >= minLen) out.push({ start: i * map.hop, end: e * map.hop });
    i = e;
  }
  return out;
}

/**
 * What the transcriber should not hear on a mic: every stretch away from this mic's own speech (kept with
 * `holdS` margins) in which someone else talks for at least `minOthersS`, edge to edge, so no slivers of
 * near-silence are left for Whisper to misplace words into. Overlapping talk is never removed.
 */
export function transcribeQuiet(map: SpeakerMap, trackId: string, holdS = 0.35, minOthersS = 0.3): { start: number; end: number }[] {
  const t = map.trackIds.indexOf(trackId);
  if (t < 0 || map.trackIds.length < 2) return [];
  const hopS = map.hop / map.sampleRate;
  const hold = Math.round(holdS / hopS);
  const near = new Uint8Array(map.count);
  for (let i = 0; i < map.count; i++) {
    if (!map.own[t][i]) continue;
    for (let k = Math.max(0, i - hold); k <= Math.min(map.count - 1, i + hold); k++) near[k] = 1;
  }
  const out: { start: number; end: number }[] = [];
  const minOthers = Math.round(minOthersS / hopS);
  for (let i = 0; i < map.count; ) {
    if (near[i]) {
      i++;
      continue;
    }
    let e = i;
    let others = 0;
    while (e < map.count && !near[e]) {
      if (map.own.some((o, u) => u !== t && o[e])) others++;
      e++;
    }
    if (others >= minOthers) out.push({ start: i * map.hop, end: e * map.hop });
    i = e;
  }
  return out;
}

/* --------------------------------------- bleed reduction --------------------------------------- */

export interface BleedParams {
  /** How much to turn a mic down while someone else is talking. Gentle by default. */
  reductionDb: number;
}

export const DEFAULT_BLEED: BleedParams = { reductionDb: -6 };

/**
 * Suggest turning each mic down while someone else is clearly talking and this mic isn't. Leaves a
 * quarter second of room around this mic's own speech, never touches overlapping talk or pauses where
 * nobody speaks, and skips short gaps so the level doesn't pump.
 */
export function detectBleed(map: SpeakerMap, trackNames: Record<string, string>, p: BleedParams = DEFAULT_BLEED): Detection[] {
  const out: Detection[] = [];
  for (const trackId of map.trackIds) {
    for (const r of othersTalking(map, trackId, { holdS: 0.25, bridgeS: 0.6, minS: 0.8 })) {
      out.push({
        id: `bleed_${trackId}_${r.start}`,
        kind: "bleed",
        start: r.start,
        end: r.end,
        trackIds: [trackId],
        action: "duck",
        gainDb: p.reductionDb,
        rampSeconds: 0.12,
        enabled: true,
        label: `${trackNames[trackId] ?? "Mic"} while others talk (${((r.end - r.start) / map.sampleRate).toFixed(1)}s)`,
      });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}
