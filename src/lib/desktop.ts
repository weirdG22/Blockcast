/**
 * Bridge to the desktop (Electron) shell. `undefined` in the plain web app.
 * The preload script exposes exactly this API on `window.desktop`.
 */

export interface DesktopFileInfo {
  path: string;
  name: string;
  size: number;
  lastModified: number;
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
    /** Atomic: writes `<path>.tmp` then renames over the target. */
    writeText(path: string, text: string): Promise<void>;
    list(dir: string): Promise<string[]>;
    stat(path: string): Promise<{ size: number; lastModified: number; isDirectory: boolean } | undefined>;
    remove(path: string): Promise<void>;
    mkdir(path: string): Promise<void>;
    join(...parts: string[]): string;
    basename(path: string): string;
    dirname(path: string): string;
    watch(path: string, cb: () => void): () => void;
  };

  media: {
    /** Allow the renderer (and workers) to read this file through `media://`. Returns its URL and size. */
    register(path: string): Promise<{ url: string; size: number } | undefined>;
    /** Recursively find audio files in a folder (fast, done in the main process). */
    scan(dir: string, opts?: { maxDepth?: number }): Promise<DesktopFileInfo[]>;
  };

  /** Open a writable stream to a file chosen by the user; returns a port the jobs worker writes into. */
  exportSink(path: string): Promise<MessagePort>;

  /** Menu → renderer actions. */
  onMenu(cb: (action: string) => void): () => void;
  /** Project folder passed on launch / via "Open with" / double-click. */
  onOpenPath(cb: (path: string) => void): () => void;
  /** Ask before closing the window when there are unsaved changes. */
  setDirty(dirty: boolean): void;

  tools?: {
    ffmpeg?: { available(): Promise<boolean> };
    whisper?: { available(): Promise<boolean> };
  };
}

export const desktop: DesktopBridge | undefined =
  typeof window !== "undefined" ? (window as unknown as { desktop?: DesktopBridge }).desktop : undefined;

export const isDesktop = !!desktop;

/** Real folders are available in the desktop app and in Chromium browsers (File System Access API). */
export const canUseFolders = isDesktop || (typeof window !== "undefined" && "showDirectoryPicker" in window);
