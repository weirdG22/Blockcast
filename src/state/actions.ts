"use client";
/**
 * Everything the UI and keyboard can trigger. Components call these; these call the store/engine.
 */
import {
  DEFAULT_BREATH, DEFAULT_BUMP, DEFAULT_SILENCE,
  detectBreaths, detectBumps, detectSilences, isFillerWord,
  type BreathParams, type BumpParams, type Detection, type SilenceParams,
} from "@/lib/analysis/detect";
import type { TimelineFeatures } from "@/lib/analysis/features";
import type { MasterOptions, MasterResult } from "@/lib/analysis/loudness";
import type { ExportOptions } from "@/lib/audio/export";
import { getEngine } from "@/lib/engine";
import { defaultChannelGroups, readAudioFile, type ChannelGroup, type ImportedFile } from "@/lib/import";
import { runJob } from "@/lib/jobs";
import type { ActionId } from "@/lib/keymap";
import { newProject, newTrack, uid } from "@/lib/project/defaults";
import {
  addGainRegion, addMarker, copyRange, paste, projectLength, rippleDelete, rippleDeleteMany,
  sourceRangeToTimeline, splitAt, splitDelete, trimToRange, clearGainRegions,
} from "@/lib/project/ops";
import type { Marker, Project, Track, Transcript } from "@/lib/project/types";
import { PROVIDERS } from "@/lib/transcription/providers";
import { transcriptKey } from "@/lib/transcription/timeline";
import { getStorage } from "@/lib/storage/local";
import {
  closeProject, commit, ensureVisible, fitProject, fitProjectAfterLayout, redo, refreshProjects, saveNow, setCursor, setNewProject, setSelection, startJob,
  toast, undo, useEditor, zoom, zoomToRange,
} from "./store";

const S = () => useEditor.getState();
const engine = () => getEngine();

function sr() {
  return S().project?.sampleRate ?? 48000;
}

function targetTracks(): string[] {
  const { selection, project } = S();
  if (!project) return [];
  return selection.trackIds.length ? selection.trackIds : project.tracks.map((t) => t.id);
}

function hasRange() {
  const { selection } = S();
  return selection.end > selection.start;
}

function needRange(): boolean {
  if (!hasRange()) {
    toast("Select a range first (drag on the waveform).");
    return false;
  }
  return true;
}

/* ------------------------------------------------ transport ------------------------------------------------ */

let playOrigin = 0;

export function currentPosition(): number {
  const pos = engine().player.position();
  return pos ?? S().selection.start;
}

export async function play(opts: { loop?: boolean; from?: number; selectionOnly?: boolean } = {}) {
  const { project, selection } = S();
  if (!project) return;
  const len = projectLength(project);
  if (len === 0) return;
  const player = engine().player;
  player.onEnded = () => useEditor.setState({ playing: false });
  player.onError = (e) => {
    useEditor.setState({ playing: false });
    toast(`Playback error: ${e instanceof Error ? e.message : String(e)}`, "error");
  };
  const range = selection.end > selection.start;
  let from = opts.from ?? selection.start;
  if (from >= len) from = 0;
  playOrigin = from;
  if (opts.loop) {
    const loop = range ? { start: selection.start, end: selection.end } : { start: 0, end: len };
    await player.play({ from, loop });
  } else if (range && (opts.selectionOnly || opts.from === undefined)) {
    await player.play({ from, to: selection.end });
  } else {
    await player.play({ from, to: len });
  }
  useEditor.setState({ playing: true });
}

export function stop(setCursorToPlayhead = false) {
  const player = engine().player;
  const pos = player.position();
  player.stop();
  useEditor.setState({ playing: false });
  if (setCursorToPlayhead && pos !== null) setCursor(pos);
}

export function togglePlay(setCursorToPlayhead = false) {
  if (S().playing) stop(setCursorToPlayhead);
  else void play();
}

export function seekBy(seconds: number) {
  const pos = currentPosition() + seconds * sr();
  seekTo(pos);
}

export function seekTo(t: number) {
  const p = S().project;
  if (!p) return;
  const len = projectLength(p);
  const pos = Math.max(0, Math.min(len, Math.round(t)));
  if (S().playing) {
    const { selection } = S();
    // During playback seeking keeps the selection; playback continues to the end.
    void engine().player.play({ from: pos, to: len });
    void selection;
  } else setCursor(pos);
  ensureVisible(pos, false);
}

