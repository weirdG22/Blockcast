"use client";
/**
 * Everything the UI and keyboard can trigger. Components call these; these call the store/engine.
 */
import {
  DEFAULT_BREATH, DEFAULT_BUMP, DEFAULT_SILENCE,
  detectBreaths, detectBumps, detectSilences, fitFiller, isFillerWord, levelStats,
  type BreathParams, type BumpParams, type Detection, type SilenceParams,
} from "@/lib/analysis/detect";
import type { TimelineFeatures } from "@/lib/analysis/features";
import { DEFAULT_BLEED, detectBleed, duplicatePhrases, isOwnSpeech, speakerActivity, transcribeQuiet, type BleedParams, type MicWords, type SpeakerMap } from "@/lib/analysis/speakers";
import { cleanWords } from "@/lib/transcription/clean";
import type { QuietRange } from "@/lib/audio/quiet";
import type { MasterOptions, MasterResult } from "@/lib/analysis/loudness";
import type { ExportOptions } from "@/lib/audio/export";
import { getEngine } from "@/lib/engine";
import { defaultChannelGroups, pickAudioFiles, readAudioFile, type AudioInput, type ChannelGroup, type ImportedFile } from "@/lib/import";
import { AUDIO_EXT } from "@/lib/media/resolve";
import { runJob } from "@/lib/jobs";
import type { ActionId } from "@/lib/keymap";
import { newProject, newTrack, uid } from "@/lib/project/defaults";
import {
  addGainRegion, addMarker, copyRange, paste, projectLength, rippleDelete, rippleDeleteMany,
  sourceRangeToTimeline, splitAt, splitDelete, timelineRangeToSource, trimToRange, clearGainRegions,
} from "@/lib/project/ops";
import type { Marker, Project, Track, Transcript } from "@/lib/project/types";
import { PROVIDERS } from "@/lib/transcription/providers";
import { transcriptKey } from "@/lib/transcription/timeline";
import { getCache } from "@/lib/storage/local";
import { desktop, openDesktopExportSink } from "@/lib/desktop";
import { closeDocument, newDocument, openProjectFolder, saveNow, saveToFolder, saveTranscripts } from "./document";
import {
  commit, ensureVisible, fitProject, fitProjectAfterLayout, redo, setCursor, setSelection, startJob,
  toast, undo, useEditor, zoom, zoomToRange,
} from "./store";

const S = () => useEditor.getState();
const engine = () => getEngine();

/** The project as workers should see it: source layouts as found on this machine. */
function jobProject(): Project {
  const p = S().project!;
  return { ...p, sources: engine().effectiveMeta(p) };
}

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
    case "save": return void saveNow();
    case "saveAs": return void saveToFolder({ asCopy: S().doc?.kind !== "browser", nameSuffix: "" });
    case "newProject": return void newDocument(newProject("Untitled episode"));
    case "openProject": return void openProjectFolder();
    case "closeProject": return void closeDocument();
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

/** Import… : a picker that returns persistent file references where supported, else a plain file input. */
export async function openFilePicker() {
  try {
    const picked = await pickAudioFiles(true);
    if (picked === undefined) return filePickerHandler?.();
    if (picked.length) await importFiles(picked);
  } catch (e) {
    toast(`Could not open files: ${(e as Error).message}`, "error");
  }
}

let importResolver: ((groups: Record<string, ChannelGroup[]> | null) => void) | undefined;
export function resolveImportDialog(groups: Record<string, ChannelGroup[]> | null) {
  useEditor.setState({ dialog: null, pendingImport: undefined });
  importResolver?.(groups);
  importResolver = undefined;
}

export async function importFiles(inputs: AudioInput[]) {
  const audio = inputs.filter((i) => AUDIO_EXT.test(i.name) || !!i.file?.type.startsWith("audio/"));
  if (!audio.length) return toast("No audio files found.", "error");
  let project = S().project;
  let createdProject = false;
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
      await newDocument(project);
      createdProject = true;
    } else if (!project.sources.length && project.sampleRate !== imported[0].meta.sampleRate) {
      commit("Set sample rate", (p) => ({ ...p, sampleRate: imported[0].meta.sampleRate }), { timeline: false });
    }
    const peakDb: Record<string, number[]> = {};
    for (let i = 0; i < imported.length; i++) {
      const f = imported[i];
      engine().registerSource(f.meta, f.handle);
      const cp = await engine().ensurePeaks(f.meta, (x) => job.update((i + x) / imported.length, `Building waveform: ${f.name}`));
      if (cp) peakDb[f.meta.id] = cp.map((v) => (v > 0 ? 20 * Math.log10(v) : -120));
    }
    job.done();

    let groups: Record<string, ChannelGroup[]> = {};
    if (imported.some((f) => f.meta.channels > 2)) {
      useEditor.setState({ dialog: "import", pendingImport: { files: imported, channelPeakDb: peakDb } });
      const res = await new Promise<Record<string, ChannelGroup[]> | null>((r) => (importResolver = r));
      if (!res) {
        for (const f of imported) engine().unregister(f.meta.id);
        // Do not leave behind an empty project that was only created for this import.
        const cur = S().project;
        if (createdProject && cur && !cur.tracks.length) {
          await closeDocument();
          await (await getCache()).deleteBrowserProject(cur.id);
        }
        return;
      }
      groups = res;
    } else {
      for (const f of imported) groups[f.meta.id] = defaultChannelGroups(f, peakDb[f.meta.id]);
    }
    finalizeImport(imported, groups, peakDb);
    await rememberSources(S().project!.id, imported);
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

