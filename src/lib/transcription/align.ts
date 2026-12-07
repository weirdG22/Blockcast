/**
 * Place Whisper's words on the audio it heard.
 *
 * whisper.cpp's own word times (`offsets`) come from a heuristic that drifts, most of all after pauses and in the
 * packed audio a multitrack mic is transcribed from (other people's talk cut out, with short gaps): words were
 * landing up to a second early, in silence, or piled onto the end of the stretch before. Its DTW times (`-dtw`,
 * from the model's attention) put each word in the right stretch of speech but run about 0.15 s late and only mark
 * where a word starts. So: start from the DTW time less that lag, then use the audio level to snap the first word
 * of a phrase onto where the speech starts, and to end the last word of a phrase where the sound stops.
 *
 * Pure and dependency-free: used by the desktop transcriber's main process. Times are in seconds of the heard audio.
 */

export interface HeardWord {
  text: string;
  /** whisper.cpp's word start and end. */
  from: number;
  to: number;
  /** DTW time of the word's first token, when available. */
  dtw?: number;
}

export interface PlacedWord {
  text: string;
  start: number;
  end: number;
}

/** Level (dB) of every `hopS` of audio. */
export function levelsDb(samples: ArrayLike<number>, sampleRate: number, scale = 1, hopS = 0.01): Float32Array {
  const hop = Math.max(1, Math.round(sampleRate * hopS));
  const n = Math.floor(samples.length / hop);
  const out = new Float32Array(n);
  for (let h = 0; h < n; h++) {
    let s = 0;
    for (let i = h * hop; i < (h + 1) * hop; i++) {
      const v = samples[i] * scale;
      s += v * v;
    }
    out[h] = s / hop > 1e-12 ? 10 * Math.log10(s / hop) : -120;
  }
  return out;
}

const DTW_LAG_S = 0.15;
const MIN_WORD_S = 0.08;

export function alignWords(words: readonly HeardWord[], levels: Float32Array, hopS = 0.01): PlacedWord[] {
  if (!words.length) return [];
  // Speech: 20 dB over the quietest tenth of the audio (digital silence, such as packing gaps, left out).
  const sorted = Array.from(levels).filter((v) => v > -110).sort((a, b) => a - b);
  const thr = sorted.length ? sorted[Math.floor(0.1 * (sorted.length - 1))] + 20 : Infinity;
  const voiced = (t: number) => {
    const i = Math.round(t / hopS);
    return i >= 0 && i < levels.length && levels[i] > thr;
  };

  // 1) Starts: DTW less its lag (whisper.cpp's own start without DTW), kept in order.
  const start = words.map((w) => (w.dtw !== undefined && w.dtw >= 0 ? Math.max(0, w.dtw - DTW_LAG_S) : w.from));
  for (let i = 1; i < start.length; i++) start[i] = Math.max(start[i], start[i - 1] + 0.02);

  // 2) Snap onto speech: a start in silence moves forward to the sound (up to 0.4 s, not past the next word); a
  //    start just after the speech began (up to 0.3 s, not before the previous word) moves back to where it began.
  for (let i = 0; i < start.length; i++) {
    const s = start[i];
    const next = i + 1 < start.length ? start[i + 1] : s + 1;
    const prev = i > 0 ? start[i - 1] : -Infinity;
    if (!voiced(s)) {
      for (let t = s; t < Math.min(next, s + 0.4); t += hopS) {
        if (voiced(t)) {
          start[i] = t;
          break;
        }
      }
    } else {
      for (let t = s; t > Math.max(prev + 0.02, s - 0.3); t -= hopS) {
        if (!voiced(t - hopS) && !voiced(t - 0.1)) {
          start[i] = t;
          break;
        }
      }
    }
  }

  // 3) Ends: where the next word starts, or where the sound stops if a pause comes first.
  return words.map((w, i) => {
    const s = start[i];
    let e = Math.min(i + 1 < start.length ? start[i + 1] : Math.max(w.to, s + 0.6), s + 1.2);
    let lastVoiced = -1;
    for (let t = s; t < e; t += hopS) if (voiced(t)) lastVoiced = t;
    if (lastVoiced >= 0 && e - lastVoiced > 0.15) e = lastVoiced + 0.06;
    return { text: w.text, start: s, end: Math.max(e, s + MIN_WORD_S) };
  });
}

/** whisper.cpp's DTW preset for a model id ("large-v3-turbo" → "large.v3.turbo"), if it has one. */
export function dtwPreset(model: string): string | undefined {
  const p = model.replace(/-/g, ".");
  return /^(tiny|base|small|medium)(\.en)?$|^large\.v[123](\.turbo)?$/.test(p) ? p : undefined;
}
