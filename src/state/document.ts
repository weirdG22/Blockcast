"use client";
import type { AudioTags } from "@/lib/audio/tags";
/**
 * The open document: where the project lives, saving, sync safety and recent projects.
 *
 * Locations:
 *  - "folder"  a `.podproj` folder via the File System Access API (Chrome/Edge)
 *  - "desktop" a `.podproj` folder via the desktop app (Node fs)
 *  - "browser" IndexedDB (browsers without folder access, and projects from older versions)
 *
 * Folder projects are written sparingly (about 10 s after editing pauses, on Ctrl+S, on close) because they
 * usually sit in a cloud-sync folder. Every change also goes to a local journal right away for crash recovery.
 * Saves check the revision on disk so changes made on another machine are never silently overwritten.
 */
import { desktop, canUseFolders } from "@/lib/desktop";
import { getEngine } from "@/lib/engine";
import {
  folderNameFor, foreignActiveLock, HandleFolderFs, migrateProject, NotAProjectFolderError, PROJECT_FILE,
  readProjectFolder, releaseLock, writeLock, writeProject, writeTranscripts, type FolderFs, type LockInfo, type Machine,
} from "@/lib/project/folder";
import { uid } from "@/lib/project/defaults";
import { projectLength } from "@/lib/project/ops";
import type { Project, Transcript } from "@/lib/project/types";
import { getCache, type JournalEntry, type RecentProject, type StoredLocation } from "@/lib/storage/local";
import { fitProjectAfterLayout, loadIntoEditor, onProjectChange, replaceProjectSilently, toast, useEditor } from "./store";

const FOLDER_SAVE_IDLE_MS = 10_000;
const BROWSER_SAVE_MS = 800;
const JOURNAL_MS = 500;
const WATCH_MS = 4_000;
const HEARTBEAT_MS = 60_000;

export interface DocInfo {
  kind: "browser" | "folder" | "desktop";
  /** Folder name or "This browser". */
  label: string;
  /** Unsaved changes (folder/desktop only; browser projects save continuously). */
  dirty: boolean;
  savedAt?: number;
  savedBy?: string;
  readOnly: boolean;
  saving: boolean;
}

export type ConflictDialog =
  | { kind: "lock"; lock: LockInfo }
  | { kind: "conflictCopies"; copies: { name: string; project: Project }[] }
  | { kind: "saveConflict"; theirs: Project }
  | { kind: "remoteChange"; theirs: Project }
  | { kind: "recover"; journal: JournalEntry; theirs: Project };

export interface RecentEntry {
  id: string;
  name: string;
  location: StoredLocation;
  openedAt: number;
  updatedAt: number;
  durationSeconds: number;
  trackCount: number;
}

/* ------------------------------------------------------------------------------------------------ */

interface Runtime {
  location: StoredLocation;
  fs?: FolderFs;
  baseRevision?: number;
  /** lastModified of project.json after our own last write/read (to tell our writes from remote ones). */
  diskModified?: number;
  lockOpenedAt: number;
  timers: ReturnType<typeof setInterval>[];
  unwatch?: () => void;
}

let rt: Runtime | undefined;
let machinePromise: Promise<Machine> | undefined;
const machine = () => (machinePromise ??= getCache().then((c) => c.machine()));

const S = () => useEditor.getState();
const setDoc = (patch: Partial<DocInfo>) => {
  const d = S().doc;
  if (d) useEditor.setState({ doc: { ...d, ...patch } });
};

function desktopFs(path: string): FolderFs {
  const d = desktop!;
  return {
    label: d.fs.basename(path),
    readText: (name) => d.fs.readText(d.fs.join(path, name)),
    writeText: (name, text) => d.fs.writeText(d.fs.join(path, name), text),
    list: () => d.fs.list(path),
    lastModified: async (name) => (await d.fs.stat(d.fs.join(path, name)))?.lastModified,
    remove: (name) => d.fs.remove(d.fs.join(path, name)),
  };
}

