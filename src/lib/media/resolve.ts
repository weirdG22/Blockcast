"use client";
/**
 * Finding a project's audio on *this* machine.
 *
 * Projects reference audio by identity (name, size, length, content fingerprint), never by path.
 * Each machine remembers where it found each file (the local media map). Resolution order:
 *   1. the remembered location (file handle / path / browser copy), verified against the identity
 *   2. for MP3/M4A etc.: the decoded cache, so the original isn't even needed
 *   3. a browser-local copy from older versions of the app
 *   4. remembered search folders (scanned by name + size, confirmed by fingerprint)
 * Anything left is shown in the "Locate audio files" dialog.
 */
import { parseWav, type WavInfo } from "@/lib/audio/wav";
import { desktop, type DesktopFileInfo } from "@/lib/desktop";
import type { Project, SourceMeta } from "@/lib/project/types";
import { getCache, type LocalCache, type MediaLocation, type SearchFolder } from "@/lib/storage/local";
import { convertedCacheName, decodeToWav } from "./convert";
import { fingerprint } from "./fingerprint";
import { openReader, readerFromBlob, type MediaHandle, type MediaReader } from "./reader";

export const AUDIO_EXT = /\.(wav|wave|bwf|rf64|mp3|m4a|aac|flac|ogg|opus|webm|aif|aiff)$/i;

/** WAV layout as found on this machine (a re-tagged copy can have a different header size). */
export type Layout = Pick<SourceMeta, "dataOffset" | "blockAlign" | "format" | "bitsPerSample" | "frames">;

export interface ResolvedMedia {
  handle: MediaHandle;
  layout: Layout;
}

export interface MissingSource {
  meta: SourceMeta;
  /** A remembered file exists but the browser needs permission again (click to allow). */
  needsPermission?: FileSystemFileHandle;
  /** Why the remembered file didn't work, if there was one. */
  problem?: string;
}

export interface ResolveResult {
  resolved: Map<string, ResolvedMedia>;
  missing: MissingSource[];
}

export type VerifyResult =
  | { status: "match"; layout: Layout; info?: WavInfo }
  /** Same length/format but different content (e.g. re-exported). Usable if the user confirms. */
  | { status: "similar"; layout: Layout; reason: string }
  | { status: "different"; reason: string };

