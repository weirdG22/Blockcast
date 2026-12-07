/// <reference lib="webworker" />
/**
 * Background worker for long passes: waveform peaks, analysis features, loudness/mastering and export.
 * It reads source audio straight from the File/Blob handles (OPFS-backed), so the UI thread stays smooth.
 */
import { extractFeatures } from "@/lib/analysis/features";
import { measureMix, podcastMaster, type MasterOptions } from "@/lib/analysis/loudness";
import { BlobSink, exportMix, type ExportOptions, type ExportSink } from "@/lib/audio/export";
import { computePeaks } from "@/lib/audio/peaks";
import { Renderer } from "@/lib/audio/render";
import { WavSource, type SourceProvider } from "@/lib/audio/source";
import type { MediaHandle } from "@/lib/media/reader";
import type { Project, SourceMeta } from "@/lib/project/types";

declare const self: DedicatedWorkerGlobalScope;

export type JobRequest =
  | { type: "peaks"; id: string; meta: SourceMeta; media: MediaHandle }
  | { type: "features"; id: string; project: Project; media: Record<string, MediaHandle> }
  | { type: "measure"; id: string; project: Project; media: Record<string, MediaHandle> }
  | { type: "master"; id: string; project: Project; media: Record<string, MediaHandle>; options: MasterOptions }
  | {
      type: "export";
      id: string;
      project: Project;
      media: Record<string, MediaHandle>;
      options: ExportOptions;
      /** Desktop: stream the file straight to disk through this port instead of building a Blob. */
      port?: MessagePort;
    }
  | { type: "cancel"; id: string };

const cancelled = new Set<string>();

function provider(project: Project, media: Record<string, MediaHandle>): SourceProvider {
  const map = new Map<string, WavSource>();
  for (const s of project.sources) if (media[s.id]) map.set(s.id, new WavSource(s, media[s.id], 64));
  return { get: (id) => map.get(id) };
}

/** Desktop: stream bytes to the main process, which writes the chosen file. */
function portSink(port: MessagePort): ExportSink {
  return {
    write(d) {
      // Copied, not transferred: Electron main-process ports stall on transferred ArrayBuffers.
      port.postMessage({ type: "data", data: d });
    },
    finish(mime) {
      return new Promise<Blob>((resolve, reject) => {
        port.onmessage = (e: MessageEvent<{ type: string; message?: string }>) => {
          if (e.data.type === "done") resolve(new Blob([], { type: mime }));
          else if (e.data.type === "error") reject(new Error(e.data.message));
        };
        port.postMessage({ type: "end" });
      });
    },
    abort() {
      port.postMessage({ type: "abort" });
    },
  };
}

/** Writes straight to an OPFS file when possible so huge exports never sit in RAM. */
async function makeSink(port?: MessagePort): Promise<ExportSink> {
  if (port) return portSink(port);
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("exports", { create: true });
    // Keep only the latest export around.
    for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) {
      try {
        await dir.removeEntry(name);
      } catch {
        /* in use */
      }
    }
    const name = `export-${Date.now()}`;
    const fh = await dir.getFileHandle(name, { create: true });
    const handle = await (fh as FileSystemFileHandle & {
      createSyncAccessHandle(): Promise<{ write(d: Uint8Array, o: { at: number }): number; flush(): void; close(): void }>;
    }).createSyncAccessHandle();
    let pos = 0;
    return {
      write(d) {
        pos += handle.write(d, { at: pos });
      },
      async finish(mime) {
        handle.flush();
        handle.close();
        const f = await fh.getFile();
        return new Blob([f], { type: mime });
      },
      abort() {
        try {
          handle.close();
        } catch {
          /* already closed */
        }
      },
    };
  } catch {
    return new BlobSink();
  }
}

self.onmessage = async (e: MessageEvent<JobRequest>) => {
  const req = e.data;
  if (req.type === "cancel") {
    cancelled.add(req.id);
    return;
  }
  const id = req.id;
  const isCancelled = () => cancelled.has(id);
  let lastPost = 0;
  const progress = (fraction: number, label?: string) => {
    const now = performance.now();
    if (now - lastPost < 100 && fraction < 1) return;
    lastPost = now;
    self.postMessage({ type: "progress", id, fraction, label });
  };
  try {
    switch (req.type) {
      case "peaks": {
        const src = new WavSource(req.meta, req.media, 16);
        const { peaks, channelPeak } = await computePeaks(src, (f) => progress(f, "Building waveform"));
        const base = peaks.levels[0];
        self.postMessage({ type: "done", id, result: { base, channelPeak } }, base.map((b) => b.buffer as ArrayBuffer));
        break;
      }
      case "features": {
        const r = new Renderer(provider(req.project, req.media), req.project);
        const f = await extractFeatures(r, req.project, (x) => progress(x, "Analyzing audio"), isCancelled);
        const transfer: ArrayBuffer[] = [f.mixRmsDb.buffer as ArrayBuffer];
        for (const t of f.tracks) {
          transfer.push(
            t.rmsDb.buffer as ArrayBuffer,
            t.peakDb.buffer as ArrayBuffer,
            t.zcr.buffer as ArrayBuffer,
            t.hfRatio.buffer as ArrayBuffer,
            t.lfRatio.buffer as ArrayBuffer,
            t.vhfRatio.buffer as ArrayBuffer,
            t.midRatio.buffer as ArrayBuffer,
          );
        }
        self.postMessage({ type: "done", id, result: f }, transfer);
        break;
      }
      case "measure": {
        const result = await measureMix(
          provider(req.project, req.media),
          req.project,
          { fx: true, master: true },
          (x) => progress(x, "Measuring loudness"),
          isCancelled,
        );
        self.postMessage({ type: "done", id, result });
        break;
      }
      case "master": {
        const result = await podcastMaster(provider(req.project, req.media), req.project, req.options, progress, isCancelled);
        self.postMessage({ type: "done", id, result });
        break;
      }
      case "export": {
        const sink = await makeSink(req.port);
        try {
          const blob = await exportMix(
            provider(req.project, req.media),
            req.project,
            req.options,
            sink,
            (x) => progress(x, "Exporting"),
            isCancelled,
          );
          self.postMessage({ type: "done", id, result: blob });
        } catch (err) {
          sink.abort?.();
          throw err;
        }
        break;
      }
    }
  } catch (err) {
    self.postMessage({
      type: "error",
      id,
      message: isCancelled() ? "cancelled" : err instanceof Error ? err.message : String(err),
    });
  } finally {
    cancelled.delete(id);
  }
};
