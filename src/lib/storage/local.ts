/**
 * Per-machine local cache. Nothing here is synced between machines:
 *  - settings, machine identity, recent projects
 *  - the *media map*: where each project's audio lives on this machine (file handle, path, or a
 *    browser-local copy)
 *  - remembered search folders used to auto-locate audio
 *  - waveform peaks (keyed by content fingerprint, shared between projects)
 *  - the autosave journal (crash recovery between folder saves)
 *  - browser-stored projects (used where real folders aren't available, and for older projects)
 *
 * Files (browser-local audio copies, decoded MP3/M4A caches) live in the Origin Private File System.
 */
import { openDB, type IDBPDatabase } from "idb";
import { projectLength } from "@/lib/project/ops";
import type { Project, Transcript } from "@/lib/project/types";

const DB_NAME = "podcast-editor";
const DB_VERSION = 2;

/** Where one source's audio lives on this machine. */
export type MediaLocation =
  /** A copy inside this browser's private storage (fallback where files can't be referenced). */
  | { kind: "opfs"; dir: "sources" | "converted"; name: string }
  /** A reference to a file on disk (Chrome/Edge File System Access API). */
  | { kind: "handle"; handle: FileSystemFileHandle }
  /** A file path (desktop app). */
  | { kind: "path"; path: string };

export interface MediaMapEntry {
  /** `${projectId}:${sourceId}` */
  key: string;
  projectId: string;
  sourceId: string;
  location: MediaLocation;
  /** For non-WAV originals: the decoded WAV cache in OPFS ("converted/<name>"). */
  convertedName?: string;
  updatedAt: number;
}

export interface SearchFolder {
  id: string;
  label: string;
  handle?: FileSystemDirectoryHandle;
  path?: string;
  addedAt: number;
}

export type StoredLocation =
  | { kind: "browser" }
  | { kind: "folder"; handle: FileSystemDirectoryHandle; label: string }
  | { kind: "desktop"; path: string };

export interface RecentProject {
  id: string;
  name: string;
  location: StoredLocation;
  openedAt: number;
  updatedAt: number;
  durationSeconds: number;
  trackCount: number;
}

export interface JournalEntry {
  projectId: string;
  project: Project;
  /** Revision of the folder copy this journal is based on. */
  baseRevision: number;
  /** True when it holds edits not yet written to the project folder. */
  dirty: boolean;
  at: number;
}

export interface Machine {
  id: string;
  name: string;
}

function defaultMachineName(): string {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || (/Mac/i.test(navigator.userAgent) ? "Mac" : /Win/i.test(navigator.userAgent) ? "Windows" : "Computer");
  const desktop = (globalThis as { desktop?: { hostname?: string } }).desktop;
  return desktop?.hostname || `${platform} browser`;
}

export class LocalCache {
  private db!: IDBPDatabase;
  private root?: FileSystemDirectoryHandle;
  private memFiles = new Map<string, Blob>();
  /** False when OPFS isn't usable (browser-local copies then only last until reload). */
  filesPersistent = true;

