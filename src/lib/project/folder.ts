/**
 * `.podproj` project folders: the portable, cloud-sync-friendly project format.
 *
 *   Episode 12.podproj/
 *     project.json       edits, tracks, markers, fx, master, source identities (+ revision, savedBy)
 *     transcripts.json   word timings
 *     .lock              advisory "open on <machine>" marker with a heartbeat
 *
 * Audio is *referenced*, never stored here, so the folder stays a few hundred KB.
 * All logic is written against `FolderFs`, implemented for the browser (File System Access API)
 * and the desktop app (Node fs over IPC), so both behave identically.
 */
import type { Project, Transcript } from "./types";

export const PROJECT_FILE = "project.json";
export const TRANSCRIPTS_FILE = "transcripts.json";
export const LOCK_FILE = ".lock";
export const FOLDER_EXT = ".podproj";
const FORMAT = "podcast-editor-project";

/** Minimal file access needed for a project folder. `writeText` must be atomic (temp file + replace). */
export interface FolderFs {
  readonly label: string;
  readText(name: string): Promise<{ text: string; lastModified: number } | undefined>;
  writeText(name: string, text: string): Promise<void>;
  list(): Promise<string[]>;
  lastModified(name: string): Promise<number | undefined>;
  remove(name: string): Promise<void>;
}

export interface Machine {
  id: string;
  name: string;
}

export interface LockInfo {
  machineId: string;
  machineName: string;
  openedAt: number;
  heartbeat: number;
}

/** A lock is "held" by another machine if its heartbeat is recent. Sync delay makes this advisory only. */
export const LOCK_STALE_MS = 5 * 60_000;

export class NotAProjectFolderError extends Error {
  constructor(label: string) {
    super(`"${label}" doesn't contain a project (no ${PROJECT_FILE}).`);
    this.name = "NotAProjectFolderError";
  }
}

/** Bring older project JSON up to the current schema. */
export function migrateProject(p: Project): Project {
  let out = p;
  if (!out.version || out.version < 2) out = { ...out, version: 2 };
  if (out.revision === undefined) out = { ...out, revision: 0 };
  return out;
}

/**
 * Sync clients write conflict copies next to the original:
 *   OneDrive  "project-DESKTOP-AB12.json"
 *   Dropbox   "project (Walter's conflicted copy 2026-11-30).json"
 *   iCloud    "project 2.json"
 */
