/**
 * Who's talking, from multitrack mic levels.
 *
 * Every mic hears the other people in the room at a fairly constant offset (bleed): when the guest
 * talks, the host's mic carries the guest about 10–25 dB down. We measure that offset for every pair of
 * mics from the recording itself, predict how loud bleed should be on each mic at every moment, and call
 * a mic "talking" only while it is clearly louder than that prediction. When two people talk over each
 * other, both mics sit well above their predicted bleed, so both count as talking.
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
}

export const DEFAULT_SPEAKER_OPTIONS: SpeakerOptions = { marginDb: 6 };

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
  const stats = f.tracks.map((t) => levelStats(t.rmsDb));

  // Bleed offset per pair, measured while u talks near its normal level and is the louder mic.
  const bleedDb: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const minFrames = Math.round(2 / hopS);
  for (let u = 0; u < n; u++) {
    for (let t = 0; t < n; t++) {
      if (u === t) continue;
      const d: number[] = [];
      for (let i = 0; i < f.count; i++) {
        if (sm[u][i] < stats[u].speechDb - 10) continue;
        const diff = sm[u][i] - sm[t][i];
        if (diff > 0) d.push(diff);
      }
      bleedDb[u][t] = d.length >= minFrames ? Math.min(40, median(d)) : FALLBACK_BLEED_DB;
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
        predicted = Math.max(predicted, sm[u][i] - bleedDb[u][t]);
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