function fsFor(loc: StoredLocation): FolderFs | undefined {
  if (loc.kind === "folder") return new HandleFolderFs(loc.handle);
  if (loc.kind === "desktop") return desktopFs(loc.path);
  return undefined;
}

function labelFor(loc: StoredLocation) {
  return loc.kind === "browser" ? "This browser" : loc.kind === "folder" ? loc.label : desktop!.fs.basename(loc.path);
}

/* ------------------------------------------------------------------------------------------------ */
/* Recents                                                                                            */
/* ------------------------------------------------------------------------------------------------ */

export async function refreshRecents() {
  const cache = await getCache();
  const recents: RecentEntry[] = await cache.listRecents();
  // Browser-stored projects from before "recents" existed.
  for (const p of await cache.listBrowserProjects()) {
    if (recents.some((r) => r.id === p.id)) continue;
    recents.push({
      id: p.id, name: p.name, location: { kind: "browser" }, openedAt: p.updatedAt, updatedAt: p.updatedAt,
      durationSeconds: projectLength(p) / p.sampleRate, trackCount: p.tracks.length,
    });
  }
  recents.sort((a, b) => b.openedAt - a.openedAt);
  useEditor.setState({ recents });
}

export async function forgetRecent(r: RecentEntry, deleteBrowserProject: boolean) {
  const cache = await getCache();
  if (r.location.kind === "browser" && deleteBrowserProject) await cache.deleteBrowserProject(r.id);
  else await cache.removeRecent(r.id);
  await refreshRecents();
}

/* ------------------------------------------------------------------------------------------------ */
/* Opening                                                                                            */
/* ------------------------------------------------------------------------------------------------ */

async function ensureFolderPermission(handle: FileSystemDirectoryHandle): Promise<boolean> {
  const h = handle as FileSystemDirectoryHandle & {
    queryPermission?(o: { mode: string }): Promise<PermissionState>;
    requestPermission?(o: { mode: string }): Promise<PermissionState>;
  };
  if ((await h.queryPermission?.({ mode: "readwrite" })) === "granted") return true;
  return (await h.requestPermission?.({ mode: "readwrite" })) === "granted";
}

/** Open a recent project (call from a click: folder access may need permission). */
export async function openRecent(r: RecentEntry) {
  if (r.location.kind === "folder" && !(await ensureFolderPermission(r.location.handle))) {
    toast("Permission to the project folder was not granted.", "error");
    return;
  }
  await openLocation(r.location, r.id);
}

/** "Open project…": pick a `.podproj` folder. */
export async function openProjectFolder() {
  if (desktop) {
    const path = await desktop.dialogs.openProjectFolder();
    if (path) await openLocation({ kind: "desktop", path });
    return;
  }
  const w = window as Window & { showDirectoryPicker?(o: unknown): Promise<FileSystemDirectoryHandle> };
  if (!w.showDirectoryPicker) {
    toast("Opening project folders needs Chrome or Edge (or the desktop app).", "error");
    return;
  }
  try {
    const handle = await w.showDirectoryPicker({ id: "podproj", mode: "readwrite" });
    await openLocation({ kind: "folder", handle, label: handle.name });
  } catch (e) {
    if ((e as { name?: string }).name !== "AbortError") toast(`Could not open folder: ${(e as Error).message}`, "error");
  }
}