/* ------------------------------------------------ edit commands ------------------------------------------------ */

export function deleteSelection() {
  if (!needRange()) return;
  const { selection } = S();
  commit("Ripple delete", (p) => rippleDelete(p, selection.start, selection.end, targetTracks()));
  setCursor(selection.start);
}

export function cutSelection() {
  if (!needRange()) return;
  const { selection, project } = S();
  useEditor.setState({ clipboard: copyRange(project!, selection.start, selection.end, targetTracks()) });
  commit("Cut", (p) => rippleDelete(p, selection.start, selection.end, targetTracks()));
  setCursor(selection.start);
}

export function copySelection() {
  if (!needRange()) return;
  const { selection, project } = S();
  useEditor.setState({ clipboard: copyRange(project!, selection.start, selection.end, targetTracks()) });
  toast("Copied");
}

export function pasteClipboard() {
  const { clipboard, selection } = S();
  if (!clipboard) return toast("Clipboard is empty.");
  const at = selection.start;
  commit("Paste", (p) => {
    const base = selection.end > selection.start ? rippleDelete(p, selection.start, selection.end, targetTracks()) : p;
    return paste(base, at, clipboard, targetTracks());
  });
  setSelection({ start: at, end: at + clipboard.length });
}

export function runAction(id: ActionId) {
  const st = S();
  const p = st.project;
  const rate = sr();
  switch (id) {
    case "playStop": return togglePlay(false);
    case "playStopSetCursor": return togglePlay(true);
    case "pause": return st.playing ? stop(true) : void play();
    case "loopPlay": return st.playing ? stop(false) : void play({ loop: true });
    case "playToSelection": return void play({ selectionOnly: true });
    case "skipStart": return seekTo(0);
    case "skipEnd": return p && seekTo(projectLength(p));
    case "seekBack": return seekBy(-1);
    case "seekFwd": return seekBy(1);
    case "seekBackLong": return seekBy(-15);
    case "seekFwdLong": return seekBy(15);
    case "cursorLeft":
    case "cursorRight": {
      const dir = id === "cursorLeft" ? -1 : 1;
      if (st.playing) return seekBy(dir);
      if (hasRange()) return setCursor(dir < 0 ? st.selection.start : st.selection.end);
      return setCursor(st.selection.start + dir * Math.max(1, st.view.spp * 4));
    }
    case "extendLeft": return setSelection({ start: st.selection.start - st.view.spp * 4 });
    case "extendRight": return setSelection({ end: st.selection.end + st.view.spp * 4 });
    case "cursorSelStart": return setCursor(st.selection.start);
    case "cursorSelEnd": return setCursor(st.selection.end);
    case "selectToStart": return setSelection({ start: 0, end: st.selection.end || st.selection.start });
    case "selectToEnd": return p && setSelection({ end: projectLength(p) });
    case "selectAll": return p && setSelection({ start: 0, end: projectLength(p), trackIds: p.tracks.map((t) => t.id) });
    case "selectNone": return setSelection({ end: st.selection.start, trackIds: [] });
    case "prevMarker":
    case "nextMarker": {
      if (!p?.markers.length) return;
      const pos = currentPosition();
      const tol = rate * 0.05;
      const m = id === "nextMarker"
        ? p.markers.find((x) => x.time > pos + tol)
        : [...p.markers].reverse().find((x) => x.time < pos - tol);
      if (m) {
        seekTo(m.time);
        if (!st.playing) setCursor(m.time);
      }
      return;
    }
    case "undo": return undo();
    case "redo": return redo();
    case "cut": return cutSelection();
    case "copy": return copySelection();
    case "paste": return pasteClipboard();
    case "delete": return deleteSelection();
    case "splitDelete":
      if (!needRange()) return;
      return commit("Split delete", (x) => splitDelete(x, st.selection.start, st.selection.end, targetTracks()));
    case "silence":
      if (!needRange()) return;
      return commit("Silence", (x) => addGainRegion(x, targetTracks(), st.selection.start, st.selection.end, "mute", { rampSeconds: 0.005, reason: "Silenced" }), { timeline: false });
    case "duck":
      if (!needRange()) return;
      return commit("Duck -12 dB", (x) => addGainRegion(x, targetTracks(), st.selection.start, st.selection.end, "duck", { gainDb: -12, rampSeconds: 0.02, reason: "Ducked" }), { timeline: false });
    case "fadeIn":
      if (!needRange()) return;
      return commit("Fade in", (x) => addGainRegion(x, targetTracks(), st.selection.start, st.selection.end, "fadeIn"), { timeline: false });
    case "fadeOut":
      if (!needRange()) return;
      return commit("Fade out", (x) => addGainRegion(x, targetTracks(), st.selection.start, st.selection.end, "fadeOut"), { timeline: false });
    case "trim":
      if (!needRange()) return;
      return commit("Trim", (x) => trimToRange(x, st.selection.start, st.selection.end, targetTracks()));
    case "split":
      commit("Split", (x) => {
        let out = splitAt(x, st.selection.start, targetTracks());
        if (st.selection.end > st.selection.start) out = splitAt(out, st.selection.end, targetTracks());
        return out;
      });
      return;
    case "addMarker":
      return addMarkerAt(st.selection.start);
    case "addMarkerAtPlayhead":
      return addMarkerAt(currentPosition());
    case "zoomIn": return zoom(2);
    case "zoomOut": return zoom(0.5);
    case "zoomNormal": return useEditor.setState({ view: { ...st.view, spp: Math.max(1, Math.round(rate / 100)) } });
    case "zoomSel": return hasRange() ? zoomToRange(st.selection.start, st.selection.end) : undefined;
    case "zoomFit": return fitProject();
    case "toggleSyncLock":
      commit(p?.syncLock ? "Sync-lock off" : "Sync-lock on", (x) => ({ ...x, syncLock: !x.syncLock }), { timeline: false });
      return toast(S().project?.syncLock ? "Sync-lock ON: edits ripple across all tracks" : "Sync-lock OFF: edits only affect selected tracks");
    case "import": return openFilePicker();
    case "export": return useEditor.setState({ dialog: "export" });
    case "podcastMaster": return useEditor.setState({ dialog: "master" });
    case "cleanup": useEditor.setState({ panel: "cleanup", panelOpen: true }); return void analyzeForCleanup();
    case "save": return void saveNow().then(() => toast("Saved", "success"));
    case "shortcuts": return useEditor.setState({ dialog: "shortcuts" });
  }
}