const fmtDur = (frames: number, sr: number) => {
  const s = Math.round(frames / sr);
  return `${Math.floor(s / 3600) ? `${Math.floor(s / 3600)}:` : ""}${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

function layoutOf(info: WavInfo): Layout {
  return { dataOffset: info.dataOffset, blockAlign: info.blockAlign, format: info.format, bitsPerSample: info.bitsPerSample, frames: info.frames };
}

/* ------------------------------------------------------------------------------------------------ */
/* Verification                                                                                       */
/* ------------------------------------------------------------------------------------------------ */

/** Check that a candidate WAV is the audio this source was built from. */
export async function verifyWav(meta: SourceMeta, reader: MediaReader): Promise<VerifyResult> {
  let info: WavInfo;
  try {
    info = await parseWav(reader);
  } catch {
    return { status: "different", reason: "Not a WAV file." };
  }
  if (info.sampleRate !== meta.sampleRate || info.channels !== meta.channels) {
    return { status: "different", reason: `Format differs (${info.channels} ch / ${info.sampleRate} Hz, expected ${meta.channels} ch / ${meta.sampleRate} Hz).` };
  }
  if (info.frames !== meta.frames) {
    return { status: "different", reason: `Length differs (${fmtDur(info.frames, info.sampleRate)}, expected ${fmtDur(meta.frames, meta.sampleRate)}). Edits would land in the wrong places.` };
  }
  const want = meta.dataFingerprint ?? meta.original?.fingerprint;
  if (want) {
    const fp = await fingerprint(reader, { offset: info.dataOffset, length: info.dataBytes });
    if (fp !== want) return { status: "similar", layout: layoutOf(info), reason: "Same length and format, but the audio content is different (re-exported or processed?)." };
  }
  return { status: "match", layout: layoutOf(info), info };
}

/** For MP3/M4A etc.: the original file is identified by a whole-file fingerprint. */
async function verifyEncoded(meta: SourceMeta, reader: MediaReader): Promise<"match" | "similar"> {
  if (!meta.original) return "similar";
  if (reader.size !== meta.original.size) return "similar";
  return (await fingerprint(reader)) === meta.original.fingerprint ? "match" : "similar";
}

/* ------------------------------------------------------------------------------------------------ */
/* Locations → readable handles                                                                      */
/* ------------------------------------------------------------------------------------------------ */

type Opened = { handle: MediaHandle; reader: MediaReader } | { permission: FileSystemFileHandle } | { error: string };

async function openLocation(loc: MediaLocation, cache: LocalCache, requestPermission: boolean): Promise<Opened> {
  switch (loc.kind) {
    case "opfs": {
      const blob = await cache.getFile(loc.dir, loc.name);
      return blob ? { handle: { kind: "blob", blob }, reader: readerFromBlob(blob) } : { error: "The copy in browser storage is gone." };
    }
    case "handle": {
      const h = loc.handle as FileSystemFileHandle & {
        queryPermission?(o: { mode: string }): Promise<PermissionState>;
        requestPermission?(o: { mode: string }): Promise<PermissionState>;
      };
      let perm: PermissionState = (await h.queryPermission?.({ mode: "read" })) ?? "granted";
      if (perm === "prompt" && requestPermission) perm = (await h.requestPermission?.({ mode: "read" })) ?? "denied";
      if (perm === "prompt") return { permission: loc.handle };
      if (perm !== "granted") return { error: "Access to the file was denied." };
      try {
        const file = await h.getFile();
        return { handle: { kind: "blob", blob: file }, reader: readerFromBlob(file) };
      } catch {
        return { error: "The file was moved or deleted." };
      }
    }
    case "path": {
      if (!desktop) return { error: "This project's audio was located in the desktop app." };
      const reg = await desktop.media.register(loc.path);
      if (!reg) return { error: `Not found at ${loc.path}` };
      const handle: MediaHandle = { kind: "url", url: reg.url, size: reg.size };
      return { handle, reader: openReader(handle) };
    }
  }
}

/** Get (or build) the decoded WAV for an encoded original: desktop ffmpeg cache first, then the browser cache. */
async function convertedFor(
  meta: SourceMeta,
  projectRate: number,
  cache: LocalCache,
  original?: Blob | MediaReader,
  originalPath?: string,
): Promise<ResolvedMedia | undefined> {
  if (!meta.original) return undefined;
  const name = convertedCacheName(meta.original.fingerprint, projectRate);
  const { decodeNative } = await import("@/lib/import");
  const native = await decodeNative({ path: originalPath }, projectRate, name).catch(() => undefined);
  if (native) return { handle: native, layout: layoutOf(await parseWav(openReader(native))) };
  let blob = await cache.getFile("converted", name);
  if (!blob && original) {
    const src = original instanceof Blob ? original : new Blob([await original.read(0, original.size)]);
    await cache.putFile("converted", name, await decodeToWav(src, projectRate));
    blob = await cache.getFile("converted", name);
  }
  if (!blob) return undefined;
  const info = await parseWav(blob);
  return { handle: { kind: "blob", blob }, layout: layoutOf(info) };
}

/* ------------------------------------------------------------------------------------------------ */
/* Resolution                                                                                         */
/* ------------------------------------------------------------------------------------------------ */

export async function resolveProjectMedia(project: Project, opts: { requestPermission?: boolean; searchFolders?: boolean } = {}): Promise<ResolveResult> {
  const cache = await getCache();
  const resolved = new Map<string, ResolvedMedia>();
  const missing: MissingSource[] = [];

  for (const meta of project.sources) {
    const encoded = meta.original && !meta.original.direct;
    const entry = await cache.getMedia(project.id, meta.id);

    // 1) Encoded originals: the decoded cache is enough.
    if (encoded) {
      const conv = await convertedFor(meta, project.sampleRate, cache);
      if (conv) {
        resolved.set(meta.id, conv);
        continue;
      }
    }

    // 2) The remembered location.
    let problem: string | undefined;
    if (entry && !(entry.location.kind === "opfs" && entry.location.dir === "converted")) {
      const opened = await openLocation(entry.location, cache, !!opts.requestPermission);
      if ("permission" in opened) {
        missing.push({ meta, needsPermission: opened.permission });
        continue;
      }
      if ("error" in opened) problem = opened.error;
      else {
        const r = await acceptCandidate(meta, project.sampleRate, opened, cache, false, entry.location.kind === "path" ? entry.location.path : undefined);
        if (r.ok) {
          resolved.set(meta.id, r.media);
          continue;
        }
        problem = r.reason;
      }
    }

    // 3) A browser copy made by an older version of the app.
    const legacy = await cache.getFile("sources", `${meta.id}.wav`);
    if (legacy) {
      try {
        const info = await parseWav(legacy);
        resolved.set(meta.id, { handle: { kind: "blob", blob: legacy }, layout: layoutOf(info) });
        await cache.setMedia(project.id, meta.id, { kind: "opfs", dir: "sources", name: `${meta.id}.wav` });
        continue;
      } catch {
        /* corrupt copy */
      }
    }
    missing.push({ meta, problem });
  }

  // 4) Remembered search folders (only those we can read without prompting).
  if (opts.searchFolders !== false && missing.some((m) => !m.needsPermission)) {
    for (const folder of await cache.listSearchFolders()) {
      const todo = missing.filter((m) => !m.needsPermission);
      if (!todo.length) break;
      const found = await searchFolder(project, folder, todo.map((m) => m.meta), { prompt: false });
      for (const [id, media] of found) {
        resolved.set(id, media);
        const i = missing.findIndex((m) => m.meta.id === id);
        if (i >= 0) missing.splice(i, 1);
      }
    }
  }
  return { resolved, missing };
}

/** Verify an opened candidate for `meta`, build the decoded cache if needed. */
async function acceptCandidate(
  meta: SourceMeta,
  projectRate: number,
  opened: { handle: MediaHandle; reader: MediaReader },
  cache: LocalCache,
  allowSimilar: boolean,
  originalPath?: string,
): Promise<{ ok: true; media: ResolvedMedia; similar?: string } | { ok: false; reason: string; similar?: boolean }> {
  const encoded = meta.original && !meta.original.direct;
  if (encoded) {
    const v = await verifyEncoded(meta, opened.reader);
    if (v === "similar" && !allowSimilar) return { ok: false, reason: "Different file contents than the one originally imported.", similar: true };
    const original = opened.handle.kind === "blob" ? opened.handle.blob : opened.reader;
    const media = await convertedFor(meta, projectRate, cache, original, originalPath);
    if (!media) return { ok: false, reason: "Could not decode the file." };
    return { ok: true, media };
  }
  const v = await verifyWav(meta, opened.reader);
  if (v.status === "different") return { ok: false, reason: v.reason };
  if (v.status === "similar" && !allowSimilar) return { ok: false, reason: v.reason, similar: true };
  return { ok: true, media: { handle: opened.handle, layout: v.layout }, similar: v.status === "similar" ? v.reason : undefined };
}

/* ------------------------------------------------------------------------------------------------ */
/* Locating files                                                                                      */
/* ------------------------------------------------------------------------------------------------ */

export interface LocateInput {
  file?: File;
  handle?: FileSystemFileHandle;
  path?: string;
}

export type LocateResult =
  | { ok: true; media: ResolvedMedia; warning?: string }
  | { ok: false; reason: string; canForce: boolean };

/** User picked a file for `meta`. Verifies it and remembers the location for this machine. */
export async function locateSource(project: Project, meta: SourceMeta, input: LocateInput, force = false): Promise<LocateResult> {
  const cache = await getCache();
  let opened: { handle: MediaHandle; reader: MediaReader };
  let location: MediaLocation | undefined;
  if (input.path && desktop) {
    const reg = await desktop.media.register(input.path);
    if (!reg) return { ok: false, reason: "File not found.", canForce: false };
    const handle: MediaHandle = { kind: "url", url: reg.url, size: reg.size };
    opened = { handle, reader: openReader(handle) };
    location = { kind: "path", path: input.path };
  } else {
    const file = input.file ?? (await input.handle!.getFile());
    opened = { handle: { kind: "blob", blob: file }, reader: readerFromBlob(file) };
    if (input.handle) location = { kind: "handle", handle: input.handle };
  }
  const r = await acceptCandidate(meta, project.sampleRate, opened, cache, force, input.path);
  if (!r.ok) return { ok: false, reason: r.reason, canForce: !!r.similar };
  if (!location) {
    // No way to reference this file later (browser without file handles): keep a private copy.
    if (opened.handle.kind === "blob" && meta.original?.direct !== false) {
      await cache.putFile("sources", `${meta.id}.wav`, opened.handle.blob);
      location = { kind: "opfs", dir: "sources", name: `${meta.id}.wav` };
    }
  }
  if (location) await cache.setMedia(project.id, meta.id, location);
  return { ok: true, media: r.media, warning: r.similar };
}

interface FolderFile {
  name: string;
  size: number;
  open(): Promise<{ input: LocateInput }>;
}

async function listWebFolder(dir: FileSystemDirectoryHandle, maxDepth = 4, limit = 20000): Promise<FolderFile[]> {
  const out: FolderFile[] = [];
  const walk = async (d: FileSystemDirectoryHandle, depth: number) => {
    for await (const [name, h] of (d as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      if (out.length >= limit) return;
      if (h.kind === "directory") {
        if (depth < maxDepth && !name.startsWith(".")) await walk(h as FileSystemDirectoryHandle, depth + 1);
      } else if (AUDIO_EXT.test(name)) {
        const fh = h as FileSystemFileHandle;
        const file = await fh.getFile();
        out.push({ name, size: file.size, open: async () => ({ input: { file, handle: fh } }) });
      }
    }
  };
  await walk(dir, 0);
  return out;
}

async function listDesktopFolder(path: string): Promise<FolderFile[]> {
  if (!desktop) return [];
  const files: DesktopFileInfo[] = await desktop.media.scan(path, { maxDepth: 4 });
  return files.map((f) => ({ name: f.name, size: f.size, open: async () => ({ input: { path: f.path } }) }));
}

/**
 * Search a folder (recursively) for the given sources: exact name + size first, then same size with a
 * matching fingerprint (renamed files). Found files are verified and remembered.
 */
export async function searchFolder(
  project: Project,
  folder: Pick<SearchFolder, "handle" | "path">,
  sources: SourceMeta[],
  opts: { prompt: boolean },
): Promise<Map<string, ResolvedMedia>> {
  const found = new Map<string, ResolvedMedia>();
  let files: FolderFile[] = [];
  if (folder.path) files = await listDesktopFolder(folder.path);
  else if (folder.handle) {
    const h = folder.handle as FileSystemDirectoryHandle & {
      queryPermission?(o: { mode: string }): Promise<PermissionState>;
      requestPermission?(o: { mode: string }): Promise<PermissionState>;
    };
    let perm: PermissionState = (await h.queryPermission?.({ mode: "read" })) ?? "granted";
    if (perm === "prompt" && opts.prompt) perm = (await h.requestPermission?.({ mode: "read" })) ?? "denied";
    if (perm !== "granted") return found;
    try {
      files = await listWebFolder(folder.handle);
    } catch {
      return found;
    }
  }
  for (const meta of sources) {
    const target = meta.original ?? { name: meta.originalName, size: -1 };
    const lname = target.name.toLowerCase();
    // Exact name (and size when known) first; then any file with the same size (renamed).
    const candidates = [
      ...files.filter((f) => f.name.toLowerCase() === lname && (target.size < 0 || f.size === target.size)),
      ...files.filter((f) => f.name.toLowerCase() !== lname && target.size >= 0 && f.size === target.size),
    ];
    for (const c of candidates) {
      const { input } = await c.open();
      const r = await locateSource(project, meta, input, false);
      if (r.ok) {
        found.set(meta.id, r.media);
        break;
      }
    }
  }
  return found;
}

/** Ask for access to remembered folders/files again (must be called from a click). */
export async function requestAccess(missing: MissingSource[]): Promise<void> {
  const cache = await getCache();
  for (const f of await cache.listSearchFolders()) {
    const h = f.handle as (FileSystemDirectoryHandle & { requestPermission?(o: { mode: string }): Promise<PermissionState> }) | undefined;
    try {
      await h?.requestPermission?.({ mode: "read" });
    } catch {
      /* needs a fresh gesture */
    }
  }
  for (const m of missing) {
    const h = m.needsPermission as (FileSystemFileHandle & { requestPermission?(o: { mode: string }): Promise<PermissionState> }) | undefined;
    try {
      await h?.requestPermission?.({ mode: "read" });
    } catch {
      /* needs a fresh gesture */
    }
  }
}

/** Identity of a freshly imported file. */
export async function identify(reader: MediaReader, name: string, info: WavInfo | undefined, direct: boolean) {
  const fp = direct && info ? await fingerprint(reader, { offset: info.dataOffset, length: info.dataBytes }) : await fingerprint(reader);
  return { name, size: reader.size, fingerprint: fp, direct };
}
