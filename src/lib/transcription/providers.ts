"use client";
/**
 * Transcription providers. Only the free in-browser Whisper provider is implemented; a paid cloud
 * provider (Deepgram, AssemblyAI, OpenAI…) can be added by implementing `TranscriptionProvider`
 * — typically by POSTing audio to a Next.js API route that holds the API key.
 */
import type { MediaHandle } from "@/lib/media/reader";
import type { SourceMeta, TranscriptWord } from "@/lib/project/types";

export interface TranscribeInput {
  meta: SourceMeta;
  media: MediaHandle;
  channels: number[];
  language?: string;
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
    w.postMessage({ type: "transcribe", id, meta: input.meta, media: input.media, channels: input.channels, model, language: input.language });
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

export const PROVIDERS: TranscriptionProvider[] = [localWhisper, cloudPlaceholder];
