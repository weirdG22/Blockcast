/**
 * Pure edit operations. Every function returns a new Project (or new arrays) and never mutates input,
 * which keeps undo/redo a simple snapshot stack.
 */
import { MARKER_COLORS, uid } from "./defaults";
import type { Clip, GainRegion, GainRegionKind, Marker, Project, Track } from "./types";

export const SPLICE_FADE_SECONDS = 0.003;

export const clipEnd = (c: Clip) => c.start + c.length;

export function projectLength(p: Project): number {
  let len = 0;
  for (const t of p.tracks) for (const c of t.clips) len = Math.max(len, clipEnd(c));
  return len;
}

export function sortClips(clips: Clip[]): Clip[] {
  return [...clips].sort((a, b) => a.start - b.start);
}

/** Split every clip that strictly contains `t` into two clips meeting at `t`. */
export function splitClipsAt(clips: Clip[], t: number): Clip[] {
  const out: Clip[] = [];
  for (const c of clips) {
    if (c.start < t && t < clipEnd(c)) {
      const leftLen = t - c.start;
      out.push({ ...c, length: leftLen, fadeOut: 0, fadeIn: Math.min(c.fadeIn, leftLen) });
      out.push({
        ...c,
        id: uid("clp"),
        srcStart: c.srcStart + leftLen,
        start: t,
        length: c.length - leftLen,
        fadeIn: 0,
        fadeOut: Math.min(c.fadeOut, c.length - leftLen),
      });
    } else out.push(c);
  }
  return out;
}

function withSpliceFades(clips: Clip[], at: number, fade: number): Clip[] {
  return clips.map((c) => {
    let { fadeIn, fadeOut } = c;
    if (clipEnd(c) === at) fadeOut = Math.max(fadeOut, Math.min(fade, Math.floor(c.length / 2)));
    if (c.start === at) fadeIn = Math.max(fadeIn, Math.min(fade, Math.floor(c.length / 2)));
    return fadeIn === c.fadeIn && fadeOut === c.fadeOut ? c : { ...c, fadeIn, fadeOut };
  });
}

/** Remove [start, end) from a clip list; optionally shift later material left (ripple). */
export function removeRangeFromClips(
  clips: Clip[],
  start: number,
  end: number,
  ripple: boolean,
  spliceFade: number,
): Clip[] {
  if (end <= start) return clips;
  let out = splitClipsAt(splitClipsAt(clips, start), end);
  out = out.filter((c) => !(c.start >= start && clipEnd(c) <= end));
  if (ripple) {
    const d = end - start;
    out = out.map((c) => (c.start >= end ? { ...c, start: c.start - d } : c));
    out = withSpliceFades(out, start, spliceFade);
  } else {
    out = withSpliceFades(withSpliceFades(out, start, spliceFade), end, spliceFade);
  }
  return sortClips(out);
}

function affectedTracks(p: Project, trackIds: readonly string[]): Set<string> {
  if (p.syncLock || trackIds.length === 0) return new Set(p.tracks.map((t) => t.id));
  return new Set(trackIds);
}

function shiftMarkersForDelete(markers: Marker[], start: number, end: number): Marker[] {
  const d = end - start;
  return markers.map((m) => {
    if (m.time >= end) return { ...m, time: m.time - d };
    if (m.time > start) return { ...m, time: start };
    return m;
  });
}

function touch(p: Project, patch: Partial<Project>): Project {
  return { ...p, ...patch, updatedAt: Date.now() };
}

/** Ripple delete: remove the range and close the gap. With sync-lock on, applies to all tracks. */
export function rippleDelete(p: Project, start: number, end: number, trackIds: readonly string[]): Project {
  if (end <= start) return p;
  const tracks = affectedTracks(p, trackIds);
  const fade = Math.round(SPLICE_FADE_SECONDS * p.sampleRate);
  const allTracks = tracks.size === p.tracks.length;
  return touch(p, {
    tracks: p.tracks.map((t) =>
      tracks.has(t.id) ? { ...t, clips: removeRangeFromClips(t.clips, start, end, true, fade) } : t,
    ),
    markers: allTracks ? shiftMarkersForDelete(p.markers, start, end) : p.markers,
  });
}

/** Ripple-delete many ranges at once (e.g. "cut all dead air"). Ranges may overlap / be unsorted. */
export function rippleDeleteMany(
  p: Project,
  ranges: readonly { start: number; end: number }[],
  trackIds: readonly string[],
): Project {
  const merged = mergeRanges(ranges);
  let out = p;
  for (let i = merged.length - 1; i >= 0; i--) out = rippleDelete(out, merged[i].start, merged[i].end, trackIds);
  return out;
}

export function mergeRanges(ranges: readonly { start: number; end: number }[]): { start: number; end: number }[] {
  const sorted = ranges.filter((r) => r.end > r.start).map((r) => ({ ...r })).sort((a, b) => a.start - b.start);
  const out: { start: number; end: number }[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ start: r.start, end: r.end });
  }
  return out;
}