  async init() {
    this.db = await openDB(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          db.createObjectStore("projects", { keyPath: "id" });
          db.createObjectStore("peaks");
          const t = db.createObjectStore("transcripts", { keyPath: ["projectId", "key"] });
          t.createIndex("byProject", "projectId");
          db.createObjectStore("settings");
        }
        if (oldVersion < 2) {
          const m = db.createObjectStore("mediaMap", { keyPath: "key" });
          m.createIndex("byProject", "projectId");
          db.createObjectStore("searchFolders", { keyPath: "id" });
          db.createObjectStore("recents", { keyPath: "id" });
          db.createObjectStore("journal", { keyPath: "projectId" });
        }
      },
    });
    try {
      this.root = await navigator.storage.getDirectory();
      const probeDir = await this.root.getDirectoryHandle("sources", { create: true });
      const probe = await probeDir.getFileHandle(".probe", { create: true });
      if (typeof (probe as FileSystemFileHandle & { createWritable?: unknown }).createWritable !== "function") this.root = undefined;
    } catch {
      this.root = undefined;
    }
    if (!this.root) this.filesPersistent = false;
    try {
      await navigator.storage?.persist?.();
    } catch {
      /* ignore */
    }
  }

  /* ------------------------------- settings / machine ------------------------------- */

  async getSetting<T>(key: string) {
    return (await this.db.get("settings", key)) as T | undefined;
  }

  async setSetting<T>(key: string, value: T) {
    await this.db.put("settings", value, key);
  }

  async machine(): Promise<Machine> {
    let m = await this.getSetting<Machine>("machine");
    if (!m) {
      m = { id: crypto.randomUUID(), name: defaultMachineName() };
      await this.setSetting("machine", m);
    }
    return m;
  }

  /* ------------------------------- OPFS files ------------------------------- */

  private async dir(name: "sources" | "converted") {
    if (!this.root) return undefined;
    return this.root.getDirectoryHandle(name, { create: true });
  }

  async putFile(dirName: "sources" | "converted", name: string, data: Blob, onProgress?: (f: number) => void) {
    const dir = await this.dir(dirName);
    if (!dir) {
      this.memFiles.set(`${dirName}/${name}`, data);
      onProgress?.(1);
      return;
    }
    const fh = await dir.getFileHandle(name, { create: true });
    const writable = await fh.createWritable();
    const total = data.size || 1;
    let done = 0;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctrl) {
        done += chunk.byteLength;
        onProgress?.(done / total);
        ctrl.enqueue(chunk);
      },
    });
    await data.stream().pipeThrough(counter).pipeTo(writable);
  }

  async getFile(dirName: "sources" | "converted", name: string): Promise<File | Blob | undefined> {
    const mem = this.memFiles.get(`${dirName}/${name}`);
    if (mem) return mem;
    const dir = await this.dir(dirName);
    if (!dir) return undefined;
    try {
      return await (await dir.getFileHandle(name)).getFile();
    } catch {
      return undefined;
    }
  }

  async deleteFile(dirName: "sources" | "converted", name: string) {
    this.memFiles.delete(`${dirName}/${name}`);
    const dir = await this.dir(dirName);
    try {
      await dir?.removeEntry(name);
    } catch {
      /* already gone */
    }
  }

  /* ------------------------------- peaks ------------------------------- */

  async putPeaks(key: string, base: Int16Array[]) {
    await this.db.put("peaks", base.map((b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)), key);
  }

  async getPeaks(key: string) {
    const v = (await this.db.get("peaks", key)) as ArrayBuffer[] | undefined;
    return v?.map((b) => new Int16Array(b));
  }

  /* ------------------------------- media map ------------------------------- */

  async getMedia(projectId: string, sourceId: string) {
    return (await this.db.get("mediaMap", `${projectId}:${sourceId}`)) as MediaMapEntry | undefined;
  }

  async setMedia(projectId: string, sourceId: string, location: MediaLocation, convertedName?: string) {
    const entry: MediaMapEntry = { key: `${projectId}:${sourceId}`, projectId, sourceId, location, convertedName, updatedAt: Date.now() };
    await this.db.put("mediaMap", entry);
  }

  async mediaForProject(projectId: string) {
    return (await this.db.getAllFromIndex("mediaMap", "byProject", projectId)) as MediaMapEntry[];
  }

  async deleteMediaForProject(projectId: string) {
    for (const e of await this.mediaForProject(projectId)) await this.db.delete("mediaMap", e.key);
  }

  /** Copy the media map of one project id to another (e.g. "Save a copy"). */
  async copyMedia(fromProjectId: string, toProjectId: string) {
    for (const e of await this.mediaForProject(fromProjectId)) await this.setMedia(toProjectId, e.sourceId, e.location, e.convertedName);
  }

  /* ------------------------------- search folders ------------------------------- */

  async listSearchFolders() {
    return ((await this.db.getAll("searchFolders")) as SearchFolder[]).sort((a, b) => b.addedAt - a.addedAt);
  }

  async addSearchFolder(f: Omit<SearchFolder, "id" | "addedAt">) {
    const existing = await this.listSearchFolders();
    for (const e of existing) {
      if (f.path && e.path === f.path) return;
      if (f.handle && e.handle && (await e.handle.isSameEntry(f.handle))) return;
    }
    await this.db.put("searchFolders", { ...f, id: crypto.randomUUID(), addedAt: Date.now() });
  }

  async removeSearchFolder(id: string) {
    await this.db.delete("searchFolders", id);
  }

  /* ------------------------------- recents ------------------------------- */

  async listRecents() {
    return ((await this.db.getAll("recents")) as RecentProject[]).sort((a, b) => b.openedAt - a.openedAt);
  }

  async putRecent(p: Project, location: StoredLocation) {
    const prev = (await this.db.get("recents", p.id)) as RecentProject | undefined;
    const r: RecentProject = {
      id: p.id,
      name: p.name,
      location,
      openedAt: prev?.openedAt ?? Date.now(),
      updatedAt: p.updatedAt,
      durationSeconds: projectLength(p) / p.sampleRate,
      trackCount: p.tracks.length,
    };
    await this.db.put("recents", r);
  }

  async touchRecent(id: string) {
    const r = (await this.db.get("recents", id)) as RecentProject | undefined;
    if (r) await this.db.put("recents", { ...r, openedAt: Date.now() });
  }

  async removeRecent(id: string) {
    await this.db.delete("recents", id);
  }

  /* ------------------------------- journal ------------------------------- */

  async getJournal(projectId: string) {
    return (await this.db.get("journal", projectId)) as JournalEntry | undefined;
  }

  async putJournal(e: JournalEntry) {
    await this.db.put("journal", e);
  }

  async deleteJournal(projectId: string) {
    await this.db.delete("journal", projectId);
  }

  /* ------------------------------- browser-stored projects ------------------------------- */

  async saveBrowserProject(p: Project) {
    await this.db.put("projects", p);
  }

  async loadBrowserProject(id: string) {
    return (await this.db.get("projects", id)) as Project | undefined;
  }

  async listBrowserProjects() {
    return (await this.db.getAll("projects")) as Project[];
  }

  async deleteBrowserProject(id: string) {
    const p = await this.loadBrowserProject(id);
    if (p) {
      for (const s of p.sources) await this.deleteFile("sources", `${s.id}.wav`);
    }
    for (const t of await this.getBrowserTranscripts(id)) await this.db.delete("transcripts", [id, t.key]);
    await this.deleteMediaForProject(id);
    await this.deleteJournal(id);
    await this.removeRecent(id);
    await this.db.delete("projects", id);
  }

  /** Remove only the project record and its transcripts (the media map and audio copies stay for this machine). */
  async deleteBrowserProjectRecord(id: string) {
    for (const t of await this.getBrowserTranscripts(id)) await this.db.delete("transcripts", [id, t.key]);
    await this.db.delete("projects", id);
  }

  async saveBrowserTranscript(t: Transcript) {
    await this.db.put("transcripts", t);
  }

  async getBrowserTranscripts(projectId: string) {
    return (await this.db.getAllFromIndex("transcripts", "byProject", projectId)) as Transcript[];
  }

  async estimate() {
    const e = await navigator.storage?.estimate?.();
    return e ? { usage: e.usage ?? 0, quota: e.quota ?? 0 } : undefined;
  }
}

let instance: Promise<LocalCache> | undefined;
export function getCache(): Promise<LocalCache> {
  if (!instance) {
    instance = (async () => {
      const c = new LocalCache();
      await c.init();
      return c;
    })();
  }
  return instance;
}
