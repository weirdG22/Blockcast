import type { SampleFormat, WavChunkInfo } from "@/lib/audio/wav";

/**
 * All positions/lengths are integer sample frames at `Project.sampleRate`
 * unless named otherwise. "src*" fields are positions inside a source file.
 *
 * Editing is non-destructive: source audio is never modified. Tracks hold clips that
 * reference ranges of sources; cuts and ripple deletes only rewrite the clip lists.
 */

export interface SourceMeta {
  id: string;
  name: string;
  sampleRate: number;
  channels: number;
  frames: number;
  format: SampleFormat;
  bitsPerSample: number;
  blockAlign: number;
  dataOffset: number;
  channelNames?: string[];
  /** RIFF chunk ids found in the original file — useful for diagnosing marker formats. */
  chunks: WavChunkInfo[];
  originalName: string;
  /** True when the file was decoded from a compressed format and stored as WAV. */
  converted: boolean;
  bextDescription?: string;
  /** Per-channel peak level (dBFS) measured on import. */
  channelPeakDb?: number[];
}

export interface Clip {
  id: string;
  sourceId: string;
  /** Source channel indices: one entry = mono clip, two entries = stereo clip. */
  channels: number[];
  srcStart: number;
  length: number;
  /** Timeline position. */
  start: number;
  gainDb: number;
  /** Fade lengths in frames (used for click-free splices). */
  fadeIn: number;
  fadeOut: number;
}

export type GainRegionKind = "duck" | "mute" | "fadeIn" | "fadeOut";

/**
 * A gain change anchored to *source* positions, so it survives any later cut/ripple edit.
 */
export interface GainRegion {
  id: string;
  sourceId: string;
  start: number;
  end: number;
  kind: GainRegionKind;
  /** Gain for "duck" regions. */
  gainDb: number;
  /** Ramp length at each edge for "duck"/"mute" (frames). */
  ramp: number;
  reason?: string;
}

export interface TrackFx {
  /** Gain applied before the effect chain (set by auto-leveling). */
  inputGainDb: number;
  highpass: { enabled: boolean; freq: number };
  gate: { enabled: boolean; thresholdDb: number; rangeDb: number; attackMs: number; holdMs: number; releaseMs: number };
  eq: {
    enabled: boolean;
    lowShelfFreq: number;
    lowShelfDb: number;
    presenceFreq: number;
    presenceDb: number;
    highShelfFreq: number;
    highShelfDb: number;
  };
  compressor: {
    enabled: boolean;
    thresholdDb: number;
    ratio: number;
    kneeDb: number;
    attackMs: number;
    releaseMs: number;
    makeupDb: number;
  };
}

export interface Track {
  id: string;
  name: string;
  color: string;
  gainDb: number;
  /** -1 (left) .. 1 (right). */
  pan: number;
  mute: boolean;
  solo: boolean;
  height: number;
  clips: Clip[];
  fx: TrackFx;
  gainRegions: GainRegion[];
}

export interface Marker {
  id: string;
  time: number;
  label: string;
  color: string;
  origin: "file" | "user" | "transcript";
}

export interface MasterSettings {
  gainDb: number;
  limiter: { enabled: boolean; ceilingDb: number; releaseMs: number };
  /** Integrated loudness target used by "Podcast Master". */
  targetLufs: number;
  /** Last measured integrated loudness of the processed mix (informational). */
  measuredLufs?: number;
}

export interface Project {
  id: string;
  name: string;
  version: 1;
  sampleRate: number;
  createdAt: number;
  updatedAt: number;
  sources: SourceMeta[];
  tracks: Track[];
  markers: Marker[];
  master: MasterSettings;
  /** When on, cuts/ripple deletes/inserts apply to every track so multitrack stays in sync. */
  syncLock: boolean;
}

export interface TranscriptWord {
  text: string;
  /** Source frames. */
  start: number;
  end: number;
  confidence?: number;
}

export interface Transcript {
  /** `${sourceId}:${channels}` */
  key: string;
  projectId: string;
  sourceId: string;
  channels: number[];
  words: TranscriptWord[];
  provider: string;
  model: string;
  createdAt: number;
}

export interface Selection {
  start: number;
  end: number;
  trackIds: string[];
}