export function addMarkerAt(t: number, label?: string) {
  const p = S().project;
  if (!p) return;
  const n = p.markers.filter((m) => m.origin === "user").length + 1;
  commit("Add marker", (x) => addMarker(x, t, label ?? `Marker ${n}`, "user"), { timeline: false });
}

/* ------------------------------------------------ import ------------------------------------------------ */

let filePickerHandler: (() => void) | undefined;
export function registerFilePicker(fn: () => void) {
  filePickerHandler = fn;
}
export function openFilePicker() {
  filePickerHandler?.();
}

let importResolver: ((groups: Record<string, ChannelGroup[]> | null) => void) | undefined;
export function resolveImportDialog(groups: Record<string, ChannelGroup[]> | null) {
  useEditor.setState({ dialog: null, pendingImport: undefined });
  importResolver?.(groups);
  importResolver = undefined;
}

export async function importFiles(files: File[]) {
  const audio = files.filter((f) => /\.(wav|wave|bwf|mp3|m4a|aac|flac|ogg|opus|webm)$/i.test(f.name) || f.type.startsWith("audio/"));
  if (!audio.length) return toast("No audio files found in the drop.", "error");
  let project = S().project;
  const job = startJob(`Importing ${audio.length} file(s)`);
  try {
    const imported: ImportedFile[] = [];
    for (let i = 0; i < audio.length; i++) {
      job.update(i / audio.length, `Reading ${audio[i].name}`);
      const rate = project && project.sources.length ? project.sampleRate : imported[0]?.meta.sampleRate ?? null;
      imported.push(await readAudioFile(audio[i], rate));
    }
    if (!project) {
      const name = audio[0].name.replace(/\.[^.]+$/, "");
      project = newProject(name, imported[0].meta.sampleRate);
      setNewProject(project);
    } else if (!project.sources.length && project.sampleRate !== imported[0].meta.sampleRate) {
      commit("Set sample rate", (p) => ({ ...p, sampleRate: imported[0].meta.sampleRate }), { timeline: false });
    }
    // Register immediately (play/edit straight from the dropped file while it copies to storage).
    const peakDb: Record<string, number[]> = {};
    for (let i = 0; i < imported.length; i++) {
      const f = imported[i];
      engine().registerSource(f.meta, f.blob);
      const cp = await engine().ensurePeaks(f.meta, (x) => job.update((i + x) / imported.length, `Building waveform: ${f.file.name}`));
      if (cp) peakDb[f.meta.id] = cp.map((v) => (v > 0 ? 20 * Math.log10(v) : -120));
    }
    job.done();

    let groups: Record<string, ChannelGroup[]> = {};
    const needsDialog = imported.some((f) => f.meta.channels > 2);
    if (needsDialog) {
      useEditor.setState({ dialog: "import", pendingImport: { files: imported, channelPeakDb: peakDb } });
      const res = await new Promise<Record<string, ChannelGroup[]> | null>((r) => (importResolver = r));
      if (!res) {
        for (const f of imported) engine().sources.delete(f.meta.id);
        // Don't leave behind an empty project that was only created for this import.
        const cur = S().project;
        if (cur && !cur.tracks.length && !cur.sources.length) {
          await closeProject();
          await (await getStorage()).deleteProject(cur.id);
          await refreshProjects();
        }
        return;
      }
      groups = res;
    } else {
      for (const f of imported) groups[f.meta.id] = defaultChannelGroups(f, peakDb[f.meta.id]);
    }
    finalizeImport(imported, groups, peakDb);
    // Copy into browser storage in the background so the project survives reloads.
    void persistSources(imported);
  } catch (e) {
    job.done();
    toast(`Import failed: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

function finalizeImport(imported: ImportedFile[], groups: Record<string, ChannelGroup[]>, peakDb: Record<string, number[]>) {
  const rate = sr();
  commit("Import audio", (p) => {
    const sources = [...p.sources];
    const tracks: Track[] = [...p.tracks];
    const markers: Marker[] = [...p.markers];
    for (const f of imported) {
      const g = (groups[f.meta.id] ?? []).filter((x) => x.include);
      if (!g.length) continue;
      sources.push({ ...f.meta, channelPeakDb: peakDb[f.meta.id] });
      for (const grp of g) {
        const t = newTrack(grp.name, tracks.length);
        t.clips = [{
          id: uid("clp"), sourceId: f.meta.id, channels: grp.channels, srcStart: 0, length: f.meta.frames,
          start: 0, gainDb: 0, fadeIn: 0, fadeOut: 0,
        }];
        tracks.push(t);
      }
      for (const m of f.info.markers) {
        // De-duplicate identical markers coming from several files of the same session.
        if (markers.some((x) => Math.abs(x.time - m.position) < rate * 0.02 && x.label === m.label)) continue;
        markers.push({ id: uid("mk"), time: m.position, label: m.label, color: "#f59e0b", origin: "file" });
      }
    }
    return { ...p, sources, tracks, markers: markers.sort((a, b) => a.time - b.time) };
  });
  const added = imported.reduce((a, f) => a + f.info.markers.length, 0);
  const chunkIds = [...new Set(imported.flatMap((f) => f.info.chunks.map((c) => c.id.trim())))].join(", ");
  toast(
    added
      ? `Imported ${imported.length} file(s) with ${added} marker(s).`
      : `Imported ${imported.length} file(s). No markers found (chunks: ${chunkIds}).`,
    "success",
  );
  fitProjectAfterLayout();
}

async function persistSources(imported: ImportedFile[]) {
  const storage = await getStorage();
  const job = startJob("Saving audio to browser storage");
  try {
    for (let i = 0; i < imported.length; i++) {
      const f = imported[i];
      await storage.putSourceFile(f.meta.id, f.blob, (x) => job.update((i + x) / imported.length));
      // Switch to the stored copy so the original file handle can go away.
      const stored = await storage.getSourceFile(f.meta.id);
      if (stored) engine().registerSource(f.meta, stored);
    }
    await saveNow();
  } catch (e) {
    toast(`Could not save audio to browser storage: ${e instanceof Error ? e.message : e}`, "error");
  } finally {
    job.done();
  }
}

/* ------------------------------------------------ cleanup ------------------------------------------------ */

export interface CleanupParams {
  silence: SilenceParams & { enabled: boolean };
  breath: BreathParams & { enabled: boolean };
  bump: BumpParams & { enabled: boolean };
  fillers: { enabled: boolean; padSeconds: number };
}

export const DEFAULT_CLEANUP: CleanupParams = {
  silence: { ...DEFAULT_SILENCE, enabled: true },
  breath: { ...DEFAULT_BREATH, enabled: true },
  bump: { ...DEFAULT_BUMP, enabled: true },
  fillers: { enabled: true, padSeconds: 0.03 },
};

export async function ensureFeatures(): Promise<TimelineFeatures | undefined> {
  const { project, features, editVersion } = S();
  if (!project) return;
  if (features && features.version === editVersion) return features.data;
  let jobRef: ReturnType<typeof startJob> | undefined;
  const handle = runJob<TimelineFeatures>({ type: "features", project, blobs: engine().blobs(project) }, (f, l) => jobRef?.update(f, l));
  jobRef = startJob("Analyzing audio", handle.cancel);
  try {
    const data = await handle.promise;
    useEditor.setState({ features: { data, version: editVersion } });
    return data;
  } catch (e) {
    if ((e as Error).message !== "cancelled") toast(`Analysis failed: ${(e as Error).message}`, "error");
    return undefined;
  } finally {
    jobRef.done();
  }
}

export async function analyzeForCleanup(params: CleanupParams = DEFAULT_CLEANUP) {
  const f = await ensureFeatures();
  if (!f) return;
  const dets: Detection[] = [];
  if (params.silence.enabled) dets.push(...detectSilences(f, params.silence));
  if (params.breath.enabled) dets.push(...detectBreaths(f, params.breath));
  if (params.bump.enabled) dets.push(...detectBumps(f, params.bump));
  if (params.fillers.enabled) dets.push(...detectFillers(params.fillers.padSeconds));
  dets.sort((a, b) => a.start - b.start);
  useEditor.setState({ detections: dets, detectionsVersion: S().editVersion, panel: "cleanup" });
}

export function detectFillers(padSeconds: number): Detection[] {
  const { project, transcripts } = S();
  if (!project) return [];
  const pad = Math.round(padSeconds * project.sampleRate);
  const out: Detection[] = [];
  for (const track of project.tracks) {
    for (const tr of Object.values(transcripts)) {
      if (!track.clips.some((c) => c.sourceId === tr.sourceId && c.channels.join(",") === tr.channels.join(","))) continue;
      for (const w of tr.words) {
        if (!isFillerWord(w.text)) continue;
        for (const r of sourceRangeToTimeline(track, tr.sourceId, w.start, w.end)) {
          out.push({
            id: uid("fil"),
            kind: "filler",
            start: Math.max(0, r.start - pad),
            end: r.end + pad,
            trackIds: [],
            action: "cut",
            enabled: true,
            label: `Filler “${w.text.trim()}”`,
          });
        }
      }
    }
  }
  return out;
}

export function applyDetections(list: Detection[]) {
  const enabled = list.filter((d) => d.enabled);
  if (!enabled.length) return;
  const { editVersion, detectionsVersion } = S();
  if (editVersion !== detectionsVersion) {
    toast("The timeline changed since analysis — re-run the analysis first.", "error");
    return;
  }
  commit(`Clean up (${enabled.length} edits)`, (p0) => {
    let p = p0;
    for (const d of enabled) {
      if (d.action === "duck" || d.action === "mute") {
        const db = d.kind === "breath" ? -15 : -20;
        p = addGainRegion(p, d.trackIds, d.start, d.end, d.action, { gainDb: db, rampSeconds: 0.015, reason: d.label });
      }
    }
    const cuts = enabled
      .filter((d) => d.action === "cut" || d.action === "shorten")
      .map((d) => (d.action === "shorten" ? { start: d.cutStart!, end: d.cutEnd! } : { start: d.start, end: d.end }));
    if (cuts.length) p = rippleDeleteMany(p, cuts, []);
    return p;
  });
  const removed = enabled
    .filter((d) => d.action === "cut" || d.action === "shorten")
    .reduce((a, d) => a + (d.action === "shorten" ? d.cutEnd! - d.cutStart! : d.end - d.start), 0);
  useEditor.setState({ detections: S().detections.filter((d) => !enabled.includes(d)) });
  toast(`Applied ${enabled.length} edits${removed ? `, removed ${(removed / sr()).toFixed(1)} s` : ""}.`, "success");
}

export function clearRegionsInSelection() {
  if (!needRange()) return;
  const { selection } = S();
  commit("Clear gain changes", (p) => clearGainRegions(p, targetTracks(), selection.start, selection.end), { timeline: false });
}

/* ------------------------------------------------ mastering & export ------------------------------------------------ */

export async function runPodcastMaster(options: MasterOptions): Promise<MasterResult | undefined> {
  const { project } = S();
  if (!project) return;
  let jobRef: ReturnType<typeof startJob> | undefined;
  const handle = runJob<MasterResult>(
    { type: "master", project, blobs: engine().blobs(project), options },
    (f, label) => jobRef?.update(f, label),
  );
  jobRef = startJob("Podcast Master", handle.cancel);
  try {
    const res = await handle.promise;
    commit(
      "Podcast Master",
      (p: Project) => ({
        ...p,
        master: res.master,
        tracks: p.tracks.map((t) => {
          const r = res.tracks.find((x) => x.id === t.id);
          return r ? { ...t, fx: r.fx, gainDb: r.gainDb } : t;
        }),
      }),
      { timeline: false },
    );
    toast(
      `Loudness ${fmtLufs(res.before.integrated)} → ${fmtLufs(res.after.integrated)} LUFS, peak ${res.after.samplePeakDb.toFixed(1)} dBFS`,
      "success",
    );
    return res;
  } catch (e) {
    if ((e as Error).message !== "cancelled") toast(`Podcast Master failed: ${(e as Error).message}`, "error");
  } finally {
    jobRef.done();
  }
}

export const fmtLufs = (v: number) => (Number.isFinite(v) ? v.toFixed(1) : "−∞");

export async function measureLoudness() {
  const { project } = S();
  if (!project) return;
  let jobRef: ReturnType<typeof startJob> | undefined;
  const handle = runJob<{ integrated: number; range: number; samplePeakDb: number }>(
    { type: "measure", project, blobs: engine().blobs(project) },
    (f, label) => jobRef?.update(f, label),
  );
  jobRef = startJob("Measuring loudness", handle.cancel);
  try {
    const r = await handle.promise;
    commit("Measure loudness", (p) => ({ ...p, master: { ...p.master, measuredLufs: r.integrated } }), { timeline: false });
    toast(`Integrated ${fmtLufs(r.integrated)} LUFS · LRA ${r.range.toFixed(1)} LU · peak ${r.samplePeakDb.toFixed(1)} dBFS`, "success");
  } catch (e) {
    if ((e as Error).message !== "cancelled") toast(`Measurement failed: ${(e as Error).message}`, "error");
  } finally {
    jobRef.done();
  }
}

export async function exportAudio(options: ExportOptions, fileName: string) {
  const { project } = S();
  if (!project) return;
  let jobRef: ReturnType<typeof startJob> | undefined;
  const handle = runJob<Blob>({ type: "export", project, blobs: engine().blobs(project), options }, (f, label) => jobRef?.update(f, label));
  jobRef = startJob("Exporting", handle.cancel);
  try {
    const blob = await handle.promise;
    downloadBlob(blob, fileName);
    toast(`Exported ${fileName} (${(blob.size / 1024 / 1024).toFixed(1)} MB)`, "success");
  } catch (e) {
    if ((e as Error).message !== "cancelled") toast(`Export failed: ${(e as Error).message}`, "error");
  } finally {
    jobRef.done();
  }
}

export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function exportMarkers(format: "audacity" | "csv" | "youtube") {
  const { project } = S();
  if (!project) return;
  const rate = project.sampleRate;
  let text = "";
  if (format === "audacity") {
    text = project.markers.map((m) => `${(m.time / rate).toFixed(6)}\t${(m.time / rate).toFixed(6)}\t${m.label}`).join("\n");
  } else if (format === "csv") {
    text = "time_seconds,timecode,label\n" + project.markers.map((m) => `${(m.time / rate).toFixed(3)},${fmtClock(m.time / rate)},"${m.label.replace(/"/g, '""')}"`).join("\n");
  } else {
    text = project.markers.map((m) => `${fmtClock(m.time / rate, false)} ${m.label}`).join("\n");
  }
  downloadBlob(new Blob([text], { type: "text/plain" }), `${project.name}-markers.${format === "csv" ? "csv" : "txt"}`);
}

