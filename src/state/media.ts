"use client";
/**
 * Actions behind the "Locate audio files" dialog.
 */
import { desktop } from "@/lib/desktop";
import { getEngine } from "@/lib/engine";
import type { AudioInput } from "@/lib/import";
import { locateSource, requestAccess, searchFolder, type LocateInput, type ResolvedMedia } from "@/lib/media/resolve";
import type { SourceMeta } from "@/lib/project/types";
import { getCache } from "@/lib/storage/local";
import { attachMedia } from "./document";
import { toast, useEditor } from "./store";

const S = () => useEditor.getState();

function markFound(found: Map<string, ResolvedMedia>) {
  const project = S().project;
  if (!project || !found.size) return;
  const engine = getEngine();
  for (const [id, media] of found) {
    const meta = project.sources.find((s) => s.id === id);
    if (!meta) continue;
    engine.registerSource(meta, media.handle, media.layout);
    void engine.ensurePeaks(meta).catch(() => undefined);
  }
  const missing = S().missingMedia.filter((m) => !found.has(m.meta.id));
  useEditor.setState({ missingMedia: missing });
  // Re-render playback with the newly available audio.
  getEngine().player.setProject(project, true);
}

async function tryLocate(meta: SourceMeta, input: LocateInput): Promise<boolean> {
  const project = S().project!;
  let r = await locateSource(project, meta, input);
  if (!r.ok && r.canForce) {
    if (!confirm(`${input.file?.name ?? input.path ?? "This file"}:\n${r.reason}\n\nUse it anyway?`)) return false;
    r = await locateSource(project, meta, input, true);
  }
  if (!r.ok) {
    toast(`${meta.original?.name ?? meta.originalName}: ${r.reason}`, "error");
    return false;
  }
  if (r.warning) toast(`${meta.original?.name ?? meta.originalName}: ${r.warning}`);
  markFound(new Map([[meta.id, r.media]]));
  return true;
}

/** "Locate…" for one source. */
export async function locateOne(meta: SourceMeta) {
  try {
    if (desktop) {
      const [path] = await desktop.dialogs.openAudioFiles({ title: `Locate ${meta.original?.name ?? meta.originalName}`, multi: false });
      if (path) await tryLocate(meta, { path });
      return;
    }
    const w = window as Window & { showOpenFilePicker?(o: unknown): Promise<FileSystemFileHandle[]> };
    if (w.showOpenFilePicker) {
      const [handle] = await w.showOpenFilePicker({ multiple: false, id: "locate-audio" });
      if (handle) await tryLocate(meta, { handle, file: await handle.getFile() });
      return;
    }
    // Fallback: plain file input (the file gets copied into browser storage).
    const file = await new Promise<File | undefined>((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "audio/*,.wav,.mp3,.m4a,.flac";
      input.onchange = () => resolve(input.files?.[0]);
      input.click();
    });
    if (file) await tryLocate(meta, { file });
  } catch (e) {
    if ((e as { name?: string }).name !== "AbortError") toast(`Could not open the file: ${(e as Error).message}`, "error");
  }
}

/** "Search a folder…": scan a folder for every missing file; optionally remember it for next time. */
export async function searchForMissing(remember: boolean) {
  const project = S().project;
  if (!project) return;
  const missing = S().missingMedia.map((m) => m.meta);
  try {
    let folder: { handle?: FileSystemDirectoryHandle; path?: string; label: string } | undefined;
    if (desktop) {
      const path = await desktop.dialogs.chooseFolder("Choose a folder that contains the recordings");
      if (path) folder = { path, label: desktop.fs.basename(path) };
    } else {
      const w = window as Window & { showDirectoryPicker?(o: unknown): Promise<FileSystemDirectoryHandle> };
      if (!w.showDirectoryPicker) {
        toast("Folder search needs Chrome or Edge (or the desktop app). Use Locate… for each file instead.", "error");
        return;
      }
      const handle = await w.showDirectoryPicker({ id: "search-audio", mode: "read" });
      folder = { handle, label: handle.name };
    }
    if (!folder) return;
    const found = await searchFolder(project, folder, missing, { prompt: true });
    markFound(found);
    if (remember) await (await getCache()).addSearchFolder(folder);
    const left = S().missingMedia.length;
    toast(
      found.size ? `Found ${found.size} file${found.size === 1 ? "" : "s"} in ${folder.label}.${left ? ` ${left} still missing.` : ""}` : `No matching recordings in ${folder.label}.`,
      found.size ? "success" : "error",
    );
  } catch (e) {
    if ((e as { name?: string }).name !== "AbortError") toast(`Search failed: ${(e as Error).message}`, "error");
  }
}

/** Browser only: re-grant access to remembered files/folders (needs a click). */
export async function allowAccess() {
  const project = S().project;
  if (!project) return;
  await requestAccess(S().missingMedia);
  await attachMedia(project, true);
}

/** Files dropped onto the Locate dialog: match them to missing sources by name, then size. */
export async function locateDropped(inputs: AudioInput[]) {
  const missing = S().missingMedia.map((m) => m.meta);
  let matched = 0;
  for (const input of inputs) {
    const lname = input.file.name.toLowerCase();
    const meta =
      missing.find((m) => (m.original?.name ?? m.originalName).toLowerCase() === lname) ??
      missing.find((m) => m.original && m.original.size === input.file.size);
    if (!meta) continue;
    if (await tryLocate(meta, input)) {
      matched++;
      missing.splice(missing.indexOf(meta), 1);
    }
  }
  if (!matched) toast("None of those files match the missing recordings.", "error");
}

export function openLocateDialog() {
  useEditor.setState({ dialog: "locate" });
}