export function isConflictCopy(name: string): boolean {
  if (name === PROJECT_FILE) return false;
  return /^project[\s\-_(].*\.json$/i.test(name) && !/\.tmp$/i.test(name);
}

export interface LoadedFolder {
  project: Project;
  transcripts: Transcript[];
  /** Conflict copies created by a sync client, newest first. */
  conflicts: { name: string; project: Project }[];
  lock?: LockInfo;
  lastModified: number;
}

export async function readProjectFolder(fs: FolderFs): Promise<LoadedFolder> {
  const file = await fs.readText(PROJECT_FILE);
  if (!file) throw new NotAProjectFolderError(fs.label);
  const project = migrateProject(parseProject(file.text));
  const transcripts = await readTranscripts(fs, project.id);
  const conflicts: LoadedFolder["conflicts"] = [];
  for (const name of await fs.list()) {
    if (!isConflictCopy(name)) continue;
    const f = await fs.readText(name);
    if (!f) continue;
    try {
      conflicts.push({ name, project: migrateProject(parseProject(f.text)) });
    } catch {
      /* not a project file */
    }
  }
  conflicts.sort((a, b) => b.project.updatedAt - a.project.updatedAt);
  return { project, transcripts, conflicts, lock: await readLock(fs), lastModified: file.lastModified };
}

function parseProject(text: string): Project {
  const data = JSON.parse(text) as { format?: string; project?: Project } & Partial<Project>;
  if (data.format === FORMAT && data.project) return data.project;
  if (data.id && data.tracks) return data as Project; // bare project JSON
  throw new Error("Not a project file.");
}

async function readTranscripts(fs: FolderFs, projectId: string): Promise<Transcript[]> {
  const f = await fs.readText(TRANSCRIPTS_FILE);
  if (!f) return [];
  try {
    const data = JSON.parse(f.text) as { transcripts?: Transcript[] };
    return (data.transcripts ?? []).map((t) => ({ ...t, projectId }));
  } catch {
    return [];
  }
}

export type SaveResult =
  | { ok: true; project: Project; lastModified: number }
  | { ok: false; reason: "conflict"; theirs: Project };

/**
 * Save `project.json`. Refuses (returns a conflict) when the file on disk has a different revision than the
 * one this session loaded, meaning another machine saved in the meantime, unless `force`.
 */
export async function writeProject(
  fs: FolderFs,
  project: Project,
  opts: { baseRevision: number | undefined; machine: Machine; force?: boolean },
): Promise<SaveResult> {
  const current = await fs.readText(PROJECT_FILE);
  let theirs: Project | undefined;
  if (current) {
    try {
      theirs = migrateProject(parseProject(current.text));
    } catch {
      theirs = undefined;
    }
  }
  if (!opts.force && theirs && opts.baseRevision !== undefined && (theirs.revision ?? 0) !== opts.baseRevision) {
    return { ok: false, reason: "conflict", theirs };
  }
  const revision = Math.max(theirs?.revision ?? 0, opts.baseRevision ?? 0) + 1;
  const next: Project = { ...migrateProject(project), revision, savedBy: { id: opts.machine.id, name: opts.machine.name }, updatedAt: Date.now() };
  await fs.writeText(PROJECT_FILE, JSON.stringify({ format: FORMAT, project: next }, null, 1));
  return { ok: true, project: next, lastModified: (await fs.lastModified(PROJECT_FILE)) ?? Date.now() };
}

export async function writeTranscripts(fs: FolderFs, transcripts: Transcript[]) {
  // projectId is implied by the folder, so leave it out of the file.
  const data = { format: FORMAT, transcripts: transcripts.map(({ projectId: _p, ...t }) => t) };
  await fs.writeText(TRANSCRIPTS_FILE, JSON.stringify(data));
}

export async function readLock(fs: FolderFs): Promise<LockInfo | undefined> {
  const f = await fs.readText(LOCK_FILE);
  if (!f) return undefined;
  try {
    return JSON.parse(f.text) as LockInfo;
  } catch {
    return undefined;
  }
}

export async function writeLock(fs: FolderFs, machine: Machine, openedAt = Date.now()) {
  const lock: LockInfo = { machineId: machine.id, machineName: machine.name, openedAt, heartbeat: Date.now() };
  await fs.writeText(LOCK_FILE, JSON.stringify(lock));
}

export async function releaseLock(fs: FolderFs, machine: Machine) {
  const lock = await readLock(fs);
  if (lock && lock.machineId === machine.id) await fs.remove(LOCK_FILE);
}

/** The lock held by *another* machine that still looks active, if any. */
export function foreignActiveLock(lock: LockInfo | undefined, machine: Machine, now = Date.now()): LockInfo | undefined {
  if (!lock || lock.machineId === machine.id) return undefined;
  return now - lock.heartbeat < LOCK_STALE_MS ? lock : undefined;
}

/** A filesystem-safe folder name for a project. */
export function folderNameFor(projectName: string): string {
  const base = projectName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 80) || "Untitled";
  return base + FOLDER_EXT;
}

/* ------------------------------------------------------------------------------------------------ */
/* Browser implementation (File System Access API)                                                   */
/* ------------------------------------------------------------------------------------------------ */

export class HandleFolderFs implements FolderFs {
  constructor(readonly handle: FileSystemDirectoryHandle) {}
  get label() {
    return this.handle.name;
  }
  async readText(name: string) {
    try {
      const f = await (await this.handle.getFileHandle(name)).getFile();
      return { text: await f.text(), lastModified: f.lastModified };
    } catch (e) {
      if ((e as { name?: string }).name === "NotFoundError") return undefined;
      throw e;
    }
  }
  async writeText(name: string, text: string) {
    // createWritable() writes to a swap file and atomically replaces the target on close().
    const fh = await this.handle.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(text);
    await w.close();
  }
  async list() {
    const out: string[] = [];
    for await (const [name, h] of (this.handle as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      if (h.kind === "file") out.push(name);
    }
    return out;
  }
  async lastModified(name: string) {
    try {
      return (await (await this.handle.getFileHandle(name)).getFile()).lastModified;
    } catch {
      return undefined;
    }
  }
  async remove(name: string) {
    try {
      await this.handle.removeEntry(name);
    } catch {
      /* already gone */
    }
  }
}

/** In-memory FolderFs for tests. */
export class MemoryFolderFs implements FolderFs {
  files = new Map<string, { text: string; lastModified: number }>();
  constructor(readonly label = "test.podproj") {}
  async readText(name: string) {
    return this.files.get(name);
  }
  async writeText(name: string, text: string) {
    this.files.set(name, { text, lastModified: Date.now() });
  }
  async list() {
    return [...this.files.keys()];
  }
  async lastModified(name: string) {
    return this.files.get(name)?.lastModified;
  }
  async remove(name: string) {
    this.files.delete(name);
  }
}
