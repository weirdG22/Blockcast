/**
 * Maps source-anchored transcripts onto the current timeline. Words whose audio was cut are dropped,
 * so the transcript always reflects the edit.
 */
import { sourceRangeToTimeline } from "@/lib/project/ops";
import type { Project, Transcript } from "@/lib/project/types";
import { cleanWords } from "./clean";

export interface TimelineWord {
  key: string;
  trackId: string;
  trackName: string;
  color: string;
  text: string;
  start: number;
  end: number;
  /** Picked up from another person's mic (only present when showing bleed). */
  bleed?: boolean;
}

export function transcriptKey(sourceId: string, channels: number[]) {
  return `${sourceId}:${channels.join(",")}`;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9']/g, "");

export function timelineWords(project: Project, transcripts: Record<string, Transcript>, opts: { showBleed?: boolean } = {}): TimelineWord[] {
  const out: TimelineWord[] = [];
  const anySolo = project.tracks.some((t) => t.solo);
  for (const track of project.tracks) {
    if (anySolo ? !track.solo : track.mute) continue;
    const keys = new Set(track.clips.map((c) => transcriptKey(c.sourceId, c.channels)));
    for (const key of keys) {
      const tr = transcripts[key];
      if (!tr) continue;
      cleanWords(tr.words, project.sampleRate).forEach((w, i) => {
        if (w.bleed && !opts.showBleed) return;
        const ranges = sourceRangeToTimeline(track, tr.sourceId, w.start, w.end);
        if (!ranges.length) return;
        // A word partly cut is shown at its first visible part.
        const len = ranges.reduce((a, r) => a + r.end - r.start, 0);
        if (len < (w.end - w.start) * 0.4) return;
        out.push({
          key: `${track.id}:${key}:${i}`,
          trackId: track.id,
          trackName: track.name,
          color: track.color,
          text: w.text,
          start: ranges[0].start,
          end: ranges[ranges.length - 1].end,
          bleed: w.bleed,
        });
      });
    }
  }
  out.sort((a, b) => a.start - b.start);
  // Multitrack bleed: the same word picked up by two mics → keep one (the speaker's own, when known).
  const dedup: TimelineWord[] = [];
  for (const w of out) {
    const di = dedup.findLastIndex(
      (d, k) => k >= dedup.length - 6 && d.trackId !== w.trackId && norm(d.text) === norm(w.text) && Math.min(d.end, w.end) - Math.max(d.start, w.start) > (w.end - w.start) * 0.5,
    );
    if (di < 0) dedup.push(w);
    else if (dedup[di].bleed && !w.bleed) dedup[di] = w;
  }
  return byTurns(dedup, project.sampleRate);
}

/** A pause longer than this ends a person's turn. */
const TURN_GAP_S = 0.7;

/**
 * Order words turn by turn: each person's words up to a pause stay together, and turns are ordered by when
 * they start. When people talk over each other (or word times are a little off between mics), the
 * transcript then reads as alternating sentences instead of alternating single words. Expects words
 * sorted by start; each track's own words stay in time order.
 */
export function byTurns<W extends { trackId: string; start: number; end: number }>(words: readonly W[], sampleRate: number): W[] {
  const turns: W[][] = [];
  const open = new Map<string, { words: W[]; end: number }>();
  for (const w of words) {
    const cur = open.get(w.trackId);
    if (cur && w.start - cur.end <= TURN_GAP_S * sampleRate) {
      cur.words.push(w);
      cur.end = Math.max(cur.end, w.end);
    } else {
      const t = { words: [w], end: w.end };
      turns.push(t.words);
      open.set(w.trackId, t);
    }
  }
  return turns.flat();
}