/**
 * Remember where each file lives on this machine. Audio is referenced, not copied; only browsers that
 * cannot keep a reference to a file (Firefox/Safari) get a private copy so the project survives a reload.
 */
async function rememberSources(projectId: string, imported: ImportedFile[]) {
  const cache = await getCache();
  const needCopy = imported.filter((f) => !f.location && f.meta.original?.direct !== false);
  for (const f of imported) if (f.location) await cache.setMedia(projectId, f.meta.id, f.location);
  if (!needCopy.length) return;
  const job = startJob("Keeping a copy of the audio in this browser");
  try {
    for (let i = 0; i < needCopy.length; i++) {
      const f = needCopy[i];
      const name = `${f.meta.id}.wav`;
      if (f.handle.kind !== "blob") continue;
      await cache.putFile("sources", name, f.handle.blob, (x) => job.update((i + x) / needCopy.length));
      await cache.setMedia(projectId, f.meta.id, { kind: "opfs", dir: "sources", name });
      const stored = await cache.getFile("sources", name);
      if (stored) engine().registerSource(f.meta, { kind: "blob", blob: stored });
    }
  } catch (e) {
    toast(`Could not keep a copy of the audio: ${e instanceof Error ? e.message : e}`, "error");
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
  /** Multitrack only, off by default: gently turn each mic down while someone else talks. */
  bleed: BleedParams & { enabled: boolean };
}

export const DEFAULT_CLEANUP: CleanupParams = {
  silence: { ...DEFAULT_SILENCE, enabled: true },
  breath: { ...DEFAULT_BREATH, enabled: true },
  bump: { ...DEFAULT_BUMP, enabled: true },
  fillers: { enabled: true, padSeconds: 0.03 },
  bleed: { ...DEFAULT_BLEED, enabled: false },
};

/** The clean-up detectors for these parameters, on already-computed features. */
export function runDetectors(f: TimelineFeatures, params: CleanupParams): Detection[] {
  const dets: Detection[] = [];
  if (params.silence.enabled) dets.push(...detectSilences(f, params.silence));
  if (params.breath.enabled) dets.push(...detectBreaths(f, params.breath));
  if (params.bump.enabled) dets.push(...detectBumps(f, params.bump));
  const map = f.tracks.length > 1 && (params.fillers.enabled || params.bleed.enabled) ? speakerActivity(f) : undefined;
  if (params.fillers.enabled) dets.push(...detectFillers(params.fillers.padSeconds, f, map));
  if (params.bleed.enabled && map) {
    const names = Object.fromEntries((S().project?.tracks ?? []).map((t) => [t.id, t.name]));
    dets.push(...detectBleed(map, names, params.bleed));
  }
  return dets.sort((a, b) => a.start - b.start);
}

export async function ensureFeatures(label = "Analyzing audio"): Promise<TimelineFeatures | undefined> {
  const { project, features, editVersion } = S();
  if (!project) return;
  if (features && features.version === editVersion) return features.data;
  let jobRef: ReturnType<typeof startJob> | undefined;
  const handle = runJob<TimelineFeatures>({ type: "features", project: jobProject(), media: engine().handles(project) }, (f, l) => jobRef?.update(f, l));
  jobRef = startJob(label, handle.cancel);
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
  const dets = runDetectors(f, params);
  useEditor.setState({ detections: dets, detectionsVersion: S().editVersion, panel: "cleanup" });
}

/**
 * Filler words from the transcripts. With analysis features, each one is fitted to the sound on the speaker's mic
 * (transcript timing for fillers is loose): fillers with a clear gap on both sides are cut, ones running straight into
 * the next word are listed but left off for review, and ones with no sound on that mic (mistimed words) are skipped.
 * When someone else is talking at the same moment, the filler is muted on its own mic instead of cut, since a cut
 * would take the same slice out of the other person's speech.
 */
export function detectFillers(padSeconds: number, f?: TimelineFeatures, map?: SpeakerMap): Detection[] {
  const { project, transcripts } = S();
  if (!project) return [];
  const sr = project.sampleRate;
  const pad = Math.round(padSeconds * sr);
  // Every track's spoken words on the timeline, to see who else is talking during a filler.
  const words = project.tracks.map((track) =>
    Object.values(transcripts)
      .filter((tr) => track.clips.some((c) => c.sourceId === tr.sourceId && c.channels.join(",") === tr.channels.join(",")))
      .flatMap((tr) =>
        cleanWords(tr.words, sr)
          .filter((w) => !w.bleed && /[a-z0-9]/i.test(w.text))
          .flatMap((w) => sourceRangeToTimeline(track, tr.sourceId, w.start, w.end).map((r) => ({ ...r, text: w.text }))),
      ),
  );
  const minOverlap = Math.round(0.03 * sr);
  const out: Detection[] = [];
  project.tracks.forEach((track, ti) => {
    const feat = f?.tracks.find((t) => t.trackId === track.id);
    const levels = feat ? levelStats(feat.rmsDb) : undefined;
    const me = map ? map.trackIds.indexOf(track.id) : -1;
    const own = [...words[ti]].sort((x, y) => x.start - y.start);
    own.forEach((w, wi) => {
      if (!isFillerWord(w.text)) return;
      const name = w.text.trim().replace(/[,.!?]+$/, "");
      if (!feat || !levels || !f) {
        out.push({ id: uid("fil"), kind: "filler", start: Math.max(0, w.start - pad), end: w.end + pad, trackIds: [], action: "cut", enabled: true, label: `Filler “${name}”` });
        return;
      }
      const fit = fitFiller(feat.rmsDb, levels, f.hop, f.sampleRate, w.start, w.end, {
        notBefore: own[wi - 1]?.end ?? 0,
        notAfter: own[wi + 1]?.start ?? Infinity,
      });
      if (!fit.audible) return;
      // Someone else talking here: per the speaker map, or a word of theirs in the transcript (the map can take a
      // quiet reply under a loud filler for bleed).
      let talkOver = words.some((ws, k) => k !== ti && ws.some((o) => Math.min(fit.end, o.end) - Math.max(fit.start, o.start) >= minOverlap));
      if (!talkOver && map && me >= 0) {
        const a = Math.floor(fit.start / map.hop);
        const b = Math.ceil(fit.end / map.hop);
        talkOver = map.own.some((own, k) => {
          if (k === me) return false;
          let n = 0;
          for (let i = a; i < b && i < own.length; i++) n += own[i];
          return n >= 3;
        });
      }
      out.push({
        id: uid("fil"),
        kind: "filler",
        start: fit.start,
        end: fit.end,
        trackIds: talkOver ? [track.id] : [],
        action: talkOver ? "mute" : "cut",
        rampSeconds: talkOver ? 0.01 : undefined,
        enabled: fit.clean,
        label: `Filler “${name}”${talkOver ? " (muted: someone else is talking)" : ""}${fit.clean ? "" : " (runs into a word: check)"}`,
      });
    });
  });
  return out.sort((x, y) => x.start - y.start);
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
        const db = d.gainDb ?? (d.kind === "breath" ? -15 : -20);
        p = addGainRegion(p, d.trackIds, d.start, d.end, d.action, { gainDb: db, rampSeconds: d.rampSeconds ?? 0.015, reason: d.label });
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
    { type: "master", project: jobProject(), media: engine().handles(project), options },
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
    { type: "measure", project: jobProject(), media: engine().handles(project) },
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

export async function exportAudio(options: ExportOptions, fileName: string, destination?: string) {
  const { project } = S();
  if (!project) return;
  if (S().missingMedia.length && !confirm(`${S().missingMedia.length} recording(s) are missing and will be silent in the export. Export anyway?`)) return;
  // Desktop: choose the destination first and stream straight to disk.
  let destPath: string | undefined = destination;
  let port: MessagePort | undefined;
  let renderOptions = options;
  let nativeMp3: { wavPath: string } | undefined;
  if (desktop) {
    const ext = options.format;
    destPath ??= await desktop.dialogs.saveFile({
      title: "Export",
      defaultName: fileName,
      filters: [{ name: ext === "mp3" ? "MP3 audio" : "WAV audio", extensions: [ext] }],
    });
    if (!destPath) return;
    if (ext === "mp3" && (await desktop.tools.ffmpeg.available().catch(() => false))) {
      // Render a temporary WAV, then let native ffmpeg/LAME encode it (several times faster than in-app MP3).
      nativeMp3 = { wavPath: desktop.fs.join(desktop.fs.dirname(destPath), `.${desktop.fs.basename(destPath)}.render.wav`) };
      renderOptions = { ...options, format: "wav", bitsPerSample: 24, float: false, includeMarkers: false };
      port = openDesktopExportSink(nativeMp3.wavPath);
    } else {
      port = openDesktopExportSink(destPath);
    }
  }
  let jobRef: ReturnType<typeof startJob> | undefined;
  const handle = runJob<Blob>(
    { type: "export", project: jobProject(), media: engine().handles(project), options: renderOptions, port },
    (f, label) => jobRef?.update(nativeMp3 ? f * 0.6 : f, nativeMp3 ? "Rendering" : label),
  );
  jobRef = startJob("Exporting", handle.cancel);
  try {
    const blob = await handle.promise;
    if (desktop && destPath && nativeMp3) {
      const job = jobRef;
      const off = desktop.tools.ffmpeg.onProgress((f) => job.update(0.6 + f * 0.4, "Encoding MP3"));
      try {
        const sr = project.sampleRate;
        const start = options.range?.start ?? 0;
        const end = options.range?.end ?? projectLength(project);
        const markers = options.includeMarkers ? project.markers.filter((m) => m.time >= start && m.time < end) : [];
        const res = await desktop.tools.ffmpeg.encodeMp3({
          wavPath: nativeMp3.wavPath,
          outPath: destPath,
          kbps: options.mp3Kbps,
          tags: options.tags ?? {},
          durationSec: (end - start) / sr,
          chapters: markers.map((m, i) => ({
            startMs: ((m.time - start) / sr) * 1000,
            endMs: (((i + 1 < markers.length ? markers[i + 1].time : end) - start) / sr) * 1000,
            title: m.label,
          })),
        });
        if ("error" in res) throw new Error(res.error);
      } finally {
        off();
      }
    }
    if (desktop && destPath) {
      const st = await desktop.fs.stat(destPath);
      toast(`Exported ${desktop.fs.basename(destPath)}${st ? ` (${(st.size / 1024 / 1024).toFixed(1)} MB)` : ""}`, "success");
      if (!destination) void desktop.fs.reveal(destPath);
    } else {
      downloadBlob(blob, fileName);
      toast(`Exported ${fileName} (${(blob.size / 1024 / 1024).toFixed(1)} MB)`, "success");
    }
  } catch (e) {
    if ((e as Error).message !== "cancelled") toast(`Export failed: ${(e as Error).message}`, "error");
    if (desktop && nativeMp3) void desktop.fs.remove(nativeMp3.wavPath);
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
  // Multitrack: each mic is silenced while someone else is clearly talking, so Whisper only hears its own
  // speaker (overlapping talk is left alone). Needs the who's-talking analysis first.
  const map = project.tracks.filter((t) => t.clips.length).length > 1 ? await speakerMap() : undefined;
  let i = 0;
  for (const [key, item] of todo) {
    const src = engine().get(item.sourceId);
    if (!src) {
      toast(`Skipped ${item.trackName}: its audio is not available on this machine.`, "error");
      continue;
    }
    let jobRef: ReturnType<typeof startJob> | undefined;
    const prefix = todo.size > 1 ? `[${i + 1}/${todo.size}] ${item.trackName}: ` : "";
    const quiet = map ? quietForTranscript(project, map, key, item.sourceId) : undefined;
    const handle = provider.transcribe({ meta: src.meta, media: src.handle, channels: item.channels, language: opts.language, quiet }, opts.model, (f, label) => {
      if (f < 0) toast(label ?? "");
      else jobRef?.update(f, prefix + (label ?? "Transcribing"));
    });
    jobRef = startJob(`${prefix}Loading speech model`, handle.cancel);
    try {
      const words = await handle.promise;
      const t: Transcript = {
        key, projectId: project.id, sourceId: item.sourceId, channels: item.channels, words,
        provider: provider.id, model: opts.model, createdAt: Date.now(), ...(quiet ? { separated: true } : {}),
      };
      useEditor.setState({ transcripts: { ...S().transcripts, [key]: t } });
      await saveTranscripts();
    } catch (e) {
      if ((e as Error).message !== "cancelled") toast(`Transcription failed: ${(e as Error).message}`, "error");
      return;
    } finally {
      jobRef.done();
    }
    i++;
  }
  const hidden = await markMicBleed({ quiet: true });
  toast(`Transcription finished.${hidden ? ` Hid ${hidden} words that a mic only picked up from someone else.` : ""}`, "success");
}

/** Source-frame ranges of one transcript's audio where someone else is clearly talking (sorted, merged). */
function quietForTranscript(project: Project, map: SpeakerMap, key: string, sourceId: string): QuietRange[] {
  const out: { start: number; end: number }[] = [];
  for (const track of project.tracks) {
    if (!map.trackIds.includes(track.id) || !track.clips.some((c) => transcriptKey(c.sourceId, c.channels) === key)) continue;
    for (const r of transcribeQuiet(map, track.id)) {
      for (const s of timelineRangeToSource(track, r.start, r.end)) if (s.sourceId === sourceId) out.push({ start: s.start, end: s.end });
    }
  }
  out.sort((a, b) => a.start - b.start);
  const merged: QuietRange[] = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last[1]) merged[merged.length - 1] = [last[0], Math.max(last[1], r.end)];
    else merged.push([r.start, r.end]);
  }
  return merged;
}

/** Who's talking, for the current timeline (cached with the clean-up analysis). */
export async function speakerMap(): Promise<SpeakerMap | undefined> {
  const f = await ensureFeatures("Checking who's talking on each mic");
  return f ? speakerActivity(f) : undefined;
}

/**
 * Multitrack: flag transcript words that a mic only heard from another person's mic, so each word
 * shows once, under the person who said it. Words where people talk over each other are kept on both.
 * Returns how many words are now hidden.
 */
export async function markMicBleed(opts: { quiet?: boolean } = {}): Promise<number> {
  const { project } = S();
  if (!project || project.tracks.filter((t) => t.clips.length).length < 2 || !Object.keys(S().transcripts).length) return 0;
  const map = await speakerMap();
  if (!map || map.trackIds.length < 2) {
    if (!opts.quiet) toast("Needs two or more audible tracks (check mute/solo).", "error");
    return 0;
  }
  const next = { ...S().transcripts };
  const mics: (MicWords & { key: string; idx: number[] })[] = [];
  for (const [key, tr] of Object.entries(next)) {
    const track = project.tracks.find((t) => map.trackIds.includes(t.id) && t.clips.some((c) => transcriptKey(c.sourceId, c.channels) === key));
    if (!track) continue;
    // Transcribed with the other people's talk left out: no per-word check (word times can be a little
    // off, which would make it hide real words). Only the duplicate-phrase check below applies.
    if (!tr.separated) {
      const words = tr.words.map((w) => {
        const ranges = sourceRangeToTimeline(track, tr.sourceId, w.start, w.end);
        // Words whose audio was cut can't be checked: keep their previous verdict.
        const bleed = ranges.length ? !isOwnSpeech(map, track.id, ranges) : !!w.bleed;
        return bleed === !!w.bleed ? w : { ...w, bleed: bleed || undefined };
      });
      next[key] = { ...tr, words };
    }
    // What's still shown, on the timeline, for the duplicate check.
    const shown: { text: string; start: number; end: number; idx: number }[] = [];
    for (const w of cleanWords(next[key].words.map((x, idx) => ({ ...x, idx })), project.sampleRate)) {
      if (w.bleed) continue;
      const ranges = sourceRangeToTimeline(track, tr.sourceId, w.start, w.end);
      if (ranges.length) shown.push({ text: w.text, start: ranges[0].start, end: ranges[ranges.length - 1].end, idx: w.idx });
    }
    shown.sort((a, b) => a.start - b.start); // rearranged clips can put words out of order
    mics.push({ trackId: track.id, words: shown, key, idx: shown.map((w) => w.idx) });
  }
  // The same phrase on two mics at once: hide the copy on the mic that only heard it.
  const dupes = duplicatePhrases(map, mics);
  for (const [m, w] of dupes) {
    const { key, idx } = mics[m];
    const words = next[key].words === S().transcripts[key]?.words ? [...next[key].words] : next[key].words;
    words[idx[w]] = { ...words[idx[w]], bleed: true };
    next[key] = { ...next[key], words };
  }
  let hidden = 0;
  for (const tr of Object.values(next)) for (const w of tr.words) if (w.bleed) hidden++;
  useEditor.setState({ transcripts: next });
  await saveTranscripts();
  if (!opts.quiet) toast(`Checked who's talking: ${hidden} words hidden as mic bleed.`, "success");
  return hidden;
}

export function deleteTimelineRanges(ranges: { start: number; end: number }[], label: string) {
  if (!ranges.length) return;
  commit(label, (p) => rippleDeleteMany(p, ranges, []));
}
