import type { AudioTags } from "./audio/tags";
/**
 * Bridge to the desktop (Electron) shell. `undefined` in the plain web app.
 * The preload script (electron/preload.ts) exposes exactly this API on `window.desktop`.
 */

export interface DesktopFileInfo {
  path: string;
  name: string;
  size: number;
  lastModified: number;
}

export interface WhisperModelInfo {
  id: string;
  label: string;
  sizeMB: number;
  downloaded: boolean;
}

export interface DesktopBridge {
  platform: "win32" | "darwin" | "linux";
  hostname: string;
  version: string;

  /** Absolute path of a File from a drop or file input (Electron webUtils). */
  pathForFile(file: File): string | undefined;

  dialogs: {
    openProjectFolder(): Promise<string | undefined>;
    chooseParentFolder(title: string): Promise<string | undefined>;
    openAudioFiles(opts?: { title?: string; multi?: boolean }): Promise<string[]>;
    chooseFolder(title: string): Promise<string | undefined>;
    saveFile(opts: { title?: string; defaultName: string; filters?: { name: string; extensions: string[] }[] }): Promise<string | undefined>;
  };

  fs: {
    readText(path: string): Promise<{ text: string; lastModified: number } | undefined>;
    /** Atomic: writes a temp file then renames over the target. */
    writeText(path: string, text: string): Promise<void>;
    list(dir: string): Promise<string[]>;
    stat(path: string): Promise<{ size: number; lastModified: number; isDirectory: boolean } | undefined>;
    remove(path: string): Promise<void>;
    mkdir(path: string): Promise<void>;
    reveal(path: string): Promise<void>;
    join(...parts: string[]): string;
    basename(path: string): string;
    dirname(path: string): string;
    watch(path: string, cb: () => void): () => void;
  };

  media: {
    /** Allow the renderer (and workers) to read this file through `media://`. Returns its URL and size. */
    register(path: string): Promise<{ url: string; size: number } | undefined>;
    /** Recursively find audio files in a folder (done in the main process). */
    scan(dir: string, opts?: { maxDepth?: number }): Promise<DesktopFileInfo[]>;
  };

  tools: {
    ffmpeg: {
      available(): Promise<boolean>;
      /** Path of an already-decoded cache file, if present on this machine. */
      cached(cacheName: string): Promise<string | undefined>;
      /** Decode any audio file to a float WAV in the app's cache (named cacheName); returns its path. */
      decodeToWav(inputPath: string, sampleRate: number, cacheName: string): Promise<{ path: string } | { error: string }>;
      /** Encode a rendered WAV to MP3 with ID3 tags and chapters; deletes the WAV afterwards. */
      encodeMp3(req: {
        wavPath: string;
        outPath: string;
        kbps: number;
        tags: AudioTags;
        chapters: { startMs: number; endMs: number; title: string }[];
        durationSec: number;
      }): Promise<{ ok: true } | { error: string }>;
      onProgress(cb: (fraction: number) => void): () => void;
    };
    whisper: {
      available(): Promise<boolean>;
      models(): Promise<WhisperModelInfo[]>;
      downloadModel(id: string): Promise<{ ok: boolean; error?: string }>;
      /** `quiet`: [start, end] seconds to silence before transcribing (other people's mic bleed). */
      transcribe(req: { jobId: string; mediaUrl: string; channels: number[]; model: string; language?: string; sampleRate: number; quiet?: [number, number][] }): Promise<
        { words: { text: string; start: number; end: number; confidence?: number }[] } | { error: string }
      >;
      cancel(jobId: string): void;
      onProgress(cb: (p: { jobId: string; fraction: number; label?: string }) => void): () => void;
    };
  };

  /** Menu → renderer actions. */
  /** Native menu items. `byShortcut` is true when a key, not a click, chose the item. */
  onMenu(cb: (action: string, byShortcut: boolean) => void): () => void;
  /** Runs a text-editing command in the focused field (the macOS menu owns these keys). */
  editText(cmd: "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll"): void;
  /** Project folder passed on launch / second instance / macOS open-file. */
  onOpenPath(cb: (path: string) => void): () => void;
  /** The window is closing: flush work, then call closeReady(). */
  onRequestClose(cb: () => void): () => void;
  closeReady(): void;
  /** Marks the window as having unsaved changes (macOS close-button dot). */
  setDirty(dirty: boolean): void;

  updates: {
    onStatus(cb: (s: UpdateStatus) => void): () => void;
    install(): void;
    /** Checks GitHub now; the answer arrives through onStatus ("checking", then "none", "available"/"downloading", or "error"). */
    check(): void;
  };
}

export type UpdateStatus = {
  state: "checking" | "none" | "available" | "downloading" | "ready" | "error" | "unavailable";
  version?: string;
  percent?: number;
};

export const desktop: DesktopBridge | undefined =
  typeof window !== "undefined" ? (window as unknown as { desktop?: DesktopBridge }).desktop : undefined;

export const isDesktop = !!desktop;

/** Real folders are available in the desktop app and in Chromium browsers (File System Access API). */
export const canUseFolders = isDesktop || (typeof window !== "undefined" && "showDirectoryPicker" in window);

/**
 * Open a write stream to `path` in the main process. Returns a MessagePort to transfer to the jobs worker,
 * which posts encoded bytes straight to disk. (Ports can't cross the context bridge, so this uses postMessage.)
 */
export function openDesktopExportSink(path: string): MessagePort {
  const ch = new MessageChannel();
  window.postMessage({ type: "desktop:export-sink", path }, "*", [ch.port2]);
  return ch.port1;
}