export async function openLocation(location: StoredLocation, browserId?: string) {
  await closeDocument();
  const cache = await getCache();
  let project: Project | undefined;
  let transcripts: Transcript[] = [];
  const fs = fsFor(location);
  let conflicts: { name: string; project: Project }[] = [];
  let lock: LockInfo | undefined;
  let diskModified: number | undefined;
  try {
    if (fs) {
      const loaded = await readProjectFolder(fs);
      project = loaded.project;
      transcripts = loaded.transcripts;
      conflicts = loaded.conflicts;
      lock = loaded.lock;
      diskModified = loaded.lastModified;
    } else {
      const id = browserId!;
      project = await cache.loadBrowserProject(id);
      transcripts = await cache.getBrowserTranscripts(id);
    }
  } catch (e) {
    toast(e instanceof NotAProjectFolderError ? e.message : `Could not open project: ${(e as Error).message}`, "error");
    return;
  }
  if (!project) {
    toast("Project not found.", "error");
    return;
  }
  project = migrateProject(project);
  const me = await machine();

  // Crash recovery: unsaved edits from a previous session on this machine.
  const journal = await cache.getJournal(project.id);
  let dirty = false;
  let dialog: ConflictDialog | null = null;
  if (fs && journal?.dirty && journal.at > (project.updatedAt ?? 0) - 1000) {
    if (journal.baseRevision === (project.revision ?? 0)) {
      project = journal.project;
      dirty = true;
      toast("Recovered unsaved changes from your last session.", "success");
    } else {
      dialog = { kind: "recover", journal, theirs: project };
    }
  }

  const foreign = fs ? foreignActiveLock(lock, me) : undefined;
  rt = {
    location,
    fs,
    baseRevision: fs ? (project.revision ?? 0) : undefined,
    diskModified,
    lockOpenedAt: Date.now(),
    timers: [],
  };
  useEditor.setState({
    doc: {
      kind: location.kind, label: labelFor(location), dirty, readOnly: !!foreign,
      savedAt: project.updatedAt, savedBy: project.savedBy?.name, saving: false,
    },
    docDialog: foreign ? { kind: "lock", lock: foreign } : dialog ?? (conflicts.length ? { kind: "conflictCopies", copies: conflicts } : null),
  });
  loadIntoEditor(project, transcripts);
  await cache.putRecent(project, location);
  await cache.touchRecent(project.id);
  if (fs && !foreign) await startFolderSession();
  await attachMedia(project);
  fitProjectAfterLayout();
}

/** Resolve the project's audio on this machine; anything not found opens the Locate dialog. */
export async function attachMedia(project: Project, requestPermission = false) {
  const missing = await getEngine().openProject(project, { requestPermission });
  useEditor.setState({ missingMedia: missing, dialog: missing.length ? "locate" : S().dialog === "locate" ? null : S().dialog });
}

async function startFolderSession() {
  if (!rt?.fs) return;
  const fs = rt.fs;
  const me = await machine();
  await writeLock(fs, me, rt.lockOpenedAt);
  rt.timers.push(setInterval(() => void writeLock(fs, me, rt?.lockOpenedAt).catch(() => {}), HEARTBEAT_MS));
  // Watch for versions arriving from the sync client.
  if (rt.location.kind === "desktop" && desktop) {
    rt.unwatch = desktop.fs.watch(desktop.fs.join(rt.location.path, PROJECT_FILE), () => void checkRemote());
  } else {
    rt.timers.push(setInterval(() => void checkRemote(), WATCH_MS));
  }
}

let checking = false;
async function checkRemote() {
  if (!rt?.fs || checking || S().docDialog) return;
  checking = true;
  try {
    const mod = await rt.fs.lastModified(PROJECT_FILE);
    if (!mod || mod === rt.diskModified) return;
    const loaded = await readProjectFolder(rt.fs).catch(() => undefined);
    if (!loaded) return;
    rt.diskModified = loaded.lastModified;
    if ((loaded.project.revision ?? 0) === rt.baseRevision) return; // our own write
    if (S().doc?.dirty) {
      useEditor.setState({ docDialog: { kind: "remoteChange", theirs: loaded.project } });
    } else {
      await adoptTheirs(loaded.project, loaded.transcripts);
      toast(`Updated with changes saved on ${loaded.project.savedBy?.name ?? "another machine"}.`, "success");
    }
  } finally {
    checking = false;
  }
}

async function adoptTheirs(theirs: Project, transcripts?: Transcript[]) {
  if (!rt) return;
  rt.baseRevision = theirs.revision ?? 0;
  const t = transcripts ?? Object.values(S().transcripts);
  loadIntoEditor(theirs, t);
  setDoc({ dirty: false, savedAt: theirs.updatedAt, savedBy: theirs.savedBy?.name });
  const cache = await getCache();
  await cache.deleteJournal(theirs.id);
  await attachMedia(theirs);
}

