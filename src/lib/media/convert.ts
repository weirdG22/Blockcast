/**
 * Decoding non-WAV audio (MP3, M4A, FLAC, OGG…) or off-rate WAVs into a 32-bit float WAV at the
 * project rate. The result is cached per machine (OPFS "converted/"), keyed by the original's
 * fingerprint, so it's decoded once and never stored in the project folder.
 */
import { buildWavHeader, encodePcm } from "@/lib/audio/wav";

export async function decodeToWav(file: Blob, sampleRate: number): Promise<Blob> {
  const ctx = new OfflineAudioContext(1, 1, sampleRate);
  const buf = await ctx.decodeAudioData(await file.arrayBuffer());
  const channels = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  const header = buildWavHeader({ sampleRate, channels: channels.length, bitsPerSample: 32, format: "float", frames: buf.length }, 0);
  const parts: BlobPart[] = [header];
  const step = 1 << 18;
  for (let i = 0; i < buf.length; i += step) {
    parts.push(encodePcm(channels.map((c) => c.subarray(i, Math.min(buf.length, i + step))), 32, "float"));
  }
  return new Blob(parts, { type: "audio/wav" });
}

export function convertedCacheName(originalFingerprint: string, sampleRate: number) {
  return `${originalFingerprint}-${sampleRate}.wav`;
}
