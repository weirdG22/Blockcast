"use client";
/**
 * Turning dropped/picked files into project sources.
 *
 * Audio is *referenced*, not copied: WAVs are read in place (random access, no decode). MP3/M4A/FLAC…,
 * or WAVs at a different sample rate than the project, are decoded once into a per-machine cache.
 * Each source records the identity of the original file so it can be found again on another machine.
 */
import { parseWav, WavParseError, type WavInfo } from "@/lib/audio/wav";
import { desktop } from "@/lib/desktop";
import { convertedCacheName, decodeToWav } from "@/lib/media/convert";
import { fingerprint } from "@/lib/media/fingerprint";
import { openReader, readerFromBlob, type MediaHandle, type MediaReader } from "@/lib/media/reader";
import { identify } from "@/lib/media/resolve";
import { uid } from "@/lib/project/defaults";
import type { SourceMeta } from "@/lib/project/types";
import { getCache, type MediaLocation } from "@/lib/storage/local";

/** A file to import, with whatever lets us read it now and find it again later. */
export interface AudioInput {
  name: string;
  /** The file's bytes (drops, browser pickers). Desktop picks may only have a path. */
  file?: File;
  /** Chrome/Edge: a persistent reference to the file on disk. */
  handle?: FileSystemFileHandle;
  /** Desktop app: the file's path. */
  path?: string;
}

export interface ImportedFile {
  meta: SourceMeta;
  /** How to read the playable WAV right now. */
  handle: MediaHandle;
  info: WavInfo;
  name: string;
  /** Where the original lives on this machine; null = can't be referenced (needs a browser copy). */
  location: MediaLocation | null;
}

export interface ChannelGroup {
  /** Source channel indices (1 = mono, 2 = stereo pair). */
  channels: number[];
  name: string;
  include: boolean;
}

export const AUDIO_ACCEPT = ".wav,.wave,.bwf,.mp3,.m4a,.aac,.flac,.ogg,.opus,.webm,audio/*";

/** Best-effort: get file handles / paths for dropped items so they can be referenced later. */
export async function inputsFromDataTransfer(dt: DataTransfer): Promise<AudioInput[]> {
  const items = Array.from(dt.items).filter((i) => i.kind === "file");
  // getAsFileSystemHandle must be called synchronously during the drop event for every item.
  const handlePromises = items.map((i) =>
    (i as DataTransferItem & { getAsFileSystemHandle?(): Promise<FileSystemHandle | null> }).getAsFileSystemHandle?.() ?? Promise.resolve(null),
  );
  const files = items.map((i) => i.getAsFile());
  const handles = await Promise.all(handlePromises.map((p) => p.catch(() => null)));
  const out: AudioInput[] = [];
  files.forEach((file, i) => {
    if (!file) return;
    const h = handles[i];
    out.push({
      name: file.name,
      file,
      handle: h && h.kind === "file" ? (h as FileSystemFileHandle) : undefined,
      path: desktop?.pathForFile(file),
    });
  });
  return out;
}

export function inputsFromFiles(files: File[]): AudioInput[] {
  return files.map((file) => ({ name: file.name, file, path: desktop?.pathForFile(file) }));
}

/** Chrome/Edge file picker that returns persistent handles; falls back to undefined (use <input type=file>). */
export async function pickAudioFiles(multiple = true): Promise<AudioInput[] | undefined> {
  const w = window as Window & { showOpenFilePicker?(o: unknown): Promise<FileSystemFileHandle[]> };
  if (desktop) {
    const paths = await desktop.dialogs.openAudioFiles({ multi: multiple });
    return paths.map((path) => ({ name: desktop!.fs.basename(path), path }));
  }
  if (!w.showOpenFilePicker) return undefined;
  try {
    const handles = await w.showOpenFilePicker({
      multiple,
      types: [{ description: "Audio", accept: { "audio/*": [".wav", ".wave", ".bwf", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".opus"] } }],
    });
    return Promise.all(handles.map(async (handle) => ({ name: handle.name, file: await handle.getFile(), handle })));
  } catch (e) {
    if ((e as { name?: string }).name === "AbortError") return [];
    throw e;
  }
}

/**
 * Read a file for import. `projectRate` is null when the project is empty (the file decides the rate).
 */
/** Read access to an input: the File if we have one, else the desktop media protocol (no full load). */
async function openInput(input: AudioInput): Promise<{ reader: MediaReader; handle: MediaHandle; blob(): Promise<Blob> }> {
  // Desktop: prefer the path even when a File came with it (drops). Native tools (whisper.cpp, ffmpeg)
  // read the file from disk and need a media:// URL, not an in-memory Blob.
  if (input.path && desktop) {
    const reg = await desktop.media.register(input.path);
    if (reg) {
      const handle: MediaHandle = { kind: "url", url: reg.url, size: reg.size };
      return { reader: openReader(handle), handle, blob: async () => input.file ?? (await fetch(reg.url)).blob() };
    }
    if (!input.file) throw new Error(`Cannot read ${input.path}`);
  }
  if (input.file) {
    const file = input.file;
    return { reader: readerFromBlob(file), handle: { kind: "blob", blob: file }, blob: async () => file };
  }
  throw new Error(`Cannot read ${input.name}`);
}

