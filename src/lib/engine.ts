"use client";
/**
 * Holds the non-serializable runtime pieces: open source files, waveform peaks and the player.
 */
import { Player } from "@/lib/audio/player";
import { buildLevels, type PeakData } from "@/lib/audio/peaks";
import { WavSource, type SourceProvider } from "@/lib/audio/source";
import { runJob } from "@/lib/jobs";
import { newProject } from "@/lib/project/defaults";
import type { Project, SourceMeta } from "@/lib/project/types";
import { getStorage } from "@/lib/storage/local";

type Listener = () => void;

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

  blobs(project: Project): Record<string, Blob> {
    const out: Record<string, Blob> = {};
    for (const s of project.sources) {
      const src = this.sources.get(s.id);
      if (src) out[s.id] = src.blob;
    }
    return out;
  }

  registerSource(meta: SourceMeta, blob: Blob) {
    this.sources.set(meta.id, new WavSource(meta, blob));
  }

  clear() {
    this.player.stop();
    this.sources.clear();
    this.peaks.clear();
    this.emit();
  }

  /** Load peaks from storage, or compute them in the worker. Resolves with per-channel peak levels. */
  async ensurePeaks(meta: SourceMeta, onProgress?: (f: number) => void): Promise<number[] | undefined> {
    if (this.peaks.has(meta.id)) return undefined;
    const storage = await getStorage();
    const stored = await storage.getPeaks(meta.id);
    if (stored) {
      this.peaks.set(meta.id, { sourceId: meta.id, levels: buildLevels(stored) });
      this.emit();
      return undefined;
    }
    const src = this.sources.get(meta.id);
    if (!src) return undefined;
    const { base, channelPeak } = await runJob<{ base: Int16Array[]; channelPeak: number[] }>(
      { type: "peaks", meta, blob: src.blob },
      (f) => onProgress?.(f),
    ).promise;
    this.peaks.set(meta.id, { sourceId: meta.id, levels: buildLevels(base) });
    this.emit();
    void storage.putPeaks(meta.id, base);
    return channelPeak;
  }

  /** Open every source of a stored project. Returns ids of sources whose audio is missing. */
  async openProject(project: Project): Promise<string[]> {
    this.clear();
    const storage = await getStorage();
    const missing: string[] = [];
    for (const s of project.sources) {
      const blob = await storage.getSourceFile(s.id);
      if (!blob) {
        missing.push(s.id);
        continue;
      }
      this.registerSource(s, blob);
    }
    this.player.setProject(project, false);
    await Promise.all(project.sources.filter((s) => this.sources.has(s.id)).map((s) => this.ensurePeaks(s)));
    return missing;
  }
}

let engine: Engine | undefined;
export function getEngine(): Engine {
  if (!engine) engine = new Engine();
  return engine;
}
