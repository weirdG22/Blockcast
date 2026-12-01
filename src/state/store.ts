"use client";
import { create } from "zustand";
import type { Detection } from "@/lib/analysis/detect";
import type { TimelineFeatures } from "@/lib/analysis/features";
import { getEngine } from "@/lib/engine";
import type { ImportedFile } from "@/lib/import";
import { defaultKeymap, type Keymap } from "@/lib/keymap";
import { projectLength, type ClipboardData } from "@/lib/project/ops";
import type { Project, Selection, Transcript } from "@/lib/project/types";
import { getCache } from "@/lib/storage/local";
import type { MissingSource } from "@/lib/media/resolve";
import type { ConflictDialog, DocInfo, RecentEntry } from "./document";
import { DEFAULT_DISPLAY, type DisplayOptions } from "@/components/timeline/draw";

export type Panel = "markers" | "cleanup" | "transcript" | "effects" | "history" | "info";

export interface Job {
  id: string;
  label: string;
  fraction: number;
  cancel?: () => void;
}

export interface Toast {
  id: number;
  text: string;
  kind: "info" | "error" | "success";
}

interface HistoryEntry {
  project: Project;
  label: string;
}

export interface ViewState {
  /** Samples per pixel. */
  spp: number;
  /** Timeline sample at the left edge. */
  scroll: number;
  /** Width of the waveform area in px (kept in sync by the timeline). */
  width: number;
}

export interface PendingImport {
  files: ImportedFile[];
  /** Per file: per-channel peak dB (filled once waveform analysis finishes). */
  channelPeakDb: Record<string, number[]>;
}

export interface EditorState {
  /** Recent projects (folders, desktop paths and browser-stored), newest first. */
  recents: RecentEntry[];
  /** Where the open project lives and its save state. */
  doc: DocInfo | null;
  /** Sync / save conflicts that need a decision. */
  docDialog: ConflictDialog | null;
  /** Sources whose audio hasn't been found on this machine. */
  missingMedia: MissingSource[];
  project: Project | null;
  past: HistoryEntry[];
  future: HistoryEntry[];
  /** Increments on every timeline-changing edit; used to invalidate analysis results. */
  editVersion: number;
  selection: Selection;
  view: ViewState;
  playing: boolean;
  /** Last known playhead (for UI when stopped this equals the cursor). */
  clipboard?: ClipboardData;
  panel: Panel;
  panelOpen: boolean;
  jobs: Job[];
  toasts: Toast[];
  detections: Detection[];
  detectionsVersion: number;
  features?: { data: TimelineFeatures; version: number };
  transcripts: Record<string, Transcript>;
  keymap: Keymap;
  /** Timeline display toggles (View menu). */
  display: DisplayOptions;
  dialog: null | "export" | "shortcuts" | "master" | "import" | "locate";
  pendingImport?: PendingImport;
  storagePersistent: boolean;
  savedAt?: number;
}

export const useEditor = create<EditorState>()(() => ({
  recents: [],
  doc: null,
  docDialog: null,
  missingMedia: [],
  project: null,
  past: [],
  future: [],
  editVersion: 0,
  selection: { start: 0, end: 0, trackIds: [] },
  view: { spp: 512, scroll: 0, width: 1000 },
  playing: false,
  panel: "markers",
  panelOpen: true,
  jobs: [],
  toasts: [],
  detections: [],
  detectionsVersion: -1,
  transcripts: {},
  keymap: defaultKeymap(),
  display: DEFAULT_DISPLAY,
  dialog: null,
  storagePersistent: true,
}));

const get = useEditor.getState;
const set = useEditor.setState;

/* ------------------------------------------------ toasts / jobs ------------------------------------------------ */

let toastSeq = 0;
export function toast(text: string, kind: Toast["kind"] = "info") {
  const id = ++toastSeq;
  set({ toasts: [...get().toasts, { id, text, kind }] });
  setTimeout(() => set({ toasts: get().toasts.filter((t) => t.id !== id) }), kind === "error" ? 8000 : 4000);
}

