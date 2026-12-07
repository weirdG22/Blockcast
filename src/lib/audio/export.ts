/**
 * Streaming export: renders the timeline in chunks and encodes WAV or MP3 without ever holding the
 * whole mix in memory. Runs inside the jobs worker.
 */
import { Mp3Encoder } from "@breezystack/lamejs";
import { buildId3 } from "./id3";
import { Renderer } from "./render";
import type { SourceProvider } from "./source";
import type { AudioTags } from "./tags";
import { buildMarkerChunks, buildTagChunks, buildWavHeader, encodePcm } from "./wav";
import { projectLength } from "@/lib/project/ops";
import type { Project } from "@/lib/project/types";

export interface ExportOptions {
  format: "wav" | "mp3";
  bitsPerSample: 16 | 24 | 32;
  float: boolean;
  mp3Kbps: number;
  mono: boolean;
  range?: { start: number; end: number };
  includeMarkers: boolean;
  tags?: AudioTags;
}

/** LIST/INFO ids for WAV tags. */
export function wavInfo(t: AudioTags): [string, string | undefined][] {
  return [
    ["INAM", t.title],
    ["IART", t.artist],
    ["IPRD", t.album],
    ["ITRK", t.track],
    ["ICRD", t.year],
    ["IGNR", t.genre],
    ["ICMT", t.comment],
    ["ICOP", t.copyright],
  ];
}

export interface ExportSink {
  write(data: Uint8Array): Promise<void> | void;
  finish(mime: string, name: string): Promise<Blob>;
  /** Release resources after a failed/cancelled export. */
  abort?(): void;
}

const CHUNK = 1 << 16;

export async function exportMix(
  sources: SourceProvider,
  project: Project,
  opts: ExportOptions,
  sink: ExportSink,
  onProgress?: (f: number) => void,
  shouldCancel?: () => boolean,
): Promise<Blob> {
  const start = opts.range?.start ?? 0;
  const end = opts.range?.end ?? projectLength(project);
  const frames = Math.max(0, end - start);
  const sr = project.sampleRate;
  const channels = opts.mono ? 1 : 2;
  const r = new Renderer(sources, project);
  const markers = opts.includeMarkers
    ? project.markers.filter((m) => m.time >= start && m.time < end).map((m) => ({ ...m, time: m.time - start }))
    : [];

  const toOut = (L: Float32Array, R: Float32Array): Float32Array[] => {
    if (!opts.mono) return [L, R];
    const m = new Float32Array(L.length);
    for (let i = 0; i < L.length; i++) m[i] = (L[i] + R[i]) * 0.5;
    return [m];
  };

  if (opts.format === "wav") {
    const bits = opts.float ? 32 : opts.bitsPerSample;
    const markerChunks = new Uint8Array(buildMarkerChunks(markers.map((m) => ({ position: m.time, label: m.label }))));
    const tags = opts.tags ?? {};
    const tagChunks = Object.keys(tags).length ? buildTagChunks(wavInfo(tags), buildId3(tags)) : new Uint8Array(0);
    const header = buildWavHeader(
      { sampleRate: sr, channels, bitsPerSample: bits, format: opts.float ? "float" : "pcm", frames },
      markerChunks.length + tagChunks.length,
    );
    await sink.write(new Uint8Array(header));
    let written = 0;
    for (let t = start; t < end; t += CHUNK) {
      if (shouldCancel?.()) throw new Error("cancelled");
      const n = Math.min(CHUNK, end - t);
      const [L, R] = await r.render(t, n, { fx: true, master: true });
      const pcm = encodePcm(toOut(L, R), bits, opts.float ? "float" : "pcm");
      written += pcm.byteLength;
      await sink.write(new Uint8Array(pcm));
      onProgress?.((t + n - start) / Math.max(1, frames));
    }
    if (written & 1) await sink.write(new Uint8Array(1));
    if (markerChunks.length) await sink.write(markerChunks);
    if (tagChunks.length) await sink.write(tagChunks);
    return sink.finish("audio/wav", "export.wav");
  }

  // MP3
  const id3 = buildId3({
    ...opts.tags,
    chapters: markers.map((m, i) => ({
      startMs: (m.time / sr) * 1000,
      endMs: ((i + 1 < markers.length ? markers[i + 1].time : frames) / sr) * 1000,
      title: m.label,
    })),
  });
  await sink.write(id3);
  const enc = new Mp3Encoder(channels, sr, opts.mp3Kbps);
  const toI16 = (f: Float32Array) => {
    const out = new Int16Array(f.length);
    for (let i = 0; i < f.length; i++) {
      const s = Math.max(-1, Math.min(1, f[i]));
      out[i] = s < 0 ? s * 32768 : s * 32767;
    }
    return out;
  };
  for (let t = start; t < end; t += CHUNK) {
    if (shouldCancel?.()) throw new Error("cancelled");
    const n = Math.min(CHUNK, end - t);
    const [L, R] = await r.render(t, n, { fx: true, master: true });
    const out = toOut(L, R);
    // lamejs is happiest with blocks that are multiples of 1152 samples
    for (let o = 0; o < n; o += 1152 * 8) {
      const e = Math.min(n, o + 1152 * 8);
      const l = toI16(out[0].subarray(o, e));
      const bytes = channels === 2 ? enc.encodeBuffer(l, toI16(out[1].subarray(o, e))) : enc.encodeBuffer(l);
      if (bytes.length) await sink.write(new Uint8Array(bytes));
    }
    onProgress?.((t + n - start) / Math.max(1, frames));
  }
  const tail = enc.flush();
  if (tail.length) await sink.write(new Uint8Array(tail));
  return sink.finish("audio/mpeg", "export.mp3");
}

/** In-memory sink that periodically folds chunks into a Blob (browsers page large Blobs to disk). */
export class BlobSink implements ExportSink {
  private parts: BlobPart[] = [];
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  write(data: Uint8Array) {
    this.pending.push(data);
    this.pendingBytes += data.byteLength;
    if (this.pendingBytes > 32 * 1024 * 1024) this.flush();
  }
  private flush() {
    if (!this.pending.length) return;
    this.parts.push(new Blob(this.pending as BlobPart[]));
    this.pending = [];
    this.pendingBytes = 0;
  }
  async finish(mime: string) {
    this.flush();
    return new Blob(this.parts, { type: mime });
  }
}
