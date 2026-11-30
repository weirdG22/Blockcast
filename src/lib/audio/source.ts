/**
 * Random-access reader over a WAV Blob. Only the requested range is read from disk
 * (Blob.slice is lazy), so multi-hour, multi-channel files never need to fit in memory.
 */
import { decodePcm } from "./wav";
import type { SourceMeta } from "@/lib/project/types";

const BLOCK_FRAMES = 1 << 15; // 32768 frames (~0.7 s at 48 kHz)

export class WavSource {
  private cache = new Map<string, Float32Array[]>();
  private inflight = new Map<string, Promise<Float32Array[]>>();
  private maxBlocks: number;

  constructor(
    public readonly meta: SourceMeta,
    public readonly blob: Blob,
    cacheMB = 96,
  ) {
    // Rough bound: each cached block holds BLOCK_FRAMES * channelsRequested * 4 bytes.
    this.maxBlocks = Math.max(8, Math.floor((cacheMB * 1024 * 1024) / (BLOCK_FRAMES * 4 * 2)));
  }

  private async loadBlock(block: number, channels: readonly number[]): Promise<Float32Array[]> {
    const key = `${channels.join(",")}:${block}`;
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const p = (async () => {
      const m = this.meta;
      const startFrame = block * BLOCK_FRAMES;
      const frames = Math.min(BLOCK_FRAMES, m.frames - startFrame);
      if (frames <= 0) return channels.map(() => new Float32Array(0));
      const off = m.dataOffset + startFrame * m.blockAlign;
      const buf = await this.blob.slice(off, off + frames * m.blockAlign).arrayBuffer();
      const data = decodePcm(buf, m, channels);
      this.cache.set(key, data);
      while (this.cache.size > this.maxBlocks) {
        const first = this.cache.keys().next().value;
        if (first === undefined) break;
        this.cache.delete(first);
      }
      return data;
    })();
    this.inflight.set(key, p);
    try {
      return await p;
    } finally {
      this.inflight.delete(key);
    }
  }

  /**
   * Read `frames` frames starting at `start` for the given channels. Out-of-range parts are zero.
   */
  async read(start: number, frames: number, channels: readonly number[]): Promise<Float32Array[]> {
    const out = channels.map(() => new Float32Array(frames));
    const a = Math.max(0, start);
    const b = Math.min(this.meta.frames, start + frames);
    if (b <= a) return out;
    const firstBlock = Math.floor(a / BLOCK_FRAMES);
    const lastBlock = Math.floor((b - 1) / BLOCK_FRAMES);
    const blocks = await Promise.all(
      Array.from({ length: lastBlock - firstBlock + 1 }, (_, i) => this.loadBlock(firstBlock + i, channels)),
    );
    for (let bi = 0; bi < blocks.length; bi++) {
      const blockStart = (firstBlock + bi) * BLOCK_FRAMES;
      const s = Math.max(a, blockStart);
      const e = Math.min(b, blockStart + BLOCK_FRAMES);
      for (let c = 0; c < channels.length; c++) {
        out[c].set(blocks[bi][c].subarray(s - blockStart, e - blockStart), s - start);
      }
    }
    return out;
  }

  /** Sequential reads for long analysis passes (bypasses the cache). */
  async readUncached(start: number, frames: number, channels: readonly number[]): Promise<Float32Array[]> {
    const m = this.meta;
    const a = Math.max(0, start);
    const b = Math.min(m.frames, start + frames);
    const out = channels.map(() => new Float32Array(frames));
    if (b <= a) return out;
    const buf = await this.blob.slice(m.dataOffset + a * m.blockAlign, m.dataOffset + b * m.blockAlign).arrayBuffer();
    const data = decodePcm(buf, m, channels);
    for (let c = 0; c < channels.length; c++) out[c].set(data[c], a - start);
    return out;
  }

  clearCache() {
    this.cache.clear();
  }
}

export interface SourceProvider {
  get(sourceId: string): WavSource | undefined;
}