export function startJob(label: string, cancel?: () => void): { update: (f: number, label?: string) => void; done: () => void; id: string } {
  const id = `ui${Date.now()}${Math.random()}`;
  set({ jobs: [...get().jobs, { id, label, fraction: 0, cancel }] });
  return {
    id,
    update: (fraction, l) =>
      set({ jobs: get().jobs.map((j) => (j.id === id ? { ...j, fraction, label: l ?? j.label } : j)) }),
    done: () => set({ jobs: get().jobs.filter((j) => j.id !== id) }),
  };
}

/* ------------------------------------------------ persistence hooks ------------------------------------------------ */

/** Project persistence lives in ./document.ts; it subscribes here to avoid an import cycle. */
const changeListeners = new Set<(p: Project) => void>();
export function onProjectChange(l: (p: Project) => void) {
  changeListeners.add(l);
  return () => changeListeners.delete(l);
}

export async function loadSettings() {
  const cache = await getCache();
  const km = await cache.getSetting<Partial<Keymap>>("keymap");
  if (km) set({ keymap: { ...defaultKeymap(), ...km } });
  const display = await cache.getSetting<Partial<DisplayOptions>>("display");
  if (display) set({ display: { ...DEFAULT_DISPLAY, ...display } });
  set({ storagePersistent: cache.filesPersistent });
}

export async function setDisplay(patch: Partial<DisplayOptions>) {
  const display = { ...get().display, ...patch };
  set({ display });
  await (await getCache()).setSetting("display", display);
}

export async function saveKeymap(km: Keymap) {
  set({ keymap: km });
  await (await getCache()).setSetting("keymap", km);
}

/** Put a freshly loaded project into the editor (history and analysis reset). */
export function loadIntoEditor(p: Project, transcripts: Transcript[]) {
  set({
    project: p,
    past: [],
    future: [],
    editVersion: 0,
    selection: { start: 0, end: 0, trackIds: [] },
    detections: [],
    features: undefined,
    transcripts: Object.fromEntries(transcripts.map((t) => [t.key, t])),
    view: { ...get().view, scroll: 0 },
  });
  const player = getEngine().player;
  player.setProject(p, false);
  player.setEnd(projectLength(p));
}

/** Replace the project without an undo entry and without marking it changed (e.g. revision bump after save). */
export function replaceProjectSilently(fn: (p: Project) => Project) {
  const { project } = get();
  if (project) set({ project: fn(project) });
}

/* ------------------------------------------------ editing ------------------------------------------------ */

/**
 * Apply an edit. `timeline` = false for changes that don't move audio in time (mute, gain, names),
 * so analysis results stay valid.
 */
function blockedReadOnly(): boolean {
  if (!get().doc?.readOnly) return false;
  toast("This project is open read-only (it's open on another computer). Reopen it and choose \"Edit here anyway\" to make changes.", "error");
  return true;
}

export function commit(label: string, fn: (p: Project) => Project, opts: { timeline?: boolean } = {}) {
  const { project, past } = get();
  if (!project || blockedReadOnly()) return;
  const next = fn(project);
  if (next === project) return;
  const timeline = opts.timeline ?? true;
  set({
    project: next,
    past: [...past.slice(-199), { project, label }],
    future: [],
    editVersion: get().editVersion + (timeline ? 1 : 0),
  });
  afterChange(next);
}

/** Update without an undo entry (e.g. while dragging a fader; call commit on release). */
export function patchProject(fn: (p: Project) => Project) {
  const { project } = get();
  if (!project || blockedReadOnly()) return;
  const next = fn(project);
  set({ project: next });
  afterChange(next);
}

function afterChange(p: Project) {
  const player = getEngine().player;
  player.setProject(p, true);
  player.setEnd(projectLength(p));
  for (const l of changeListeners) l(p);
}