/** Delete without closing the gap ("Split Delete"). Only selected tracks. */
export function splitDelete(p: Project, start: number, end: number, trackIds: readonly string[]): Project {
  const ids = new Set(trackIds.length ? trackIds : p.tracks.map((t) => t.id));
  const fade = Math.round(SPLICE_FADE_SECONDS * p.sampleRate);
  return touch(p, {
    tracks: p.tracks.map((t) =>
      ids.has(t.id) ? { ...t, clips: removeRangeFromClips(t.clips, start, end, false, fade) } : t,
    ),
  });
}

/** Split clips at `t` on the given tracks (all tracks if none given). */
export function splitAt(p: Project, t: number, trackIds: readonly string[]): Project {
  const ids = new Set(trackIds.length ? trackIds : p.tracks.map((x) => x.id));
  return touch(p, {
    tracks: p.tracks.map((tr) => (ids.has(tr.id) ? { ...tr, clips: splitClipsAt(tr.clips, t) } : tr)),
  });
}

/** Keep only [start, end) on the given tracks (no ripple, like Audacity's Trim Audio). */
export function trimToRange(p: Project, start: number, end: number, trackIds: readonly string[]): Project {
  const ids = new Set(trackIds.length ? trackIds : p.tracks.map((x) => x.id));
  const fade = Math.round(SPLICE_FADE_SECONDS * p.sampleRate);
  return touch(p, {
    tracks: p.tracks.map((t) => {
      if (!ids.has(t.id)) return t;
      let clips = removeRangeFromClips(t.clips, 0, start, false, fade);
      clips = removeRangeFromClips(clips, end, Number.MAX_SAFE_INTEGER, false, fade);
      return { ...t, clips };
    }),
  });
}

export interface ClipboardData {
  length: number;
  tracks: { name: string; clips: Clip[] }[];
}

export function copyRange(p: Project, start: number, end: number, trackIds: readonly string[]): ClipboardData {
  const ids = new Set(trackIds.length ? trackIds : p.tracks.map((x) => x.id));
  const tracks: ClipboardData["tracks"] = [];
  for (const t of p.tracks) {
    if (!ids.has(t.id)) continue;
    let clips = splitClipsAt(splitClipsAt(t.clips, start), end);
    clips = clips
      .filter((c) => c.start >= start && clipEnd(c) <= end)
      .map((c) => ({ ...c, id: uid("clp"), start: c.start - start }));
    tracks.push({ name: t.name, clips });
  }
  return { length: end - start, tracks };
}

/** Insert clipboard at `at`, pushing later material right (ripple insert). */
export function paste(p: Project, at: number, clip: ClipboardData, targetTrackIds: readonly string[]): Project {
  if (!clip.tracks.length || clip.length <= 0) return p;
  const shiftIds = affectedTracks(p, targetTrackIds);
  const orderedTargets = p.tracks.filter((t) => targetTrackIds.includes(t.id));
  const firstIdx = orderedTargets.length ? p.tracks.indexOf(orderedTargets[0]) : 0;
  const targets = p.tracks.slice(firstIdx, firstIdx + clip.tracks.length).map((t) => t.id);
  const allTracks = shiftIds.size === p.tracks.length;
  return touch(p, {
    tracks: p.tracks.map((t) => {
      let clips = t.clips;
      if (shiftIds.has(t.id) || targets.includes(t.id)) {
        clips = splitClipsAt(clips, at).map((c) => (c.start >= at ? { ...c, start: c.start + clip.length } : c));
      }
      const ti = targets.indexOf(t.id);
      if (ti >= 0) {
        clips = clips.concat(clip.tracks[ti].clips.map((c) => ({ ...c, id: uid("clp"), start: c.start + at })));
      }
      return clips === t.clips ? t : { ...t, clips: sortClips(clips) };
    }),
    markers: allTracks ? p.markers.map((m) => (m.time >= at ? { ...m, time: m.time + clip.length } : m)) : p.markers,
  });
}

/** Move a clip, clamped so it cannot overlap its neighbours. */
export function moveClip(p: Project, trackId: string, clipId: string, newStart: number): Project {
  return touch(p, {
    tracks: p.tracks.map((t) => {
      if (t.id !== trackId) return t;
      const sorted = sortClips(t.clips);
      const i = sorted.findIndex((c) => c.id === clipId);
      if (i < 0) return t;
      const c = sorted[i];
      const prevEnd = i > 0 ? clipEnd(sorted[i - 1]) : 0;
      const nextStart = i < sorted.length - 1 ? sorted[i + 1].start : Number.MAX_SAFE_INTEGER;
      const s = Math.max(prevEnd, Math.min(Math.round(newStart), nextStart - c.length));
      return { ...t, clips: sorted.map((x) => (x.id === clipId ? { ...x, start: s } : x)) };
    }),
  });
}

/* ---------------------------------------- mapping ---------------------------------------- */