/** Import an Audacity label file (start\tend\tlabel per line). */
export async function importLabelFile(file: File) {
  const text = await file.text();
  const rate = sr();
  const rows = text.split(/\r?\n/).map((l) => l.split("\t")).filter((r) => r.length >= 3 && !Number.isNaN(Number(r[0])));
  if (!rows.length) return toast("No labels found in that file.", "error");
  commit("Import labels", (p) => {
    let out = p;
    for (const r of rows) out = addMarker(out, Number(r[0]) * rate, r[2], "user");
    return out;
  }, { timeline: false });
  toast(`Imported ${rows.length} labels.`, "success");
}

export function fmtClock(seconds: number, ms = true): string {
  const s = Math.max(0, seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const base = `${h > 0 ? `${h}:` : ""}${h > 0 ? String(m).padStart(2, "0") : m}:${String(sec).padStart(2, "0")}`;
  return ms ? `${base}.${String(Math.floor((s % 1) * 1000)).padStart(3, "0")}` : base;
}

/* ------------------------------------------------ transcription ------------------------------------------------ */

export async function transcribeTracks(opts: { trackIds?: string[]; providerId: string; model: string; language?: string; force?: boolean }) {
  const { project } = S();
  if (!project) return;
  const provider = PROVIDERS.find((p) => p.id === opts.providerId);
  if (!provider?.available) return toast("That transcription provider is not available.", "error");
  const tracks = project.tracks.filter((t) => !opts.trackIds?.length || opts.trackIds.includes(t.id));
  const todo = new Map<string, { sourceId: string; channels: number[]; trackName: string }>();
  for (const t of tracks) {
    for (const c of t.clips) {
      const key = transcriptKey(c.sourceId, c.channels);
      if (!opts.force && S().transcripts[key]) continue;
      if (!todo.has(key)) todo.set(key, { sourceId: c.sourceId, channels: c.channels, trackName: t.name });
    }
  }
  if (!todo.size) return toast("Those tracks are already transcribed.");
  const storage = await getStorage();
  let i = 0;
  for (const [key, item] of todo) {
    const meta = project.sources.find((s) => s.id === item.sourceId);
    const src = engine().get(item.sourceId);
    if (!meta || !src) continue;
    let jobRef: ReturnType<typeof startJob> | undefined;
    const prefix = todo.size > 1 ? `[${i + 1}/${todo.size}] ${item.trackName}: ` : "";
    const handle = provider.transcribe({ meta, blob: src.blob, channels: item.channels, language: opts.language }, opts.model, (f, label) => {
      if (f < 0) toast(label ?? "");
      else jobRef?.update(f, prefix + (label ?? "Transcribing"));
    });
    jobRef = startJob(`${prefix}Loading speech model`, handle.cancel);
    try {
      const words = await handle.promise;
      const t: Transcript = {
        key, projectId: project.id, sourceId: item.sourceId, channels: item.channels, words,
        provider: provider.id, model: opts.model, createdAt: Date.now(),
      };
      await storage.saveTranscript(t);
      useEditor.setState({ transcripts: { ...S().transcripts, [key]: t } });
    } catch (e) {
      if ((e as Error).message !== "cancelled") toast(`Transcription failed: ${(e as Error).message}`, "error");
      return;
    } finally {
      jobRef.done();
    }
    i++;
  }
  toast("Transcription finished.", "success");
}

export function deleteTimelineRanges(ranges: { start: number; end: number }[], label: string) {
  if (!ranges.length) return;
  commit(label, (p) => rippleDeleteMany(p, ranges, []));
}