export function undo() {
  const { past, project, future } = get();
  if (!past.length || !project) return;
  const prev = past[past.length - 1];
  set({
    project: prev.project,
    past: past.slice(0, -1),
    future: [{ project, label: prev.label }, ...future],
    editVersion: get().editVersion + 1,
  });
  afterChange(prev.project);
  toast(`Undo: ${prev.label}`);
}

export function redo() {
  const { past, project, future } = get();
  if (!future.length || !project) return;
  const next = future[0];
  set({
    project: next.project,
    past: [...past, { project, label: next.label }],
    future: future.slice(1),
    editVersion: get().editVersion + 1,
  });
  afterChange(next.project);
  toast(`Redo: ${next.label}`);
}

export function jumpToHistory(index: number) {
  // index into past (0 = oldest). Undo repeatedly until past.length === index.
  while (get().past.length > index) {
    const { past, project, future } = get();
    const prev = past[past.length - 1];
    set({ project: prev.project, past: past.slice(0, -1), future: [{ project: project!, label: prev.label }, ...future] });
  }
  set({ editVersion: get().editVersion + 1 });
  afterChange(get().project!);
}

/* ------------------------------------------------ selection & view ------------------------------------------------ */

export function setSelection(sel: Partial<Selection>) {
  const cur = get().selection;
  const next = { ...cur, ...sel };
  if (next.end < next.start) [next.start, next.end] = [next.end, next.start];
  next.start = Math.max(0, Math.round(next.start));
  next.end = Math.max(0, Math.round(next.end));
  set({ selection: next });
}

export function setCursor(t: number, keepTracks = true) {
  const trackIds = keepTracks ? get().selection.trackIds : [];
  setSelection({ start: t, end: t, trackIds });
}

export function setView(v: Partial<ViewState>) {
  const cur = get().view;
  const next = { ...cur, ...v };
  next.spp = Math.max(1, Math.min(1 << 16, next.spp));
  next.scroll = Math.max(0, Math.round(next.scroll));
  set({ view: next });
}

export function zoom(factor: number, anchor?: number) {
  const { view, selection } = get();
  const a = anchor ?? (selection.start >= view.scroll && selection.start <= view.scroll + view.width * view.spp ? selection.start : view.scroll + (view.width * view.spp) / 2);
  const px = (a - view.scroll) / view.spp;
  const spp = Math.max(1, Math.min(1 << 16, view.spp / factor));
  setView({ spp, scroll: a - px * spp });
}

/** Fit once the timeline has been laid out and measured. */
export function fitProjectAfterLayout() {
  requestAnimationFrame(() => requestAnimationFrame(fitProject));
}

export function fitProject() {
  const p = get().project;
  if (!p) return;
  const len = Math.max(projectLength(p), p.sampleRate * 10);
  const w = Math.max(50, get().view.width);
  setView({ spp: (len * 1.02) / w, scroll: 0 });
}

export function zoomToRange(start: number, end: number) {
  const w = Math.max(50, get().view.width);
  const len = Math.max(end - start, 64);
  setView({ spp: (len * 1.1) / w, scroll: start - len * 0.05 });
}

/** Keep `t` visible, paging the view if necessary. */
export function ensureVisible(t: number, page = true) {
  const { view } = get();
  const span = view.width * view.spp;
  if (t < view.scroll || t > view.scroll + span) {
    setView({ scroll: page ? t - span * 0.1 : t - span / 2 });
  } else if (page && t > view.scroll + span * 0.95) {
    setView({ scroll: t - span * 0.05 });
  }
}

/* ------------------------------------------------ continuous gestures ------------------------------------------------ */

let gestureBase: Project | null = null;

/** Call on pointer-down of a slider/drag; pair with endGesture so the whole drag is one undo step. */
export function beginGesture() {
  gestureBase = get().project;
}

export function endGesture(label: string) {
  const base = gestureBase;
  gestureBase = null;
  const { project, past } = get();
  if (base && project && base !== project) set({ past: [...past.slice(-199), { project: base, label }], future: [] });
}
