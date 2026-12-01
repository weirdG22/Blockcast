"use client";
/**
 * Holds the non-serializable runtime pieces: open audio sources, waveform peaks and the player.
 */
import { Player } from "@/lib/audio/player";
import { buildLevels, type PeakData } from "@/lib/audio/peaks";
import { WavSource, type SourceProvider } from "@/lib/audio/source";
import { runJob } from "@/lib/jobs";
import type { MediaHandle } from "@/lib/media/reader";
import { resolveProjectMedia, type Layout, type MissingSource } from "@/lib/media/resolve";
import { newProject } from "@/lib/project/defaults";
import type { Project, SourceMeta } from "@/lib/project/types";
import { getCache } from "@/lib/storage/local";

type Listener = () => void;

/** Peaks are keyed by audio content, so the same recording used in two projects shares them. */
export const peaksKey = (m: SourceMeta) => m.dataFingerprint ?? m.id;

class Engine implements SourceProvider {
  readonly sources = new Map<string, WavSource>();
  readonly peaks = new Map<string, PeakData>();
  readonly player: Player;
  private listeners = new Set<Listener>();

  constructor() {
    this.player = new Player(this, newProject("empty"));
  }

  get(id: string) {
    return this.sources.get(id);
  }

  onPeaks(l: Listener) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private emit() {
    for (const l of this.listeners) l();
  }

  /** Handles for every playable source (posted to workers). */
  handles(project: Project): Record<string, MediaHandle> {
    const out: Record<string, MediaHandle> = {};
    for (const s of project.sources) {
      const src = this.sources.get(s.id);
      if (src) out[s.id] = src.handle;
    }
    return out;
  }

  /** Source metadata as it applies on this machine (the WAV header layout can differ between copies). */
  effectiveMeta(project: Project): SourceMeta[] {
    return project.sources.map((s) => this.sources.get(s.id)?.meta ?? s);
  }

  registerSource(meta: SourceMeta, handle: MediaHandle, layout?: Layout) {
    this.sources.set(meta.id, new WavSource(layout ? { ...meta, ...layout } : meta, handle));
    this.emit();
  }

  unregister(id: string) {
    this.sources.delete(id);
    this.emit();
  }

  clear() {
    this.player.stop();
    this.sources.clear();
    this.peaks.clear();
    this.emit();
  }

  /** Load peaks from the cache, or compute them in the worker. Resolves with per-channel peak levels when computed. */
  async ensurePeaks(meta: SourceMeta, onProgress?: (f: number) => void): Promise<number[] | undefined> {
    const key = peaksKey(meta);
    if (this.peaks.has(key)) return undefined;
    const cache = await getCache();
    const stored = (await cache.getPeaks(key)) ?? (key !== meta.id ? await cache.getPeaks(meta.id) : undefined);
    if (stored) {
      this.peaks.set(key, { sourceId: meta.id, levels: buildLevels(stored) });
      this.emit();
      return undefined;
    }
    const src = this.sources.get(meta.id);
    if (!src) return undefined;
    const { base, channelPeak } = await runJob<{ base: Int16Array[]; channelPeak: number[] }>(
      { type: "peaks", meta: src.meta, media: src.handle },
      (f) => onProgress?.(f),
    ).promise;
    this.peaks.set(key, { sourceId: meta.id, levels: buildLevels(base) });
    this.emit();
    void cache.putPeaks(key, base);
    return channelPeak;
  }

  peaksFor(meta: SourceMeta) {
    return this.peaks.get(peaksKey(meta));
  }

  /** Peaks indexed by source id (what the timeline drawing code looks up). */
  peaksBySource(sources: readonly SourceMeta[]): Map<string, PeakData> {
    const m = new Map<string, PeakData>();
    for (const s of sources) {
      const p = this.peaksFor(s);
      if (p) m.set(s.id, p);
    }
    return m;
  }

  /**
   * Find and open every source of a project on this machine. Returns what couldn't be found
   * (shown in the "Locate audio files" dialog).
   */
  async openProject(project: Project, opts: { requestPermission?: boolean } = {}): Promise<MissingSource[]> {
    this.clear();
    this.player.setProject(project, false);
    const { resolved, missing } = await resolveProjectMedia(project, opts);
    for (const s of project.sources) {
      const r = resolved.get(s.id);
      if (r) this.sources.set(s.id, new WavSource({ ...s, ...r.layout }, r.handle));
    }
    this.emit();
    await Promise.all(project.sources.filter((s) => this.sources.has(s.id)).map((s) => this.ensurePeaks(s).catch(() => undefined)));
    return missing;
  }
}

let engine: Engine | undefined;
export function getEngine(): Engine {
  if (!engine) engine = new Engine();
  return engine;
}
