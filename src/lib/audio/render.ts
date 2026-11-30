/**
 * Timeline renderer: turns the non-destructive project (clips + gain regions + fx) into audio.
 * Used for playback (main thread), analysis and export (worker) so results are identical.
 */
import { Biquad, biquadCoefs, Compressor, dbToGain, Gate, Limiter } from "./dsp";
import type { SourceProvider } from "./source";
import { clipEnd, regionGainAt } from "@/lib/project/ops";
import type { Project, Track, TrackFx } from "@/lib/project/types";

export interface RenderOptions {
  /** Apply per-track effects (HPF, gate, EQ, compressor). */
  fx: boolean;
  /** Apply master gain + limiter. */
  master: boolean;
  /** Restrict to these tracks (mute/solo still respected unless ignoreMuteSolo). */
  trackIds?: string[];
  ignoreMuteSolo?: boolean;
}

class TrackChain {
  readonly key: string;
  private stages: { process(b: Float32Array[]): void; reset(): void }[] = [];
  constructor(fx: TrackFx, sr: number, channels: number) {
    this.key = chainKey(fx, channels);
    if (fx.inputGainDb) {
      const g = dbToGain(fx.inputGainDb);
      this.stages.push({ process: (b) => { for (const x of b) for (let i = 0; i < x.length; i++) x[i] *= g; }, reset() {} });
    }
    if (fx.highpass.enabled) this.stages.push(new Biquad(biquadCoefs("highpass", sr, fx.highpass.freq, 0.707), channels));
    if (fx.gate.enabled) this.stages.push(new Gate(fx.gate, sr));
    if (fx.eq.enabled) {
      const e = fx.eq;
      if (e.lowShelfDb) this.stages.push(new Biquad(biquadCoefs("lowshelf", sr, e.lowShelfFreq, 0.707, e.lowShelfDb), channels));
      if (e.presenceDb) this.stages.push(new Biquad(biquadCoefs("peaking", sr, e.presenceFreq, 0.9, e.presenceDb), channels));
      if (e.highShelfDb) this.stages.push(new Biquad(biquadCoefs("highshelf", sr, e.highShelfFreq, 0.707, e.highShelfDb), channels));
    }
    if (fx.compressor.enabled) this.stages.push(new Compressor(fx.compressor, sr));
  }
  get empty() {
    return this.stages.length === 0;
  }
  process(b: Float32Array[]) {
    for (const s of this.stages) s.process(b);
  }
  reset() {
    for (const s of this.stages) s.reset();
  }
}

function chainKey(fx: TrackFx, channels: number) {
  return `${channels}|${JSON.stringify(fx)}`;
}

export function trackChannelCount(track: Track): 1 | 2 {
  return track.clips.some((c) => c.channels.length > 1) ? 2 : 1;
}

export function audibleTracks(p: Project, opts: Pick<RenderOptions, "trackIds" | "ignoreMuteSolo">): Track[] {
  let tracks = p.tracks;
  if (opts.trackIds) tracks = tracks.filter((t) => opts.trackIds!.includes(t.id));
  if (opts.ignoreMuteSolo) return tracks;
  const anySolo = p.tracks.some((t) => t.solo);
  return tracks.filter((t) => (anySolo ? t.solo : !t.mute));
}

export class Renderer {
  private chains = new Map<string, TrackChain>();
  private limiter?: Limiter;
  private limiterKey = "";
  private nextT = Number.NaN;

  constructor(
    private sources: SourceProvider,
    private project: Project,
  ) {}

  setProject(p: Project) {
    this.project = p;
  }

  get sampleRate() {
    return this.project.sampleRate;
  }

  /** Reset all effect state (call on seek / discontinuity). */
  reset() {
    for (const c of this.chains.values()) c.reset();
    this.limiter?.reset();
    this.nextT = Number.NaN;
  }