/* ------------------------------------------------------------------------------------------------ */
/* Saving                                                                                             */
/* ------------------------------------------------------------------------------------------------ */

let journalTimer: ReturnType<typeof setTimeout> | undefined;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

onProjectChange((p) => {
  if (!rt) return;
  if (!rt.fs) {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void saveBrowser(), BROWSER_SAVE_MS);
    return;
  }
  if (S().doc?.readOnly) return;
  if (!S().doc?.dirty) setDoc({ dirty: true });
  desktop?.setDirty(true);
  if (journalTimer) clearTimeout(journalTimer);
  journalTimer = setTimeout(() => {
    void getCache().then((c) => c.putJournal({ projectId: p.id, project: S().project!, baseRevision: rt?.baseRevision ?? 0, dirty: true, at: Date.now() }));
  }, JOURNAL_MS);
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveFolder(), FOLDER_SAVE_IDLE_MS);
});

async function saveBrowser() {
  const p = S().project;
  if (!p || !rt || rt.fs) return;
  const cache = await getCache();
  await cache.saveBrowserProject(p);
  await cache.putRecent(p, rt.location);
  setDoc({ savedAt: Date.now() });
}

/** Write project.json to the folder now. Returns false if a conflict needs the user's decision. */
async function saveFolder(force = false): Promise<boolean> {
  const p = S().project;
  if (!p || !rt?.fs || S().doc?.readOnly) return false;
  // While a sync decision is pending, only the user's choice may write.
  if (S().docDialog && !force) return false;
  if (saveTimer) clearTimeout(saveTimer);
  setDoc({ saving: true });
  try {
    const me = await machine();
    const res = await writeProject(rt.fs, p, { baseRevision: rt.baseRevision, machine: me, force });
    if (!res.ok) {
      useEditor.setState({ docDialog: { kind: "saveConflict", theirs: res.theirs } });
      return false;
    }
    rt.baseRevision = res.project.revision;
    rt.diskModified = res.lastModified;
    replaceProjectSilently((cur) => ({ ...cur, revision: res.project.revision, savedBy: res.project.savedBy, updatedAt: res.project.updatedAt }));
    const cache = await getCache();
    await cache.deleteJournal(p.id);
    await cache.putRecent(res.project, rt.location);
    setDoc({ dirty: false, savedAt: res.project.updatedAt, savedBy: me.name });
    desktop?.setDirty(false);
    return true;
  } catch (e) {
    toast(`Could not save the project: ${(e as Error).message}`, "error");
    return false;
  } finally {
    setDoc({ saving: false });
  }
}

/** Ctrl+S. Browser projects get "Save to folder…" where folders are available. */
export async function saveNow() {
  if (!rt) return;
  if (rt.fs) {
    if (await saveFolder()) toast("Saved", "success");
  } else if (canUseFolders) {
    await saveToFolder();
  } else {
    await saveBrowser();
    toast("Saved in this browser", "success");
  }
}

/** Transcripts are saved separately (they change rarely and can be large). */
export async function saveTranscripts() {
  const p = S().project;
  if (!p || !rt) return;
  const all = Object.values(S().transcripts);
  if (rt.fs) await writeTranscripts(rt.fs, all);
  else {
    const cache = await getCache();
    for (const t of all) await cache.saveBrowserTranscript(t);
  }
}

/**
 * "Save to folder…" / "Save as…": write the project as a new `.podproj` folder inside a folder the user picks.
 * `asCopy` gives the copy its own identity (used for "keep mine as a copy").
 */