export async function readAudioFile(input: AudioInput, projectRate: number | null): Promise<ImportedFile> {
  const opened = await openInput(input);
  const reader = opened.reader;
  let info: WavInfo | undefined;
  try {
    info = await parseWav(reader);
  } catch (e) {
    if (!(e instanceof WavParseError)) throw e;
  }
  const direct = !!info && (projectRate === null || info.sampleRate === projectRate);
  const original = await identify(reader, input.name, info, direct);
  const location: MediaLocation | null = input.path ? { kind: "path", path: input.path } : input.handle ? { kind: "handle", handle: input.handle } : null;

  let handle: MediaHandle = opened.handle;
  let playInfo = info;
  let converted = false;
  if (!direct) {
    // Decode once into the per-machine cache; keep the original's markers re-timed to the project rate.
    const rate = projectRate ?? 48000;
    const name = convertedCacheName(original.fingerprint, rate);
    handle = (await decodeNative(input, rate, name)) ?? (await decodeInBrowser(opened, rate, name));
    const convInfo = await parseWav(openReader(handle));
    if (info) {
      const ratio = rate / info.sampleRate;
      convInfo.markers = info.markers.map((m) => ({ ...m, position: Math.round(m.position * ratio) }));
      convInfo.chunks = info.chunks;
      convInfo.channelNames = info.channelNames;
    }
    playInfo = convInfo;
    converted = true;
  }
  const pi = playInfo!;
  const dataFingerprint = direct ? original.fingerprint : await fingerprint(openReader(handle), { offset: pi.dataOffset, length: pi.dataBytes });
  const meta: SourceMeta = {
    id: uid("src"),
    name: input.name.replace(/\.[^.]+$/, ""),
    originalName: input.name,
    sampleRate: pi.sampleRate,
    channels: pi.channels,
    frames: pi.frames,
    format: pi.format,
    bitsPerSample: pi.bitsPerSample,
    blockAlign: pi.blockAlign,
    dataOffset: pi.dataOffset,
    channelNames: pi.channelNames,
    chunks: pi.chunks,
    converted,
    bextDescription: info?.bext?.description || undefined,
    original,
    dataFingerprint,
  };
  return { meta, handle, info: pi, name: input.name, location };
}

/**
 * Desktop: decode with native ffmpeg (any format, streamed, fast) into this computer's cache folder.
 * Returns undefined where ffmpeg isn't available.
 */
export async function decodeNative(input: { path?: string }, rate: number, cacheName: string): Promise<MediaHandle | undefined> {
  if (!desktop || !(await desktop.tools.ffmpeg.available().catch(() => false))) return undefined;
  let p = await desktop.tools.ffmpeg.cached(cacheName);
  if (!p && input.path) {
    const res = await desktop.tools.ffmpeg.decodeToWav(input.path, rate, cacheName);
    if ("error" in res) throw new Error(`Could not decode ${input.path}: ${res.error}`);
    p = res.path;
  }
  if (!p) return undefined;
  const reg = await desktop.media.register(p);
  return reg ? { kind: "url", url: reg.url, size: reg.size } : undefined;
}

/** Browser: decode with the Web Audio decoder into the private (OPFS) cache. */
async function decodeInBrowser(opened: { blob(): Promise<Blob> }, rate: number, cacheName: string): Promise<MediaHandle> {
  const cache = await getCache();
  let blob = await cache.getFile("converted", cacheName);
  if (!blob) {
    await cache.putFile("converted", cacheName, await decodeToWav(await opened.blob(), rate));
    blob = (await cache.getFile("converted", cacheName))!;
  }
  return { kind: "blob", blob };
}

/** Default channel → track layout. Mono/stereo files become one track; poly WAVs one track per channel. */
export function defaultChannelGroups(f: ImportedFile, channelPeakDb?: number[]): ChannelGroup[] {
  const { channels, channelNames, name } = f.meta;
  if (channels === 1) return [{ channels: [0], name, include: true }];
  if (channels === 2) return [{ channels: [0, 1], name, include: true }];
  return Array.from({ length: channels }, (_, c) => ({
    channels: [c],
    name: channelNames?.[c] || `${name} · Ch ${c + 1}`,
    include: channelPeakDb ? channelPeakDb[c] > -60 : true,
  }));
}
