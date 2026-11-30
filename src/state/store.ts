"use client";
import { create } from "zustand";
import type { Detection } from "@/lib/analysis/detect";
import type { TimelineFeatures } from "@/lib/analysis/features";
import { getEngine } from "@/lib/engine";
import type { ImportedFile } from "@/lib/import";
import { defaultKeymap, type Keymap } from "@/lib/keymap";
import { projectLength, type ClipboardData } from "@/lib/project/ops";
import type { Project, Selection, Transcript } from "@/lib/project/types";
import { getStorage } from "@/lib/storage/local";
import { DEFAULT_DISPLAY, type DisplayOptions } from "@/components/timeline/draw";
import type { ProjectSummary } from "@/lib/storage/types";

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
  projects: ProjectSummary[];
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
  dialog: null | "export" | "shortcuts" | "master" | "import";
  pendingImport?: PendingImport;
  storagePersistent: boolean;
  savedAt?: number;
}

export const useEditor = create<EditorState>()(() => ({
  projects: [],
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

/* ------------------------------------------------ persistence ------------------------------------------------ */

let saveTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveNow(), 800);
}

export async function saveNow() {
  const p = get().project;
  if (!p) return;
  const storage = await getStorage();
  await storage.saveProject(p);
  set({ savedAt: Date.now() });
}

export async function refreshProjects() {
  const storage = await getStorage();
  set({ projects: await storage.listProjects(), storagePersistent: storage.persistent });
}

export async function loadSettings() {
  const storage = await getStorage();
  const km = await storage.getSetting<Partial<Keymap>>("keymap");
  if (km) set({ keymap: { ...defaultKeymap(), ...km } });
  const display = await storage.getSetting<Partial<DisplayOptions>>("display");
  if (display) set({ display: { ...DEFAULT_DISPLAY, ...display } });
}

export async function setDisplay(patch: Partial<DisplayOptions>) {
  const display = { ...get().display, ...patch };
  set({ display });
  await (await getStorage()).setSetting("display", display);
}

export async function saveKeymap(km: Keymap) {
  set({ keymap: km });
  const storage = await getStorage();
  await storage.setSetting("keymap", km);
}

/* ------------------------------------------------ project lifecycle ------------------------------------------------ */

export async function openProject(id: string) {
  const storage = await getStorage();
  const p = await storage.loadProject(id);
  if (!p) return toast("Project not found", "error");
  const transcripts = Object.fromEntries((await storage.getTranscripts(id)).map((t) => [t.key, t]));
  set({
    project: p,
    past: [],
    future: [],
    editVersion: 0,
    selection: { start: 0, end: 0, trackIds: [] },
    detections: [],
    features: undefined,
    transcripts,
    view: { ...get().view, scroll: 0 },
  });
  const missing = await getEngine().openProject(p);
  if (missing.length) toast(`${missing.length} audio file(s) are missing from browser storage.`, "error");
  fitProjectAfterLayout();
}

export function setNewProject(p: Project) {
  getEngine().clear();
  getEngine().player.setProject(p, false);
  set({
    project: p,
    past: [],
    future: [],
    editVersion: 0,
    selection: { start: 0, end: 0, trackIds: [] },
    detections: [],
    features: undefined,
    transcripts: {},
  });
  scheduleSave();
}

export async function closeProject() {
  await saveNow();
  getEngine().clear();
  set({ project: null, past: [], future: [], detections: [], features: undefined, transcripts: {} });
  await refreshProjects();
}

/* ------------------------------------------------ editing ------------------------------------------------ */

/**
 * Apply an edit. `timeline` = false for changes that don't move audio in time (mute, gain, names),
 * so analysis results stay valid.
 */
export function commit(label: string, fn: (p: Project) => Project, opts: { timeline?: boolean } = {}) {
  const { project, past } = get();
  if (!project) return;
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
  if (!project) return;
  const next = fn(project);
  set({ project: next });
  afterChange(next);
}

function afterChange(p: Project) {
  const player = getEngine().player;
  player.setProject(p, true);
  player.setEnd(projectLength(p));
  scheduleSave();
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