export async function saveToFolder(opts: { asCopy?: boolean; nameSuffix?: string; parent?: FileSystemDirectoryHandle; parentPath?: string } = {}): Promise<boolean> {
  const p0 = S().project;
  if (!p0 || !rt) return false;
  const cache = await getCache();
  const me = await machine();
  const p: Project = opts.asCopy ? { ...p0, id: uid("prj"), name: `${p0.name}${opts.nameSuffix ?? " (copy)"}`, revision: 0 } : { ...p0 };
  let location: StoredLocation;
  let fs: FolderFs;
  try {
    if (desktop) {
      const parent = opts.parentPath ?? (await desktop.dialogs.chooseParentFolder("Choose where to save the project"));
      if (!parent) return false;
      const path = desktop.fs.join(parent, folderNameFor(p.name));
      await desktop.fs.mkdir(path);
      location = { kind: "desktop", path };
    } else {
      const w = window as Window & { showDirectoryPicker?(o: unknown): Promise<FileSystemDirectoryHandle> };
      if (!w.showDirectoryPicker && !opts.parent) {
        toast("Saving to folders needs Chrome or Edge (or the desktop app).", "error");
        return false;
      }
      const parent = opts.parent ?? (await w.showDirectoryPicker!({ id: "podproj-parent", mode: "readwrite" }));
      const handle = await parent.getDirectoryHandle(folderNameFor(p.name), { create: true });
      location = { kind: "folder", handle, label: handle.name };
    }
    fs = fsFor(location)!;
  } catch (e) {
    if ((e as { name?: string }).name !== "AbortError") toast(`Could not create the project folder: ${(e as Error).message}`, "error");
    return false;
  }
  const existing = await fs.readText(PROJECT_FILE);
  if (existing && !confirm(`"${fs.label}" already contains a project. Replace it?`)) return false;
  const res = await writeProject(fs, p, { baseRevision: undefined, machine: me, force: true });
  if (!res.ok) return false;
  const transcripts = Object.values(S().transcripts).map((t) => ({ ...t, projectId: p.id }));
  await writeTranscripts(fs, transcripts);
  // The audio stays where it is; carry over where this machine found it.
  if (p.id !== p0.id) await cache.copyMedia(p0.id, p.id);
  const wasBrowser = rt.location.kind === "browser";
  if (wasBrowser && !opts.asCopy) {
    // Moved out of browser storage: drop the browser record (the audio stays where it is).
    await cache.deleteBrowserProjectRecord(p0.id);
    await cache.deleteJournal(p0.id);
  }
  await releaseCurrentLock();
  stopTimers();
  rt = { location, fs, baseRevision: res.project.revision, diskModified: res.lastModified, lockOpenedAt: Date.now(), timers: [] };
  replaceProjectSilently(() => res.project);
  useEditor.setState({ transcripts: Object.fromEntries(transcripts.map((t) => [t.key, t])) });
  useEditor.setState({ doc: { kind: location.kind, label: labelFor(location), dirty: false, readOnly: false, savedAt: res.project.updatedAt, savedBy: me.name, saving: false } });
  await cache.putRecent(res.project, location);
  await startFolderSession();
  toast(`Saved to ${fs.label}`, "success");
  return true;
}

/* ------------------------------------------------------------------------------------------------ */
/* New / close                                                                                        */
/* ------------------------------------------------------------------------------------------------ */

/** New projects start in local (browser) storage; Ctrl+S moves them to a folder. */
export async function newDocument(project: Project) {
  await closeDocument();
  rt = { location: { kind: "browser" }, lockOpenedAt: Date.now(), timers: [] };
  useEditor.setState({
    doc: { kind: "browser", label: "This browser", dirty: false, readOnly: false, saving: false },
    docDialog: null,
    missingMedia: [],
  });
  getEngine().clear();
  loadIntoEditor(project, []);
  await saveBrowser();
}

function stopTimers() {
  if (!rt) return;
  for (const t of rt.timers) clearInterval(t);
  rt.timers = [];
  rt.unwatch?.();
  rt.unwatch = undefined;
}

async function releaseCurrentLock() {
  if (rt?.fs && !S().doc?.readOnly) await releaseLock(rt.fs, await machine()).catch(() => {});
}

