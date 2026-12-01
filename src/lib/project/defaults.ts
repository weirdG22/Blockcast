import type { MasterSettings, Project, Track, TrackFx } from "./types";

export function uid(prefix = ""): string {
  const r = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
    : Math.random().toString(36).slice(2, 14);
  return prefix ? `${prefix}_${r}` : r;
}

export const TRACK_COLORS = ["#4f9cf7", "#f59e0b", "#34d399", "#f472b6", "#a78bfa", "#f87171", "#22d3ee", "#facc15"];
export const MARKER_COLORS = { file: "#f59e0b", user: "#38bdf8", transcript: "#a78bfa" } as const;

export function defaultTrackFx(): TrackFx {
  return {
    inputGainDb: 0,
    highpass: { enabled: false, freq: 80 },
    gate: { enabled: false, thresholdDb: -50, rangeDb: -12, attackMs: 2, holdMs: 80, releaseMs: 150 },
    eq: {
      enabled: false,
      lowShelfFreq: 120,
      lowShelfDb: 0,
      presenceFreq: 3500,
      presenceDb: 0,
      highShelfFreq: 10000,
      highShelfDb: 0,
    },
    compressor: { enabled: false, thresholdDb: -24, ratio: 3, kneeDb: 6, attackMs: 8, releaseMs: 120, makeupDb: 0 },
  };
}

/** The "voice" preset applied by Podcast Master. */
export function voiceFx(): TrackFx {
  return {
    inputGainDb: 0,
    highpass: { enabled: true, freq: 80 },
    gate: { enabled: false, thresholdDb: -50, rangeDb: -10, attackMs: 2, holdMs: 100, releaseMs: 180 },
    eq: {
      enabled: true,
      lowShelfFreq: 150,
      lowShelfDb: -1.5,
      presenceFreq: 3500,
      presenceDb: 2,
      highShelfFreq: 10000,
      highShelfDb: 1,
    },
    compressor: { enabled: true, thresholdDb: -28, ratio: 3, kneeDb: 8, attackMs: 6, releaseMs: 140, makeupDb: 0 },
  };
}

export function defaultMaster(): MasterSettings {
  return { gainDb: 0, limiter: { enabled: true, ceilingDb: -1.5, releaseMs: 80 }, targetLufs: -16 };
}

export function newProject(name: string, sampleRate = 48000): Project {
  const now = Date.now();
  return {
    id: uid("prj"),
    name,
    version: 2,
    revision: 0,
    sampleRate,
    createdAt: now,
    updatedAt: now,
    sources: [],
    tracks: [],
    markers: [],
    master: defaultMaster(),
    syncLock: true,
  };
}

export function newTrack(name: string, index: number): Track {
  return {
    id: uid("trk"),
    name,
    color: TRACK_COLORS[index % TRACK_COLORS.length],
    gainDb: 0,
    pan: 0,
    mute: false,
    solo: false,
    height: 120,
    clips: [],
    fx: defaultTrackFx(),
    gainRegions: [],
  };
}
