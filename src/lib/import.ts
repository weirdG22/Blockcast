"use client";
/**
 * Turning dropped files into project sources/tracks.
 *
 * WAV files are used in place (random access, no decode). Anything else (MP3, M4A, FLAC, OGG…)
 * — or a WAV at a different sample rate than the project — is decoded by the browser and stored
 * as a 32-bit float WAV so the rest of the app only ever deals with WAV.
 */
import { buildWavHeader, encodePcm, parseWav, WavParseError, type WavInfo } from "@/lib/audio/wav";
import { uid } from "@/lib/project/defaults";
import type { SourceMeta } from "@/lib/project/types";

export interface ImportedFile {
  meta: SourceMeta;
  blob: Blob;
  info: WavInfo;
  file: File;
}

export interface ChannelGroup {
  /** Source channel indices (1 = mono, 2 = stereo pair). */
  channels: number[];
  name: string;
  include: boolean;
}

export const AUDIO_ACCEPT = ".wav,.wave,.bwf,.mp3,.m4a,.aac,.flac,.ogg,.opus,.webm,audio/*";

async function decodeToWav(file: Blob, sampleRate: number): Promise<Blob> {
  const ctx = new OfflineAudioContext(1, 1, sampleRate);
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
  const channels = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  const header = buildWavHeader(
    { sampleRate, channels: channels.length, bitsPerSample: 32, format: "float", frames: buf.length },
    0,
  );
  const parts: BlobPart[] = [header];
  const step = 1 << 18;
  for (let i = 0; i < buf.length; i += step) {
    parts.push(encodePcm(channels.map((c) => c.subarray(i, Math.min(buf.length, i + step))), 32, "float"));
  }
  return new Blob(parts, { type: "audio/wav" });
}

/**
 * Read a dropped file. `projectRate` is null when the project is empty (the file decides the rate).
 */
export async function readAudioFile(file: File, projectRate: number | null): Promise<ImportedFile> {
  let blob: Blob = file;
  let info: WavInfo | undefined;
  let converted = false;
  let originalChunks: WavInfo["chunks"] | undefined;
  let originalMarkers: WavInfo["markers"] | undefined;
  try {
    info = await parseWav(file);
  } catch (e) {
    if (!(e instanceof WavParseError)) throw e;
  }
  if (info && projectRate !== null && info.sampleRate !== projectRate) {
    // Keep markers, re-timed to the project rate.
    originalChunks = info.chunks;
    const ratio = projectRate / info.sampleRate;
    originalMarkers = info.markers.map((m) => ({ ...m, position: Math.round(m.position * ratio) }));
    info = undefined;
  }
  if (!info) {
    const rate = projectRate ?? 48000;
    blob = await decodeToWav(file, rate);
    info = await parseWav(blob);
    converted = true;
    if (originalMarkers) info.markers = originalMarkers;
    if (originalChunks) info.chunks = originalChunks;
  }
  const meta: SourceMeta = {
    id: uid("src"),
    name: file.name.replace(/\.[^.]+$/, ""),
    originalName: file.name,
    sampleRate: info.sampleRate,
    channels: info.channels,
    frames: info.frames,
    format: info.format,
    bitsPerSample: info.bitsPerSample,
    blockAlign: info.blockAlign,
    dataOffset: info.dataOffset,
    channelNames: info.channelNames,
    chunks: info.chunks,
    converted,
    bextDescription: info.bext?.description || undefined,
  };
  return { meta, blob, info, file };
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