/** Flush pending saves and release the folder. */
export async function closeDocument() {
  if (!rt) return;
  if (saveTimer) clearTimeout(saveTimer);
  if (journalTimer) clearTimeout(journalTimer);
  if (rt.fs) {
    if (S().doc?.dirty && !S().doc?.readOnly && !S().docDialog) await saveFolder();
    await releaseCurrentLock();
  } else {
    await saveBrowser();
  }
  stopTimers();
  rt = undefined;
  getEngine().clear();
  useEditor.setState({ project: null, past: [], future: [], doc: null, docDialog: null, missingMedia: [], detections: [], features: undefined, transcripts: {} });
  desktop?.setDirty(false);
  await refreshRecents();
}

/** Best-effort flush when the page is closing (can't await long operations). */
export function flushOnUnload() {
  const p = S().project;
  if (!p || !rt) return;
  void getCache().then((c) =>
    rt?.fs ? c.putJournal({ projectId: p.id, project: p, baseRevision: rt.baseRevision ?? 0, dirty: !!S().doc?.dirty, at: Date.now() }) : c.saveBrowserProject(p),
  );
}

/* ------------------------------------------------------------------------------------------------ */
/* Conflict resolution (called from the dialog)                                                      */
/* ------------------------------------------------------------------------------------------------ */

export async function resolveDialog(choice: "theirs" | "mine" | "copy" | "readonly" | "takeover" | "dismiss", copyIndex?: number) {
  const d = S().docDialog;
  if (!d || !rt) return;
  useEditor.setState({ docDialog: null });
  switch (d.kind) {
    case "lock":
      if (choice === "takeover") {
        setDoc({ readOnly: false });
        await startFolderSession();
      } else setDoc({ readOnly: true });
      return;
    case "conflictCopies": {
      if (choice === "theirs" && copyIndex !== undefined) {
        // Open the conflict copy's content as the current project (saved over project.json on next save).
        const c = d.copies[copyIndex];
        loadIntoEditor({ ...c.project, revision: rt.baseRevision }, Object.values(S().transcripts));
        setDoc({ dirty: true });
        await saveFolder();
        await rt.fs?.remove(c.name);
        await attachMedia(S().project!);
      } else if (choice === "dismiss" && rt.fs) {
        for (const c of d.copies) await rt.fs.remove(c.name);
      }
      return;
    }
    case "saveConflict":
    case "remoteChange":
      if (choice === "theirs") await adoptTheirs(d.theirs);
      else if (choice === "mine") await saveFolder(true);
      else if (choice === "copy") {
        if (await saveToFolder({ asCopy: true, nameSuffix: ` (${(await machine()).name})` })) return;
      }
      return;
    case "recover":
      if (choice === "mine") {
        loadIntoEditor(d.journal.project, Object.values(S().transcripts));
        setDoc({ dirty: true });
        if (rt) rt.baseRevision = d.theirs.revision ?? 0;
        await attachMedia(d.journal.project);
      } else {
        await (await getCache()).deleteJournal(d.theirs.id);
      }
      return;
  }
}


/* ------------------------------------------------------------------------------------------------ */
/* Development hooks (native folder pickers can't be automated, OPFS folders stand in for real ones) */
/* ------------------------------------------------------------------------------------------------ */

