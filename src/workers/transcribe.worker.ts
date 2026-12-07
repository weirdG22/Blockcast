/// <reference lib="webworker" />
/**
 * In-browser speech-to-text with Whisper (transformers.js, WebGPU when available, else WASM).
 * Audio is read straight from the source file, downmixed, resampled to 16 kHz and transcribed in
 * ≤30 s windows that are split at the quietest moment, so long files never need to fit in memory.
 */
import { Biquad, biquadCoefs } from "@/lib/audio/dsp";
import { applyQuiet, type QuietRange } from "@/lib/audio/quiet";
import { WavSource } from "@/lib/audio/source";
import type { MediaHandle } from "@/lib/media/reader";
import type { SourceMeta, TranscriptWord } from "@/lib/project/types";
import { cleanWords } from "@/lib/transcription/clean";

declare const self: DedicatedWorkerGlobalScope;

export interface TranscribeRequest {
  type: "transcribe";
  id: string;
  meta: SourceMeta;
  media: MediaHandle;
  channels: number[];
  model: string;
  language?: string;
  quiet?: QuietRange[];
}

const TARGET_SR = 16000;
const MAX_WINDOW_S = 29;
const MIN_WINDOW_S = 18;

type Asr = (
  audio: Float32Array,
  opts: Record<string, unknown>,
) => Promise<{ text: string; chunks?: { text: string; timestamp: [number, number | null] }[] }>;

let loaded: { model: string; asr: Asr } | undefined;
const cancelled = new Set<string>();

async function loadModel(model: string, id: string): Promise<Asr> {
  if (loaded?.model === model) return loaded.asr;
  const { pipeline, env } = await import("@huggingface/transformers");
  env.allowLocalModels = false;
  const hasGpu = typeof navigator !== "undefined" && "gpu" in navigator && !!(await (navigator as Navigator & { gpu: { requestAdapter(): Promise<unknown> } }).gpu.requestAdapter().catch(() => null));
  const files = new Map<string, { loaded: number; total: number }>();
  const progress_callback = (p: { status: string; file?: string; loaded?: number; total?: number }) => {
    if (p.status === "progress" && p.file) {
      files.set(p.file, { loaded: p.loaded ?? 0, total: p.total ?? 0 });
      let l = 0, t = 0;
      for (const f of files.values()) { l += f.loaded; t += f.total; }
      self.postMessage({ type: "progress", id, fraction: t ? l / t : 0, label: `Downloading model (${(t / 1e6).toFixed(0)} MB, cached after first use)` });
    }
  };
  const asr = (await pipeline("automatic-speech-recognition", model, {
    device: hasGpu ? "webgpu" : "wasm",
    dtype: hasGpu ? { encoder_model: "fp32", decoder_model_merged: "q4" } : "q8",
    progress_callback,
  } as Record<string, unknown>)) as unknown as Asr;
  loaded = { model, asr };
  self.postMessage({ type: "info", id, text: hasGpu ? "Using WebGPU" : "Using WASM (CPU) — slower; Chrome/Edge with WebGPU is much faster" });
  return asr;
}

/** Read [start, start+frames) as mono 16 kHz. Lowpass first to avoid aliasing. */
async function readMono16k(src: WavSource, channels: number[], start: number, frames: number, lp: Biquad[], quiet?: QuietRange[]): Promise<Float32Array> {
  const data = await src.readUncached(start, frames, channels);
  const mono = new Float32Array(frames);
  for (const d of data) for (let i = 0; i < frames; i++) mono[i] += d[i] / data.length;
  if (quiet?.length) applyQuiet(mono, start, quiet, Math.round(src.meta.sampleRate * 0.03));
  for (const f of lp) f.process([mono]);
  const ratio = src.meta.sampleRate / TARGET_SR;
  const outLen = Math.floor(frames / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const x = i * ratio;
    const i0 = Math.floor(x);
    const f = x - i0;
    out[i] = mono[i0] * (1 - f) + (mono[Math.min(frames - 1, i0 + 1)] ?? 0) * f;
  }
  return out;
}