export function timelineToSource(track: Track, t: number): { clip: Clip; src: number } | null {
  for (const c of track.clips) if (t >= c.start && t < clipEnd(c)) return { clip: c, src: c.srcStart + (t - c.start) };
  return null;
}

/** Timeline ranges where source range [s0, s1) is currently audible on `track`. */
export function sourceRangeToTimeline(
  track: Track,
  sourceId: string,
  s0: number,
  s1: number,
): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (const c of track.clips) {
    if (c.sourceId !== sourceId) continue;
    const a = Math.max(s0, c.srcStart);
    const b = Math.min(s1, c.srcStart + c.length);
    if (b > a) out.push({ start: c.start + (a - c.srcStart), end: c.start + (b - c.srcStart) });
  }
  return out.sort((x, y) => x.start - y.start);
}

/** Source ranges covered by timeline range [start, end) on a track. */
export function timelineRangeToSource(
  track: Track,
  start: number,
  end: number,
): { sourceId: string; start: number; end: number }[] {
  const out: { sourceId: string; start: number; end: number }[] = [];
  for (const c of track.clips) {
    const a = Math.max(start, c.start);
    const b = Math.min(end, clipEnd(c));
    if (b > a) out.push({ sourceId: c.sourceId, start: c.srcStart + (a - c.start), end: c.srcStart + (b - c.start) });
  }
  return out;
}

/* ---------------------------------------- gain regions ---------------------------------------- */

export function addGainRegion(
  p: Project,
  trackIds: readonly string[],
  start: number,
  end: number,
  kind: GainRegionKind,
  opts: { gainDb?: number; rampSeconds?: number; reason?: string } = {},
): Project {
  const ids = new Set(trackIds.length ? trackIds : p.tracks.map((x) => x.id));
  const ramp = Math.round((opts.rampSeconds ?? 0.01) * p.sampleRate);
  return touch(p, {
    tracks: p.tracks.map((t) => {
      if (!ids.has(t.id)) return t;
      const added: GainRegion[] = timelineRangeToSource(t, start, end).map((r) => ({
        id: uid("gr"),
        sourceId: r.sourceId,
        start: r.start,
        end: r.end,
        kind,
        gainDb: kind === "mute" ? -Infinity : (opts.gainDb ?? -12),
        ramp: Math.min(ramp, Math.floor((r.end - r.start) / 2)),
        reason: opts.reason,
      }));
      return added.length ? { ...t, gainRegions: [...t.gainRegions, ...added] } : t;
    }),
  });
}

/** Remove gain regions on the given tracks that overlap the timeline range. */
export function clearGainRegions(p: Project, trackIds: readonly string[], start: number, end: number): Project {
  const ids = new Set(trackIds.length ? trackIds : p.tracks.map((x) => x.id));
  return touch(p, {
    tracks: p.tracks.map((t) => {
      if (!ids.has(t.id)) return t;
      const src = timelineRangeToSource(t, start, end);
      const keep = t.gainRegions.filter(
        (g) => !src.some((r) => r.sourceId === g.sourceId && g.start < r.end && g.end > r.start),
      );
      return keep.length === t.gainRegions.length ? t : { ...t, gainRegions: keep };
    }),
  });
}

/** Gain multiplier of a single region at source position `s`. */
export function regionGainAt(g: GainRegion, s: number): number {
  if (s < g.start || s >= g.end) return 1;
  const len = g.end - g.start;
  const x = s - g.start;
  if (g.kind === "fadeIn") {
    const v = x / len;
    return Math.sin((v * Math.PI) / 2) ** 2;
  }
  if (g.kind === "fadeOut") {
    const v = 1 - x / len;
    return Math.sin((v * Math.PI) / 2) ** 2;
  }
  const target = g.kind === "mute" ? 0 : Math.pow(10, g.gainDb / 20);
  const r = g.ramp;
  if (r > 0) {
    if (x < r) return 1 + (target - 1) * (x / r);
    if (len - x <= r) return 1 + (target - 1) * ((len - x) / r);
  }
  return target;
}

/* ---------------------------------------- markers ---------------------------------------- */

export function addMarker(p: Project, time: number, label: string, origin: Marker["origin"] = "user"): Project {
  const m: Marker = { id: uid("mk"), time: Math.max(0, Math.round(time)), label, color: MARKER_COLORS[origin], origin };
  return touch(p, { markers: [...p.markers, m].sort((a, b) => a.time - b.time) });
}

export function updateMarker(p: Project, id: string, patch: Partial<Omit<Marker, "id">>): Project {
  return touch(p, {
    markers: p.markers.map((m) => (m.id === id ? { ...m, ...patch } : m)).sort((a, b) => a.time - b.time),
  });
}

export function removeMarker(p: Project, id: string): Project {
  return touch(p, { markers: p.markers.filter((m) => m.id !== id) });
}

export function updateTrack(p: Project, id: string, patch: Partial<Track>): Project {
  return touch(p, { tracks: p.tracks.map((t) => (t.id === id ? { ...t, ...patch } : t)) });
}