if (process.env.NODE_ENV === "development" && typeof window !== "undefined") {
  const opfsFolder = async (name: string) => (await (await navigator.storage.getDirectory()).getDirectoryHandle("dev-folders", { create: true })).getDirectoryHandle(name, { create: true });
  (window as unknown as { __dev: unknown }).__dev = {
    /** The editor store, for tests that need to set up state directly (e.g. transcripts). */
    editor: useEditor,
    saveToOpfs: async (parentName = "OneDrive") => saveToFolder({ parent: await opfsFolder(parentName) }),
    openOpfs: async (parentName: string, folderName: string) => {
      const handle = await (await opfsFolder(parentName)).getDirectoryHandle(folderName);
      await openLocation({ kind: "folder", handle, label: handle.name });
    },
    folderFs: async (parentName: string, folderName: string) => new HandleFolderFs(await (await opfsFolder(parentName)).getDirectoryHandle(folderName)),
    machine: () => machine(),
    locate: async (names: string[]) => {
      const { locateDropped } = await import("./media");
      const files = await Promise.all(names.map(async (n) => new File([await (await fetch(`/dev-samples/${n}`)).blob()], n)));
      await locateDropped(files.map((file) => ({ name: file.name, file })));
    },
    importPaths: async (paths: string[]) => {
      const { importFiles } = await import("./actions");
      await importFiles(paths.map((p) => ({ name: desktop!.fs.basename(p), path: p })));
    },
    saveDesktop: (parentPath: string) => saveToFolder({ parentPath }),
    openDesktop: (path: string) => openLocation({ kind: "desktop", path }),
    close: () => closeDocument(),
    exportTo: async (path: string, format: "wav" | "mp3" = "wav", tags?: AudioTags) => {
      const { exportAudio } = await import("./actions");
      await exportAudio({ format, bitsPerSample: 24, float: false, mp3Kbps: 128, mono: false, includeMarkers: true, tags }, desktop!.fs.basename(path), path);
    },
    transcribe: async (providerId: string, model: string) => {
      const { transcribeTracks } = await import("./actions");
      await transcribeTracks({ providerId, model, language: "en" });
      return Object.values(S().transcripts).map((t) => t.words.filter((w) => !w.bleed).map((w) => w.text).join("").trim());
    },
    /** Transcript as shown, per track, with seconds; `showBleed` includes hidden mic-bleed words. */
    words: async (showBleed = false) => {
      const { timelineWords } = await import("@/lib/transcription/timeline");
      const sr = S().project!.sampleRate;
      return timelineWords(S().project!, S().transcripts, { showBleed }).map((w) => ({ track: w.trackName, text: w.text.trim(), t: +(w.start / sr).toFixed(2), bleed: !!w.bleed }));
    },
    /** Who's talking: per track, the runs of own speech in seconds, plus the measured bleed offsets. */
    speakers: async () => {
      const { speakerMap } = await import("./actions");
      const map = (await speakerMap())!;
      const s = map.hop / map.sampleRate;
      const names = Object.fromEntries(S().project!.tracks.map((t) => [t.id, t.name]));
      const runs = map.own.map((own) => {
        const out: [number, number][] = [];
        for (let i = 0; i < own.length; ) {
          if (!own[i]) { i++; continue; }
          let e = i;
          while (e < own.length && own[e]) e++;
          out.push([+(i * s).toFixed(2), +(e * s).toFixed(2)]);
          i = e;
        }
        return out;
      });
      return { tracks: map.trackIds.map((id) => names[id]), bleedDb: map.bleedDb.map((r) => r.map((x) => +x.toFixed(1))), runs };
    },
    /** Run the clean-up analysis with only "Reduce bleed" enabled; returns the suggestions in seconds. */
    bleedSuggestions: async (reductionDb = -6) => {
      const { analyzeForCleanup, DEFAULT_CLEANUP } = await import("./actions");
      const off = { enabled: false };
      await analyzeForCleanup({
        silence: { ...DEFAULT_CLEANUP.silence, ...off }, breath: { ...DEFAULT_CLEANUP.breath, ...off }, bump: { ...DEFAULT_CLEANUP.bump, ...off },
        fillers: { ...DEFAULT_CLEANUP.fillers, ...off }, bleed: { reductionDb, enabled: true },
      });
      const sr = S().project!.sampleRate;
      const names = Object.fromEntries(S().project!.tracks.map((t) => [t.id, t.name]));
      return S().detections.map((d) => ({ track: names[d.trackIds[0]], from: +(d.start / sr).toFixed(2), to: +(d.end / sr).toFixed(2), gainDb: d.gainDb }));
    },
    forgetMedia: async () => {
      const c = await getCache();
      const p = S().project!;
      await c.deleteMediaForProject(p.id);
      for (const src of p.sources) await c.deleteFile("sources", `${src.id}.wav`);
    },
    state: () => ({
      doc: S().doc, dialog: S().docDialog?.kind, missing: S().missingMedia.length, revision: S().project?.revision,
      media: S().project ? Object.values(getEngine().handles(S().project!)).map((h) => h.kind) : [],
    }),
  };
}