/** Index (in 16 kHz samples) of the quietest 50 ms frame between min and max. */
function quietestCut(audio: Float32Array, min: number, max: number): number {
  const win = 800;
  let best = max;
  let bestE = Infinity;
  for (let s = min; s + win <= Math.min(max, audio.length); s += win / 2) {
    let e = 0;
    for (let i = s; i < s + win; i++) e += audio[i] * audio[i];
    if (e < bestE) {
      bestE = e;
      best = s + win / 2;
    }
  }
  return best;
}

self.onmessage = async (e: MessageEvent<TranscribeRequest | { type: "cancel"; id: string }>) => {
  const req = e.data;
  if (req.type === "cancel") {
    cancelled.add(req.id);
    return;
  }
  const { id, meta, media, channels } = req;
  try {
    const asr = await loadModel(req.model, id);
    const src = new WavSource(meta, media, 8);
    const sr = meta.sampleRate;
    const lp = [new Biquad(biquadCoefs("lowpass", sr, 7200, 0.54), 1), new Biquad(biquadCoefs("lowpass", sr, 7200, 1.31), 1)];
    const words: TranscriptWord[] = [];
    let pos = 0; // source frames
    const total = meta.frames;
    // Buffer of already-resampled audio that starts at `pos`.
    let buf = new Float32Array(0);
    let bufFramesRead = 0;
    while (pos < total) {
      if (cancelled.has(id)) throw new Error("cancelled");
      // Ensure we have MAX_WINDOW_S of 16 kHz audio buffered.
      const need = MAX_WINDOW_S * TARGET_SR;
      while (buf.length < need && bufFramesRead < total) {
        const n = Math.min(sr * 10, total - bufFramesRead);
        const chunk = await readMono16k(src, channels, bufFramesRead, n, lp, req.quiet);
        const merged = new Float32Array(buf.length + chunk.length);
        merged.set(buf);
        merged.set(chunk, buf.length);
        buf = merged;
        bufFramesRead += n;
      }
      const atEnd = bufFramesRead >= total;
      const cut = atEnd && buf.length <= need ? buf.length : quietestCut(buf, MIN_WINDOW_S * TARGET_SR, need);
      const window = buf.subarray(0, cut);
      // Skip near-silent windows (Whisper hallucinates on silence).
      let energy = 0;
      for (let i = 0; i < window.length; i++) energy += window[i] * window[i];
      const rmsDb = 10 * Math.log10(energy / Math.max(1, window.length) + 1e-12);
      if (rmsDb > -55 && window.length > TARGET_SR * 0.3) {
        const out = await asr(window, {
          return_timestamps: "word",
          ...(req.language ? { language: req.language, task: "transcribe" } : {}),
        });
        for (const c of out.chunks ?? []) {
          const [a, b] = c.timestamp;
          const text = c.text;
          if (!text.trim()) continue;
          const s = pos + Math.round(a * sr);
          const en = pos + Math.round((b ?? a + 0.3) * sr);
          words.push({ text, start: s, end: Math.max(s + 1, en) });
        }
      }
      // Done once the whole file has been read and consumed. Resampling can drop a source frame or two at
      // the end (lengths that aren't a multiple of the rate ratio), so `pos` may never reach `total`
      // exactly: without this check the loop spins on empty windows forever.
      if (cut <= 0 || (atEnd && cut >= buf.length)) break;
      pos += Math.round((cut / TARGET_SR) * sr);
      buf = buf.slice(cut);
      self.postMessage({ type: "progress", id, fraction: Math.min(1, pos / total), label: "Transcribing" });
      self.postMessage({ type: "partial", id, words: cleanWords(words.slice(-200), sr) });
    }
    self.postMessage({ type: "done", id, words: cleanWords(words, sr) });
  } catch (err) {
    self.postMessage({ type: "error", id, message: cancelled.has(id) ? "cancelled" : err instanceof Error ? err.message : String(err) });
  } finally {
    cancelled.delete(id);
  }
};
