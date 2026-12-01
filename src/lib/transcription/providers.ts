"use client";
/**
 * Transcription providers. Only the free in-browser Whisper provider is implemented; a paid cloud
 * provider (Deepgram, AssemblyAI, OpenAI…) can be added by implementing `TranscriptionProvider`
 * — typically by POSTing audio to a Next.js API route that holds the API key.
 */
import { desktop } from "@/lib/desktop";
import type { QuietRange } from "@/lib/audio/quiet";
import type { MediaHandle } from "@/lib/media/reader";
import type { SourceMeta, TranscriptWord } from "@/lib/project/types";

export interface TranscribeInput {
  meta: SourceMeta;
  media: MediaHandle;
  channels: number[];
  language?: string;
  /** Source-frame ranges to silence first (sorted): other people's talk on this mic. */
  quiet?: QuietRange[];
}

export interface TranscriptionProvider {
  id: string;
  label: string;
  description: string;
  models: { id: string; label: string }[];
  available: boolean;
  transcribe(
    input: TranscribeInput,
    model: string,
    onProgress: (fraction: number, label?: string) => void,
  ): { promise: Promise<TranscriptWord[]>; cancel: () => void };
}

let worker: Worker | undefined;
let seq = 0;

const localWhisper: TranscriptionProvider = {
  id: "local-whisper",
  label: "Whisper (in your browser, free)",
  description:
    "Runs privately on this computer. First run downloads the model once. Uses WebGPU when available (Chrome/Edge); otherwise CPU, which is several times slower.",
  models: [
    { id: "onnx-community/whisper-base_timestamped", label: "Base (~80 MB, good balance)" },
    { id: "onnx-community/whisper-tiny_timestamped", label: "Tiny (~40 MB, fastest)" },
    { id: "onnx-community/whisper-small_timestamped", label: "Small (~250 MB, most accurate)" },
  ],
  available: true,
  transcribe(input, model, onProgress) {
    if (!worker) worker = new Worker(new URL("../../workers/transcribe.worker.ts", import.meta.url), { type: "module" });
    const w = worker;
    const id = `tr${++seq}`;
    const promise = new Promise<TranscriptWord[]>((resolve, reject) => {
      const onMsg = (e: MessageEvent) => {
        const m = e.data as { type: string; id: string; fraction?: number; label?: string; words?: TranscriptWord[]; message?: string; text?: string };
        if (m.id !== id) return;
        if (m.type === "progress") onProgress(m.fraction ?? 0, m.label);
        else if (m.type === "info") onProgress(-1, m.text);
        else if (m.type === "done") {
          w.removeEventListener("message", onMsg);
          resolve(m.words ?? []);
        } else if (m.type === "error") {
          w.removeEventListener("message", onMsg);
          reject(new Error(m.message));
        }
      };
      w.addEventListener("message", onMsg);
      w.addEventListener("error", (ev) => reject(new Error(ev.message || "Transcription worker crashed")), { once: true });
    });
    w.postMessage({ type: "transcribe", id, meta: input.meta, media: input.media, channels: input.channels, model, language: input.language, quiet: input.quiet });
    return { promise, cancel: () => w.postMessage({ type: "cancel", id }) };
  },
};

const cloudPlaceholder: TranscriptionProvider = {
  id: "cloud",
  label: "Cloud API (coming later)",
  description:
    "Placeholder for a paid provider such as Deepgram or AssemblyAI (faster, better at keeping filler words). Implement in src/lib/transcription/providers.ts.",
  models: [{ id: "default", label: "Default" }],
  available: false,
  transcribe() {
    return { promise: Promise.reject(new Error("Cloud transcription is not configured yet.")), cancel: () => {} };
  },
};

/** Desktop app: whisper.cpp (Metal on Apple Silicon, multi-threaded CPU on Windows). */
const nativeWhisper: TranscriptionProvider = {
  id: "native-whisper",
  label: "Whisper (native, free)",
  description:
    "Runs privately on this computer with whisper.cpp: GPU-accelerated on Apple Silicon, multi-threaded on Windows. The model downloads once and is shared by all projects.",
  models: [
    { id: "base.en", label: "Base, English (142 MB, good balance)" },
    { id: "small.en", label: "Small, English (466 MB, more accurate)" },
    { id: "tiny.en", label: "Tiny, English (75 MB, fastest)" },
    { id: "medium.en", label: "Medium, English (1.5 GB, best)" },
    { id: "large-v3-turbo", label: "Large v3 Turbo, multilingual (1.6 GB)" },
    { id: "base", label: "Base, multilingual (142 MB)" },
  ],
  available: !!desktop,
  transcribe(input, model, onProgress) {
    // Audio that only exists in memory or browser storage (older projects): hand it to the in-app model.
    if (input.media.kind !== "url") {
      onProgress(-1, "This audio isn't a file on disk; using the in-app Whisper model instead");
      return localWhisper.transcribe(input, "onnx-community/whisper-base_timestamped", onProgress);
    }
    const d = desktop!;
    const mediaUrl = input.media.url;
    const jobId = `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const off = d.tools.whisper.onProgress((p) => {
      if (p.jobId === jobId || p.jobId === `download:${model}`) onProgress(p.fraction, p.label);
    });
    const promise = (async () => {
      try {
        if (!(await d.tools.whisper.available())) throw new Error("whisper.cpp isn't bundled with this build. Use the in-app Whisper provider.");
        const models = await d.tools.whisper.models();
        if (!models.find((m) => m.id === model)?.downloaded) {
          onProgress(0, "Downloading speech model (once)");
          const dl = await d.tools.whisper.downloadModel(model);
          if (!dl.ok) throw new Error(`Model download failed: ${dl.error}`);
        }
        const res = await d.tools.whisper.transcribe({
          jobId, mediaUrl, channels: input.channels, model, language: input.language, sampleRate: input.meta.sampleRate,
          quiet: input.quiet?.map(([a, b]) => [a / input.meta.sampleRate, b / input.meta.sampleRate] as [number, number]),
        });
        if ("error" in res) throw new Error(res.error);
        return res.words;
      } finally {
        off();
      }
    })();
    return { promise, cancel: () => d.tools.whisper.cancel(jobId) };
  },
};

export const PROVIDERS: TranscriptionProvider[] = desktop ? [nativeWhisper, localWhisper, cloudPlaceholder] : [localWhisper, cloudPlaceholder];
