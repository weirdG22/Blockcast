/**
 * Local-first storage: audio files in the Origin Private File System (fast, large, private to this
 * site), project JSON / peaks / transcripts / settings in IndexedDB.
 */
import { openDB, type IDBPDatabase } from "idb";
import { projectLength } from "@/lib/project/ops";
import type { Project, Transcript } from "@/lib/project/types";
import type { ProjectSummary, StorageBackend } from "./types";

const DB_NAME = "podcast-editor";
const DB_VERSION = 1;

export class LocalStorageBackend implements StorageBackend {
  readonly kind = "local" as const;
  persistent = true;
  private db!: IDBPDatabase;
  private dir?: FileSystemDirectoryHandle;
  private memFiles = new Map<string, Blob>();

  async init() {
    this.db = await openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        db.createObjectStore("projects", { keyPath: "id" });
        db.createObjectStore("peaks");
        const t = db.createObjectStore("transcripts", { keyPath: ["projectId", "key"] });
        t.createIndex("byProject", "projectId");
        db.createObjectStore("settings");
      },
    });
    try {
      const root = await navigator.storage.getDirectory();
      this.dir = await root.getDirectoryHandle("sources", { create: true });
      // Probe createWritable support (missing in some Safari versions).
      const probe = await this.dir.getFileHandle(".probe", { create: true });
      if (typeof (probe as FileSystemFileHandle & { createWritable?: unknown }).createWritable !== "function") {
        this.dir = undefined;
      }
    } catch {
      this.dir = undefined;
    }
    if (!this.dir) this.persistent = false;
    try {
      await navigator.storage?.persist?.();
    } catch {
      /* ignore */
    }
  }

  async putSourceFile(id: string, data: Blob, onProgress?: (f: number) => void) {
    if (!this.dir) {
      this.memFiles.set(id, data);
      onProgress?.(1);
      return;
    }
    const fh = await this.dir.getFileHandle(`${id}.wav`, { create: true });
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

  async getSourceFile(id: string) {
    if (!this.dir) return this.memFiles.get(id);
    try {
      const fh = await this.dir.getFileHandle(`${id}.wav`);
      return await fh.getFile();
    } catch {
      return this.memFiles.get(id);
    }
  }

  async deleteSourceFile(id: string) {
    this.memFiles.delete(id);
    if (!this.dir) return;
    try {
      await this.dir.removeEntry(`${id}.wav`);
    } catch {
      /* already gone */
    }
  }

  async putPeaks(id: string, base: Int16Array[]) {
    await this.db.put("peaks", base.map((b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)), id);
  }

  async getPeaks(id: string) {
    const v = (await this.db.get("peaks", id)) as ArrayBuffer[] | undefined;
    return v?.map((b) => new Int16Array(b));
  }

  async saveProject(p: Project) {
    await this.db.put("projects", p);
  }

  async loadProject(id: string) {
    return (await this.db.get("projects", id)) as Project | undefined;
  }

  async listProjects(): Promise<ProjectSummary[]> {
    const all = (await this.db.getAll("projects")) as Project[];
    return all
      .map((p) => ({
        id: p.id,
        name: p.name,
        updatedAt: p.updatedAt,
        createdAt: p.createdAt,
        durationSeconds: projectLength(p) / p.sampleRate,
        trackCount: p.tracks.length,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async deleteProject(id: string) {
    const p = await this.loadProject(id);
    if (p) {
      for (const s of p.sources) {
        await this.deleteSourceFile(s.id);
        await this.db.delete("peaks", s.id);
      }
    }
    const ts = await this.getTranscripts(id);
    for (const t of ts) await this.deleteTranscript(id, t.key);
    await this.db.delete("projects", id);
  }

  async saveTranscript(t: Transcript) {
    await this.db.put("transcripts", t);
  }

  async getTranscripts(projectId: string) {
    return (await this.db.getAllFromIndex("transcripts", "byProject", projectId)) as Transcript[];
  }

  async deleteTranscript(projectId: string, key: string) {
    await this.db.delete("transcripts", [projectId, key]);
  }

  async getSetting<T>(key: string) {
    return (await this.db.get("settings", key)) as T | undefined;
  }

  async setSetting<T>(key: string, value: T) {
    await this.db.put("settings", value, key);
  }

  async estimate() {
    const e = await navigator.storage?.estimate?.();
    return e ? { usage: e.usage ?? 0, quota: e.quota ?? 0 } : undefined;
  }
}

let instance: Promise<StorageBackend> | undefined;
export function getStorage(): Promise<StorageBackend> {
  if (!instance) {
    instance = (async () => {
      const s = new LocalStorageBackend();
      await s.init();
      return s;
    })();
  }
  return instance;
}
