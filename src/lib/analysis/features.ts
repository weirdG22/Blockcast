/**
 * One streaming pass over the timeline extracts cheap per-10 ms features for every track.
 * All "find dead air / breaths / bumps" detectors then run on these arrays instantly, so
 * tweaking a threshold in the UI never re-reads the audio.
 */
import { Biquad, biquadCoefs } from "@/lib/audio/dsp";
import type { Renderer } from "@/lib/audio/render";
import { audibleTracks } from "@/lib/audio/render";
import { projectLength } from "@/lib/project/ops";
import type { Project } from "@/lib/project/types";

export const FEATURE_HOP_SECONDS = 0.01;

export interface TrackFeatures {
  trackId: string;
  rmsDb: Float32Array;
  peakDb: Float32Array;
  /** Zero crossings per sample. */
  zcr: Float32Array;
  /** Energy fraction above ~3 kHz. */
  hfRatio: Float32Array;
  /** Energy fraction below ~100 Hz. */
  lfRatio: Float32Array;
  /** Energy fraction above ~5 kHz: where S and other hissing consonants sit. */
  vhfRatio: Float32Array;
  /** Energy fraction in ~500 Hz – 2.5 kHz: where breath noise (and vowels) sit. */
  midRatio: Float32Array;
}

export interface TimelineFeatures {
  hop: number;
  count: number;
  sampleRate: number;
  tracks: TrackFeatures[];
  mixRmsDb: Float32Array;
}

const toDb = (ms: number) => (ms > 1e-12 ? 10 * Math.log10(ms) : -120);

export async function extractFeatures(
  renderer: Renderer,
  project: Project,
  onProgress?: (f: number) => void,
  shouldCancel?: () => boolean,
): Promise<TimelineFeatures> {
  const sr = project.sampleRate;
  const hop = Math.round(FEATURE_HOP_SECONDS * sr);
  const total = projectLength(project);
  const count = Math.ceil(total / hop);
  const tracks = audibleTracks(project, {}).filter((t) => t.clips.length);
  const feats: TrackFeatures[] = tracks.map((t) => ({
    trackId: t.id,
    rmsDb: new Float32Array(count),
    peakDb: new Float32Array(count),
    zcr: new Float32Array(count),
    hfRatio: new Float32Array(count),
    lfRatio: new Float32Array(count),
    vhfRatio: new Float32Array(count),
    midRatio: new Float32Array(count),
  }));
  const mixRmsDb = new Float32Array(count);
  const hpf = tracks.map(() => new Biquad(biquadCoefs("highpass", sr, 3000, 0.707), 1));
  const lpf = tracks.map(() => new Biquad(biquadCoefs("lowpass", sr, 100, 0.707), 1));
  // Two cascaded high-passes for a steeper edge at 5 kHz; a band-pass for 500 Hz – 2.5 kHz.
  const vhpf = tracks.map(() => [new Biquad(biquadCoefs("highpass", sr, 5000, 0.707), 1), new Biquad(biquadCoefs("highpass", sr, 5000, 0.707), 1)]);
  const mbpf = tracks.map(() => [new Biquad(biquadCoefs("highpass", sr, 500, 0.707), 1), new Biquad(biquadCoefs("lowpass", sr, 2500, 0.707), 1)]);
  const chunkHops = 500;
  const chunk = hop * chunkHops;

  for (let t0 = 0, h0 = 0; t0 < total; t0 += chunk, h0 += chunkHops) {
    if (shouldCancel?.()) throw new Error("cancelled");
    const n = Math.min(chunk, total - t0);
    const mix = new Float32Array(n);
    const rendered = await Promise.all(tracks.map((t) => renderer.renderTrack(t, t0, n, false, true)));
    for (let ti = 0; ti < tracks.length; ti++) {
      const buf = rendered[ti];
      const mono = new Float32Array(n);
      for (const b of buf) for (let i = 0; i < n; i++) mono[i] += b[i] / buf.length;
      for (let i = 0; i < n; i++) mix[i] += mono[i];
      const hi = new Float32Array(mono);
      const lo = new Float32Array(mono);
      const vh = new Float32Array(mono);
      const md = new Float32Array(mono);
      hpf[ti].process([hi]);
      lpf[ti].process([lo]);
      for (const b of vhpf[ti]) b.process([vh]);
      for (const b of mbpf[ti]) b.process([md]);
      const f = feats[ti];
      const nh = Math.ceil(n / hop);
      for (let h = 0; h < nh && h0 + h < count; h++) {
        const a = h * hop;
        const e = Math.min(n, a + hop);
        let s = 0, sh = 0, sl = 0, sv = 0, sm = 0, pk = 0, z = 0;
        let prev = mono[a];
        for (let i = a; i < e; i++) {
          const v = mono[i];
          s += v * v;
          sh += hi[i] * hi[i];
          sl += lo[i] * lo[i];
          sv += vh[i] * vh[i];
          sm += md[i] * md[i];
          const av = Math.abs(v);
          if (av > pk) pk = av;
          if ((v >= 0) !== (prev >= 0)) z++;
          prev = v;
        }
        const len = e - a;
        f.rmsDb[h0 + h] = toDb(s / len);
        f.peakDb[h0 + h] = pk > 1e-6 ? 20 * Math.log10(pk) : -120;
        f.zcr[h0 + h] = z / len;
        f.hfRatio[h0 + h] = s > 1e-12 ? sh / s : 0;
        f.lfRatio[h0 + h] = s > 1e-12 ? sl / s : 0;
        f.vhfRatio[h0 + h] = s > 1e-12 ? sv / s : 0;
        f.midRatio[h0 + h] = s > 1e-12 ? sm / s : 0;
      }
    }
    const nh = Math.ceil(n / hop);
    for (let h = 0; h < nh && h0 + h < count; h++) {
      const a = h * hop;
      const e = Math.min(n, a + hop);
      let s = 0;
      for (let i = a; i < e; i++) s += mix[i] * mix[i];
      mixRmsDb[h0 + h] = toDb(s / (e - a));
    }
    onProgress?.(Math.min(1, (t0 + n) / total));
  }
  return { hop, count, sampleRate: sr, tracks: feats, mixRmsDb };
}