  /** Raw track audio: clips with clip gain, splice fades and gain regions. No fx, no fader. */
  async renderTrackRaw(track: Track, t0: number, n: number): Promise<Float32Array[]> {
    const chs = trackChannelCount(track);
    const out = Array.from({ length: chs }, () => new Float32Array(n));
    const t1 = t0 + n;
    const jobs: Promise<void>[] = [];
    for (const c of track.clips) {
      const ce = clipEnd(c);
      if (ce <= t0 || c.start >= t1) continue;
      const src = this.sources.get(c.sourceId);
      if (!src) continue;
      const a = Math.max(t0, c.start);
      const b = Math.min(t1, ce);
      const len = b - a;
      const srcA = c.srcStart + (a - c.start);
      jobs.push(
        src.read(srcA, len, c.channels).then((data) => {
          const regions = track.gainRegions.filter(
            (g) => g.sourceId === c.sourceId && g.start < srcA + len && g.end > srcA,
          );
          const clipGain = dbToGain(c.gainDb);
          const hasEnv = regions.length > 0 || c.fadeIn > 0 || c.fadeOut > 0;
          const off = a - t0;
          let env: Float32Array | undefined;
          if (hasEnv) {
            env = new Float32Array(len);
            for (let i = 0; i < len; i++) {
              const posInClip = a - c.start + i;
              let g = clipGain;
              if (posInClip < c.fadeIn) g *= posInClip / c.fadeIn;
              const fromEnd = c.length - posInClip;
              if (fromEnd <= c.fadeOut) g *= (fromEnd - 1) / c.fadeOut;
              for (const r of regions) g *= regionGainAt(r, srcA + i);
              env[i] = g;
            }
          }
          for (let ch = 0; ch < chs; ch++) {
            const d = data[Math.min(ch, data.length - 1)];
            const o = out[ch];
            if (env) for (let i = 0; i < len; i++) o[off + i] += d[i] * env[i];
            else if (clipGain === 1) for (let i = 0; i < len; i++) o[off + i] += d[i];
            else for (let i = 0; i < len; i++) o[off + i] += d[i] * clipGain;
          }
        }),
      );
    }
    await Promise.all(jobs);
    return out;
  }

  private chainFor(track: Track): TrackChain {
    const chs = trackChannelCount(track);
    const key = chainKey(track.fx, chs);
    let c = this.chains.get(track.id);
    if (!c || c.key !== key) {
      c = new TrackChain(track.fx, this.project.sampleRate, chs);
      this.chains.set(track.id, c);
    }
    return c;
  }

  /** Track audio after fx (and optionally fader gain), before pan. */
  async renderTrack(track: Track, t0: number, n: number, fx: boolean, fader = false): Promise<Float32Array[]> {
    const buf = await this.renderTrackRaw(track, t0, n);
    if (fx) {
      const chain = this.chainFor(track);
      if (!chain.empty) chain.process(buf);
    }
    if (fader && track.gainDb !== 0) {
      const g = dbToGain(track.gainDb);
      for (const b of buf) for (let i = 0; i < b.length; i++) b[i] *= g;
    }
    return buf;
  }

  private async mixRaw(t0: number, n: number, opts: RenderOptions): Promise<[Float32Array, Float32Array]> {
    const L = new Float32Array(n);
    const R = new Float32Array(n);
    const tracks = audibleTracks(this.project, opts);
    const rendered = await Promise.all(tracks.map((t) => this.renderTrack(t, t0, n, opts.fx)));
    tracks.forEach((t, ti) => {
      const buf = rendered[ti];
      const g = dbToGain(t.gainDb);
      if (buf.length === 1) {
        const theta = ((t.pan + 1) * Math.PI) / 4;
        const gl = Math.cos(theta) * g;
        const gr = Math.sin(theta) * g;
        const m = buf[0];
        for (let i = 0; i < n; i++) {
          L[i] += m[i] * gl;
          R[i] += m[i] * gr;
        }
      } else {
        const gl = g * Math.min(1, 1 - t.pan);
        const gr = g * Math.min(1, 1 + t.pan);
        for (let i = 0; i < n; i++) {
          L[i] += buf[0][i] * gl;
          R[i] += buf[1][i] * gr;
        }
      }
    });
    if (opts.master) {
      const mg = dbToGain(this.project.master.gainDb);
      if (mg !== 1) for (let i = 0; i < n; i++) { L[i] *= mg; R[i] *= mg; }
    }
    return [L, R];
  }

  /**
   * Render the stereo mix for timeline range [t0, t0+n). Sequential calls (t0 == previous end)
   * keep effect state; any jump resets it.
   */
  async render(t0: number, n: number, opts: RenderOptions): Promise<[Float32Array, Float32Array]> {
    const lim = this.project.master.limiter;
    const useLimiter = opts.master && lim.enabled;
    if (t0 !== this.nextT) this.reset();
    if (!useLimiter) {
      this.nextT = t0 + n;
      return this.mixRaw(t0, n, opts);
    }
    const key = `${lim.ceilingDb}|${lim.releaseMs}`;
    if (!this.limiter || key !== this.limiterKey) {
      this.limiter = new Limiter(lim.ceilingDb, lim.releaseMs, this.project.sampleRate, 2);
      this.limiterKey = key;
      if (t0 === this.nextT) this.nextT = Number.NaN; // force re-prime
    }
    const lat = this.limiter.latency;
    if (t0 !== this.nextT) {
      this.limiter.reset();
      const prime = await this.mixRaw(t0, lat, opts);
      this.limiter.process(prime);
    }
    const mix = await this.mixRaw(t0 + lat, n, opts);
    this.limiter.process(mix);
    this.nextT = t0 + n;
    return mix;
  }
}
