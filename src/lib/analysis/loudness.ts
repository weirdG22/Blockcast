/**
 * Loudness measurement passes and the one-click "Podcast Master" leveling routine.
 */
import { LoudnessMeter } from "@/lib/audio/dsp";
import { Renderer, audibleTracks, trackChannelCount } from "@/lib/audio/render";
import type { SourceProvider } from "@/lib/audio/source";
import { defaultTrackFx, voiceFx } from "@/lib/project/defaults";
import { projectLength } from "@/lib/project/ops";
import type { MasterSettings, Project, Track, TrackFx } from "@/lib/project/types";

const CHUNK = 1 << 16;

export interface LoudnessStats {
  integrated: number;
  range: number;
  samplePeakDb: number;
}

type Progress = (fraction: number, label: string) => void;

function stats(m: LoudnessMeter): LoudnessStats {
  return {
    integrated: m.integrated(),
    range: m.range(),
    samplePeakDb: m.samplePeak > 0 ? 20 * Math.log10(m.samplePeak) : -Infinity,
  };
}

/** Measure the final mix (or a variant) over the whole timeline. */
export async function measureMix(
  sources: SourceProvider,
  project: Project,
  opts: { fx: boolean; master: boolean },
  onProgress?: (f: number) => void,
  shouldCancel?: () => boolean,
): Promise<LoudnessStats> {
  const r = new Renderer(sources, project);
  const meter = new LoudnessMeter(project.sampleRate, 2);
  const total = projectLength(project);
  for (let t = 0; t < total; t += CHUNK) {
    if (shouldCancel?.()) throw new Error("cancelled");
    const n = Math.min(CHUNK, total - t);
    meter.push(await r.render(t, n, opts));
    onProgress?.((t + n) / total);
  }
  return stats(meter);
}

/** Measure each track on its own (in parallel, one pass). Fader gain not applied. */
export async function measureTracks(
  sources: SourceProvider,
  project: Project,
  fx: boolean,
  onProgress?: (f: number) => void,
  shouldCancel?: () => boolean,
): Promise<Map<string, LoudnessStats>> {
  const r = new Renderer(sources, project);
  const tracks = audibleTracks(project, {}).filter((t) => t.clips.length);
  const meters = tracks.map((t) => new LoudnessMeter(project.sampleRate, trackChannelCount(t)));
  const total = projectLength(project);
  for (let t0 = 0; t0 < total; t0 += CHUNK) {
    if (shouldCancel?.()) throw new Error("cancelled");
    const n = Math.min(CHUNK, total - t0);
    const bufs = await Promise.all(tracks.map((t) => r.renderTrack(t, t0, n, fx, false)));
    bufs.forEach((b, i) => meters[i].push(b));
    onProgress?.((t0 + n) / total);
  }
  return new Map(tracks.map((t, i) => [t.id, stats(meters[i])]));
}

export interface MasterOptions {
  targetLufs: number;
  /** Apply the voice chain (HPF, EQ, compressor) to every track. */
  applyVoiceFx: boolean;
  /** Level every voice track to the same loudness before mixing. */
  balanceTracks: boolean;
  ceilingDb: number;
}

export interface MasterResult {
  tracks: { id: string; fx: TrackFx; gainDb: number; measured: number }[];
  master: MasterSettings;
  before: LoudnessStats;
  after: LoudnessStats;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const finite = (v: number, fallback: number) => (Number.isFinite(v) ? v : fallback);

export async function podcastMaster(
  sources: SourceProvider,
  project: Project,
  opts: MasterOptions,
  onProgress: Progress,
  shouldCancel?: () => boolean,
): Promise<MasterResult> {
  // Passes: current mix, [raw tracks, processed tracks], mix, verify, and (if needed) fine-tune.
  // The fine-tune slot is always reserved so progress never runs past 100%.
  const steps = (opts.balanceTracks || opts.applyVoiceFx ? 5 : 3) + 1;
  let step = 0;
  const prog = (label: string) => (f: number) => onProgress(Math.min(1, (step + Math.min(1, f)) / steps), label);

  let p: Project = project;
  const before = await measureMix(sources, p, { fx: true, master: true }, prog("Measuring current mix"), shouldCancel);
  step++;

  const trackResults = new Map<string, { fx: TrackFx; gainDb: number; measured: number }>();

  if (opts.balanceTracks || opts.applyVoiceFx) {
    // 1) Raw loudness per track → input gain so every voice hits the compressor at a similar level.
    const raw = await measureTracks(sources, p, false, prog("Measuring each track"), shouldCancel);
    step++;
    p = {
      ...p,
      tracks: p.tracks.map((t: Track) => {
        const m = raw.get(t.id);
        if (!m || !Number.isFinite(m.integrated)) return t;
        const base: TrackFx = opts.applyVoiceFx ? voiceFx() : { ...(t.fx ?? defaultTrackFx()) };
        base.inputGainDb = clamp(-23 - m.integrated, -24, 30);
        return { ...t, fx: base };
      }),
    };
    // 2) Processed loudness per track → fader so voices are balanced.
    const processed = await measureTracks(sources, p, true, prog("Balancing voices"), shouldCancel);
    step++;
    const voiceTarget = -20;
    p = {
      ...p,
      tracks: p.tracks.map((t) => {
        const m = processed.get(t.id);
        if (!m || !Number.isFinite(m.integrated)) return t;
        const gainDb = opts.balanceTracks ? clamp(voiceTarget - m.integrated, -24, 24) : t.gainDb;
        trackResults.set(t.id, { fx: t.fx, gainDb, measured: m.integrated });
        return { ...t, gainDb };
      }),
    };
  }

  // 3) Mix loudness without limiter → master gain, then verify with limiter and correct once.
  const noLimiter: Project = { ...p, master: { ...p.master, gainDb: 0, limiter: { ...p.master.limiter, enabled: false } } };
  const mix = await measureMix(sources, noLimiter, { fx: true, master: true }, prog("Measuring mix"), shouldCancel);
  step++;
  let gainDb = clamp(opts.targetLufs - finite(mix.integrated, opts.targetLufs), -30, 40);
  let master: MasterSettings = {
    ...p.master,
    gainDb,
    targetLufs: opts.targetLufs,
    limiter: { enabled: true, ceilingDb: opts.ceilingDb, releaseMs: p.master.limiter.releaseMs || 80 },
  };
  p = { ...p, master };
  let after = await measureMix(sources, p, { fx: true, master: true }, prog("Verifying"), shouldCancel);
  step++;
  const err = opts.targetLufs - finite(after.integrated, opts.targetLufs);
  if (Math.abs(err) > 0.3) {
    gainDb = clamp(gainDb + err, -30, 40);
    master = { ...master, gainDb };
    p = { ...p, master };
    after = await measureMix(sources, p, { fx: true, master: true }, prog("Fine-tuning"), shouldCancel);
  }
  master = { ...master, measuredLufs: after.integrated };

  return {
    tracks: [...trackResults.entries()].map(([id, v]) => ({ id, ...v })),
    master,
    before,
    after,
  };
}
