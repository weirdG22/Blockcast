/**
 * Preload: exposes a small, typed `window.desktop` API (see src/lib/desktop.ts) to the sandboxed renderer.
 * No Node APIs leak into the page; everything goes through explicit IPC calls.
 */
import { contextBridge, ipcRenderer, webUtils } from "electron";

const info = ipcRenderer.sendSync("app:info") as { platform: "win32" | "darwin" | "linux"; hostname: string; version: string; dev: boolean };
const SEP = info.platform === "win32" ? "\\" : "/";

// Sandboxed preloads can't require "path", so these mirror path.join/basename/dirname for absolute paths.
function join(...parts: string[]) {
  return parts
    .filter(Boolean)
    .map((p, i) => (i === 0 ? p.replace(/[\\/]+$/, "") : p.replace(/^[\\/]+|[\\/]+$/g, "")))
    .join(SEP);
}
function basename(p: string) {
  const t = p.replace(/[\\/]+$/, "");
  return t.slice(Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\")) + 1);
}
function dirname(p: string) {
  const t = p.replace(/[\\/]+$/, "");
  const i = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\"));
  return i <= 0 ? t : t.slice(0, i);
}

const watchCallbacks = new Map<number, () => void>();
ipcRenderer.on("fs:changed", (_e, id: number) => watchCallbacks.get(id)?.());

// MessagePorts can't cross the context bridge, so the page hands them over with window.postMessage.
window.addEventListener("message", (e) => {
  const d = e.data as { type?: string; path?: string } | undefined;
  if (e.source === window && d?.type === "desktop:export-sink" && d.path && e.ports[0]) {
    ipcRenderer.postMessage("export:open", d.path, [e.ports[0]]);
  }
});

contextBridge.exposeInMainWorld("desktop", {
  platform: info.platform,
  hostname: info.hostname,
  version: info.version,
  pathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file) || undefined;
    } catch {
      return undefined;
    }
  },
  dialogs: {
    openProjectFolder: () => ipcRenderer.invoke("dialog:openProjectFolder"),
    chooseParentFolder: (title: string) => ipcRenderer.invoke("dialog:chooseFolder", title),
    chooseFolder: (title: string) => ipcRenderer.invoke("dialog:chooseFolder", title),
    openAudioFiles: (opts?: { title?: string; multi?: boolean }) => ipcRenderer.invoke("dialog:openAudioFiles", opts ?? {}),
    saveFile: (opts: unknown) => ipcRenderer.invoke("dialog:saveFile", opts),
  },
  fs: {
    readText: (p: string) => ipcRenderer.invoke("fs:readText", p),
    writeText: (p: string, text: string) => ipcRenderer.invoke("fs:writeText", p, text),
    list: (dir: string) => ipcRenderer.invoke("fs:list", dir),
    stat: (p: string) => ipcRenderer.invoke("fs:stat", p),
    remove: (p: string) => ipcRenderer.invoke("fs:remove", p),
    mkdir: (p: string) => ipcRenderer.invoke("fs:mkdir", p),
    reveal: (p: string) => ipcRenderer.invoke("fs:reveal", p),
    join,
    basename,
    dirname,
    watch: (p: string, cb: () => void) => {
      let id: number | undefined;
      let closed = false;
      void ipcRenderer.invoke("fs:watch", p).then((i: number) => {
        id = i;
        if (closed) ipcRenderer.send("fs:unwatch", i);
        else watchCallbacks.set(i, cb);
      });
      return () => {
        closed = true;
        if (id !== undefined) {
          watchCallbacks.delete(id);
          ipcRenderer.send("fs:unwatch", id);
        }
      };
    },
  },
  media: {
    register: (p: string) => ipcRenderer.invoke("media:register", p),
    scan: (dir: string, opts?: { maxDepth?: number }) => ipcRenderer.invoke("media:scan", dir, opts),
  },
  tools: {
    ffmpeg: {
      available: () => ipcRenderer.invoke("ffmpeg:available"),
      cached: (cacheName: string) => ipcRenderer.invoke("ffmpeg:cached", cacheName),
      decodeToWav: (input: string, sampleRate: number, cacheName: string) => ipcRenderer.invoke("ffmpeg:decode", input, sampleRate, cacheName),
      encodeMp3: (req: unknown) => ipcRenderer.invoke("ffmpeg:encodeMp3", req),
      onProgress: (cb: (f: number) => void) => {
        const h = (_e: unknown, f: number) => cb(f);
        ipcRenderer.on("ffmpeg:progress", h);
        return () => ipcRenderer.removeListener("ffmpeg:progress", h);
      },
    },
    whisper: {
      available: () => ipcRenderer.invoke("whisper:available"),
      models: () => ipcRenderer.invoke("whisper:models"),
      downloadModel: (id: string) => ipcRenderer.invoke("whisper:download", id),
      transcribe: (req: unknown) => ipcRenderer.invoke("whisper:transcribe", req),
      cancel: (jobId: string) => ipcRenderer.send("whisper:cancel", jobId),
      onProgress: (cb: (p: { jobId: string; fraction: number; label?: string }) => void) => {
        const h = (_e: unknown, p: { jobId: string; fraction: number; label?: string }) => cb(p);
        ipcRenderer.on("whisper:progress", h);
        return () => ipcRenderer.removeListener("whisper:progress", h);
      },
    },
  },
  onMenu: (cb: (action: string, byShortcut: boolean) => void) => {
    const h = (_e: unknown, a: string, byShortcut: boolean) => cb(a, byShortcut);
    ipcRenderer.on("menu", h);
    return () => ipcRenderer.removeListener("menu", h);
  },
  editText: (cmd: "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll") => ipcRenderer.send("menu:edit-text", cmd),
  onOpenPath: (cb: (p: string) => void) => {
    const h = (_e: unknown, p: string) => cb(p);
    ipcRenderer.on("app:open-path", h);
    return () => ipcRenderer.removeListener("app:open-path", h);
  },
  onRequestClose: (cb: () => void) => {
    const h = () => cb();
    ipcRenderer.on("app:request-close", h);
    return () => ipcRenderer.removeListener("app:request-close", h);
  },
  closeReady: () => ipcRenderer.send("app:close-ready"),
  setDirty: (dirty: boolean) => ipcRenderer.send("app:dirty", dirty),
  updates: {
    onStatus: (cb: (s: { state: string; version?: string; percent?: number }) => void) => {
      const h = (_e: unknown, s: { state: string; version?: string; percent?: number }) => cb(s);
      ipcRenderer.on("update:status", h);
      return () => ipcRenderer.removeListener("update:status", h);
    },
    install: () => ipcRenderer.send("update:install"),
    check: () => ipcRenderer.send("update:check"),
  },
});
