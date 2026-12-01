"use client";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getEngine } from "@/lib/engine";
import { clipEnd, moveClip, projectLength, updateMarker, removeMarker } from "@/lib/project/ops";
import type { Project, Track } from "@/lib/project/types";
import { timelineWords, type TimelineWord } from "@/lib/transcription/timeline";
import { addMarkerAt, seekTo } from "@/state/actions";
import { commit, setCursor, setDisplay, setSelection, setView, useEditor, zoom } from "@/state/store";
import { CLIP_HEADER_H, drawTrack, fmtRuler, gainLabel, HEADER_W, tickInterval, type DetailData } from "./draw";
import { TrackHeader } from "./TrackHeader";
import { Overview } from "./Overview";

const RULER_H = 24;
const MARKER_H = 22;
const SNAP_PX = 6;

const DETECTION_COLORS: Record<string, string> = {
  silence: "245,158,11",
  breath: "34,211,238",
  bump: "248,113,113",
  click: "244,114,182",
  filler: "167,139,250",
  bleed: "52,211,153",
};

function usePeaksVersion() {
  const engine = getEngine();
  const ver = useRef(0);
  return useSyncExternalStore(
    (cb) => engine.onPeaks(() => { ver.current++; cb(); }),
    () => ver.current,
    () => 0,
  );
}

/* ------------------------------------------------ ruler ------------------------------------------------ */

function Ruler({ onPointerDown }: { onPointerDown: (e: React.PointerEvent) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const view = useEditor((s) => s.view);
  const sr = useEditor((s) => s.project!.sampleRate);
  const len = useEditor((s) => projectLength(s.project!));
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = view.width * dpr;
    c.height = RULER_H * dpr;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, view.width, RULER_H);
    g.fillStyle = "#161a21";
    g.fillRect(0, 0, view.width, RULER_H);
    // project end shading
    const endX = (len - view.scroll) / view.spp;
    if (endX < view.width) {
      g.fillStyle = "#0d0f13";
      g.fillRect(Math.max(0, endX), 0, view.width - endX, RULER_H);
    }
    const step = tickInterval(view.spp, sr);
    const startS = Math.floor(view.scroll / sr / step) * step;
    g.font = "10px ui-monospace, monospace";
    for (let s = startS; ; s += step) {
      const x = (s * sr - view.scroll) / view.spp;
      if (x > view.width) break;
      g.fillStyle = "#3a4352";
      g.fillRect(Math.round(x), 12, 1, RULER_H - 12);
      for (let k = 1; k < 5; k++) {
        const xx = x + ((step * sr) / view.spp / 5) * k;
        g.fillRect(Math.round(xx), RULER_H - 5, 1, 5);
      }
      g.fillStyle = "#8a93a3";
      g.fillText(fmtRuler(s, step), x + 3, 10);
    }
  }, [view, sr, len]);
  return <canvas ref={ref} style={{ width: view.width, height: RULER_H }} className="block cursor-pointer" onPointerDown={onPointerDown} />;
}

/* ------------------------------------------------ markers ------------------------------------------------ */

function MarkerLane() {
  const markers = useEditor((s) => s.project!.markers);
  const view = useEditor((s) => s.view);
  const [editing, setEditing] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; dx: number } | null>(null);
  const laneRef = useRef<HTMLDivElement>(null);

  return (
    <div
      ref={laneRef}
      className="relative overflow-hidden border-b border-line bg-[#13161c]"
      style={{ height: MARKER_H, width: view.width }}
      onDoubleClick={(e) => {
        if (e.target !== laneRef.current) return;
        const x = e.clientX - laneRef.current!.getBoundingClientRect().left;
        addMarkerAt(view.scroll + x * view.spp);
      }}
      title="Double-click to add a marker"
    >
      {markers.map((m) => {
        const x = (m.time - view.scroll) / view.spp + (drag?.id === m.id ? drag.dx : 0);
        if (x < -200 || x > view.width + 10) return null;
        return (
          <div
            key={m.id}
            className="group absolute top-0 flex h-full cursor-grab items-center"
            style={{ left: x }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              const startX = e.clientX;
              let moved = false;
              (e.target as HTMLElement).setPointerCapture(e.pointerId);
              const move = (ev: PointerEvent) => {
                if (Math.abs(ev.clientX - startX) > 3) moved = true;
                if (moved) setDrag({ id: m.id, dx: ev.clientX - startX });
              };
              const up = (ev: PointerEvent) => {
                window.removeEventListener("pointermove", move);
                window.removeEventListener("pointerup", up);
                setDrag(null);
                if (moved) {
                  const t = Math.max(0, m.time + (ev.clientX - startX) * view.spp);
                  commit("Move marker", (p) => updateMarker(p, m.id, { time: Math.round(t) }), { timeline: false });
                } else {
                  seekTo(m.time);
                }
              };
              window.addEventListener("pointermove", move);
              window.addEventListener("pointerup", up);
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              setEditing(m.id);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              if (confirm(`Delete marker "${m.label}"?`)) commit("Delete marker", (p) => removeMarker(p, m.id), { timeline: false });
            }}
          >
            <div className="absolute top-0 h-full w-[2px]" style={{ background: m.color }} />
            {editing === m.id ? (
              <input
                autoFocus
                defaultValue={m.label}
                className="relative ml-1 h-[18px] w-40 rounded border border-accent bg-panel px-1 text-[11px] outline-none"
                onPointerDown={(e) => e.stopPropagation()}
                onBlur={(e) => {
                  setEditing(null);
                  const v = e.target.value.trim();
                  if (v && v !== m.label) commit("Rename marker", (p) => updateMarker(p, m.id, { label: v }), { timeline: false });
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                  if (e.key === "Escape") setEditing(null);
                }}
              />
            ) : (
              <div
                className="relative ml-[2px] max-w-[180px] truncate rounded-r px-1.5 py-[1px] text-[11px] font-medium text-black"
                style={{ background: m.color }}
                title={`${m.label} — drag to move, double-click to rename, right-click to delete`}
              >
                {m.label}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------ track lane ------------------------------------------------ */

/** Hover text for whatever is under the mouse: cuts and gain edits (ducked breaths, bumps, mutes, fades). */
function describeAt(track: Track, t: number, spp: number, sr: number): string {
  const clips = [...track.clips].sort((a, b) => a.start - b.start);
  const lines: string[] = [];
  const near = 4 * spp;
  for (let i = 1; i < clips.length; i++) {
    if (Math.abs(clips[i].start - clipEnd(clips[i - 1])) <= 1 && Math.abs(t - clips[i].start) <= near) {
      lines.push(`Cut point at ${(clips[i].start / sr).toFixed(2)} s: audio was removed here`);
      break;
    }
  }
  const clip = clips.find((c) => t >= c.start && t < clipEnd(c));
  if (clip) {
    // Widen the probe to a few pixels so very short edits are hoverable when zoomed out.
    const s0 = clip.srcStart + (t - clip.start) - near;
    const s1 = clip.srcStart + (t - clip.start) + near;
    for (const r of track.gainRegions) {
      if (r.sourceId !== clip.sourceId || r.end <= s0 || r.start >= s1) continue;
      lines.push(`${r.reason ? `${r.reason}: ` : ""}${gainLabel(r)}`);
    }
  }
  return lines.join("\n");
}

/** View menu: what to draw on the waveforms, plus a legend for the colours. */
function ViewMenu({ markerCount }: { markerCount: number }) {
  const display = useEditor((s) => s.display);
  const [open, setOpen] = useState(false);
  return (
    <div className="relative flex w-full items-center justify-between">
      <span>{markerCount} marker{markerCount === 1 ? "" : "s"}</span>
      <button className="rounded px-1.5 py-0.5 text-muted hover:bg-panel2 hover:text-text" onClick={() => setOpen((v) => !v)}>
        View ▾
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          <div className="absolute top-full left-0 z-40 mt-1 w-72 space-y-2 rounded-lg border border-line bg-panel p-3 text-xs text-text shadow-xl">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={display.editPoints} onChange={(e) => void setDisplay({ editPoints: e.target.checked })} />
              Show cut points
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={display.gainEdits} onChange={(e) => void setDisplay({ gainEdits: e.target.checked })} />
              Highlight gain edits (ducks, mutes, fades)
            </label>
            <div className="space-y-1.5 border-t border-line pt-2 text-muted">
              <div className="flex items-center gap-2"><span className="h-3 w-0.5 bg-[#e6e9ef]" />Tick on the top bar: a cut (audio removed)</div>
              <div className="flex items-center gap-2"><span className="h-3 w-3 rounded-sm bg-accent/45" />Dimmer waveform: turned down (breath, bump)</div>
              <div className="flex items-center gap-2"><span className="h-3 w-3 rounded-sm bg-[#8a93a3]/40" />Grey waveform: muted</div>
              <div className="flex items-center gap-2"><span className="h-0.5 w-3 bg-[#facc15]" />Yellow line: the volume change (when zoomed in)</div>
              <div className="flex items-center gap-2"><span className="h-3 w-0.5 bg-accent" />Full-height line: start/end of audio</div>
              <div className="flex items-center gap-2"><span className="h-3 w-3 rounded-sm bg-warn" />Orange marker: from the WAV file; blue: yours</div>
            </div>
            <p className="text-[11px] text-muted">Hover the waveform to see what any edit is.</p>
          </div>
        </>
      )}
    </div>
  );
}

function TrackLane({ track, index, words, peaksVersion, onPointerDown, dragClip }: {
  track: Track;
  index: number;
  words?: TimelineWord[];
  peaksVersion: number;
  onPointerDown: (e: React.PointerEvent, track: Track, index: number) => void;
  dragClip?: { clipId: string; offset: number };
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const view = useEditor((s) => s.view);
  const sr = useEditor((s) => s.project!.sampleRate);
  const selected = useEditor((s) => s.selection.trackIds.includes(track.id));
  const display = useEditor((s) => s.display);
  const [detail, setDetail] = useState<DetailData>();

  // Fetch raw samples when zoomed in past the peak resolution.
  useEffect(() => {
    if (view.spp >= 256) {
      setDetail(undefined);
      return;
    }
    let cancelled = false;
    const engine = getEngine();
    const t0 = view.scroll;
    const t1 = view.scroll + view.width * view.spp;
    void (async () => {
      const clips = new Map<string, { srcStart: number; data: Float32Array[] }>();
      for (const c of track.clips) {
        const a = Math.max(t0, c.start);
        const b = Math.min(t1, clipEnd(c));
        if (b <= a) continue;
        const src = engine.get(c.sourceId);
        if (!src) continue;
        const s0 = Math.floor(c.srcStart + (a - c.start));
        const data = await src.read(s0, Math.ceil(b - a) + 1, c.channels);
        clips.set(c.id, { srcStart: s0, data });
      }
      if (!cancelled) setDetail({ clips });
    })();
    return () => {
      cancelled = true;
    };
  }, [view.spp, view.scroll, view.width, track.clips]);

  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.max(1, Math.floor(view.width * dpr));
    c.height = Math.floor(track.height * dpr);
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawTrack(g, {
      track, spp: view.spp, scroll: view.scroll, width: view.width, height: track.height,
      peaks: getEngine().peaksBySource(useEditor.getState().project?.sources ?? []), detail, words, sampleRate: sr, selected, dragClip, display,
    });
  }, [track, view, detail, words, sr, selected, peaksVersion, dragClip, display]);

  return (
    <canvas
      ref={ref}
      className="block"
      style={{ width: view.width, height: track.height }}
      onPointerDown={(e) => onPointerDown(e, track, index)}
      onPointerMove={(e) => {
        if (e.buttons) return;
        const el = e.currentTarget;
        const t = view.scroll + (e.clientX - el.getBoundingClientRect().left) * view.spp;
        const tip = describeAt(track, t, view.spp, sr);
        if (el.title !== tip) el.title = tip;
      }}
      onDoubleClick={(e) => {
        const rect = (e.target as HTMLElement).getBoundingClientRect();
        const t = view.scroll + (e.clientX - rect.left) * view.spp;
        const clip = track.clips.find((c) => t >= c.start && t < clipEnd(c));
        if (clip) setSelection({ start: clip.start, end: clipEnd(clip), trackIds: [track.id] });
      }}
    />
  );
}

/* ------------------------------------------------ timeline ------------------------------------------------ */

function snapCandidates(p: Project, cursor: number): number[] {
  const out = [0, cursor, ...p.markers.map((m) => m.time)];
  for (const t of p.tracks) for (const c of t.clips) out.push(c.start, clipEnd(c));
  return out;
}

export function Timeline() {
  const project = useEditor((s) => s.project)!;
  const view = useEditor((s) => s.view);
  const selection = useEditor((s) => s.selection);
  const detections = useEditor((s) => s.detections);
  const transcripts = useEditor((s) => s.transcripts);
  const peaksVersion = usePeaksVersion();
  const scrollRef = useRef<HTMLDivElement>(null);
  const lanesRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const rulerPlayheadRef = useRef<HTMLDivElement>(null);
  const [dragClip, setDragClip] = useState<{ trackId: string; clipId: string; offset: number } | null>(null);

  const wordsByTrack = useMemo(() => {
    const m = new Map<string, TimelineWord[]>();
    if (!Object.keys(transcripts).length) return m;
    for (const w of timelineWords(project, transcripts)) {
      if (!m.has(w.trackId)) m.set(w.trackId, []);
      m.get(w.trackId)!.push(w);
    }
    return m;
  }, [project, transcripts]);

  // Track the lane width.
  useEffect(() => {
    const el = lanesRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const w = Math.max(100, Math.floor(el.clientWidth - HEADER_W));
      if (w !== useEditor.getState().view.width) setView({ width: w });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Playhead (rAF, no React re-render).
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const st = useEditor.getState();
      const pos = getEngine().player.position();
      for (const el of [playheadRef.current, rulerPlayheadRef.current]) {
        if (!el) continue;
        if (pos === null) {
          el.style.display = "none";
        } else {
          const x = (pos - st.view.scroll) / st.view.spp;
          el.style.display = x >= 0 && x <= st.view.width ? "block" : "none";
          el.style.transform = `translateX(${x}px)`;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  // Wheel: Ctrl = zoom at mouse, Shift / horizontal = scroll time, else vertical scroll.
  useEffect(() => {
    const el = scrollRef.current?.parentElement;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left - HEADER_W;
      const v = useEditor.getState().view;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        if (x < 0) return;
        zoom(Math.pow(1.0018, -e.deltaY), v.scroll + x * v.spp);
      } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        setView({ scroll: v.scroll + d * v.spp });
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const xToTime = useCallback((clientX: number, el: HTMLElement) => {
    const v = useEditor.getState().view;
    const rect = el.getBoundingClientRect();
    return Math.max(0, v.scroll + (clientX - rect.left) * v.spp);
  }, []);

  const snap = useCallback((t: number, alt: boolean) => {
    if (alt) return t;
    const st = useEditor.getState();
    let best = t;
    let bestD = SNAP_PX * st.view.spp;
    for (const c of snapCandidates(st.project!, st.selection.start)) {
      const d = Math.abs(c - t);
      if (d < bestD) {
        best = c;
        bestD = d;
      }
    }
    return best;
  }, []);

  const trackIndexAtY = useCallback((clientY: number) => {
    const el = scrollRef.current;
    const p = useEditor.getState().project!;
    if (!el) return 0;
    const y = clientY - el.getBoundingClientRect().top + el.scrollTop;
    let acc = 0;
    for (let i = 0; i < p.tracks.length; i++) {
      acc += p.tracks[i].height + 1;
      if (y < acc) return i;
    }
    return p.tracks.length - 1;
  }, []);

  const onLaneDown = useCallback(
    (e: React.PointerEvent, track: Track, index: number) => {
      if (e.button !== 0) return;
      const el = e.currentTarget as HTMLElement;
      const rect = el.getBoundingClientRect();
      const t = xToTime(e.clientX, el);
      const st = useEditor.getState();
      const y = e.clientY - rect.top;

      // Clip header → drag clip in time.
      const clip = track.clips.find((c) => t >= c.start && t < clipEnd(c));
      if (clip && y < CLIP_HEADER_H) {
        const startX = e.clientX;
        el.setPointerCapture(e.pointerId);
        const move = (ev: PointerEvent) => setDragClip({ trackId: track.id, clipId: clip.id, offset: Math.round((ev.clientX - startX) * st.view.spp) });
        const up = (ev: PointerEvent) => {
          el.removeEventListener("pointermove", move);
          el.removeEventListener("pointerup", up);
          setDragClip(null);
          const offset = Math.round((ev.clientX - startX) * st.view.spp);
          if (Math.abs(ev.clientX - startX) > 2) commit("Move clip", (p) => moveClip(p, track.id, clip.id, clip.start + offset));
        };
        el.addEventListener("pointermove", move);
        el.addEventListener("pointerup", up);
        return;
      }

      // Selection drag.
      const anchor = e.shiftKey ? (Math.abs(t - st.selection.start) < Math.abs(t - st.selection.end) ? st.selection.end : st.selection.start) : snap(t, e.altKey);
      const anchorTrack = index;
      let trackIds = e.ctrlKey || e.metaKey
        ? st.selection.trackIds.includes(track.id) ? st.selection.trackIds.filter((x) => x !== track.id) : [...st.selection.trackIds, track.id]
        : [track.id];
      if (e.shiftKey) {
        trackIds = Array.from(new Set([...st.selection.trackIds, track.id]));
        setSelection({ start: Math.min(anchor, t), end: Math.max(anchor, t), trackIds });
      } else {
        setSelection({ start: anchor, end: anchor, trackIds });
      }
      let moved = false;
      const startX = e.clientX;
      el.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) => {
        if (Math.abs(ev.clientX - startX) > 2) moved = true;
        if (!moved && !e.shiftKey) return;
        const tt = snap(xToTime(ev.clientX, el), ev.altKey);
        const ti = trackIndexAtY(ev.clientY);
        const p = useEditor.getState().project!;
        const ids = e.ctrlKey || e.metaKey ? trackIds : p.tracks.slice(Math.min(ti, anchorTrack), Math.max(ti, anchorTrack) + 1).map((x) => x.id);
        setSelection({ start: Math.min(anchor, tt), end: Math.max(anchor, tt), trackIds: ids });
        // Auto-scroll when dragging past the edges.
        const r = el.getBoundingClientRect();
        const v = useEditor.getState().view;
        if (ev.clientX > r.right - 10) setView({ scroll: v.scroll + 20 * v.spp });
        else if (ev.clientX < r.left + 10) setView({ scroll: v.scroll - 20 * v.spp });
      };
      const up = () => {
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        if (!moved && !e.shiftKey && useEditor.getState().playing) seekTo(anchor);
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
    },
    [snap, trackIndexAtY, xToTime],
  );

  const onRulerDown = useCallback(
    (e: React.PointerEvent) => {
      const el = e.currentTarget as HTMLElement;
      const t = snap(xToTime(e.clientX, el), e.altKey);
      const p = useEditor.getState().project!;
      const all = p.tracks.map((x) => x.id);
      let moved = false;
      const startX = e.clientX;
      el.setPointerCapture(e.pointerId);
      const move = (ev: PointerEvent) => {
        if (Math.abs(ev.clientX - startX) > 3) moved = true;
        if (!moved) return;
        const tt = snap(xToTime(ev.clientX, el), ev.altKey);
        setSelection({ start: Math.min(t, tt), end: Math.max(t, tt), trackIds: all });
      };
      const up = () => {
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        if (!moved) {
          if (useEditor.getState().playing) seekTo(t);
          else setCursor(t);
        }
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
    },
    [snap, xToTime],
  );

  const selX0 = (selection.start - view.scroll) / view.spp;
  const selX1 = (selection.end - view.scroll) / view.spp;
  const hasRange = selection.end > selection.start;
  const projectEnd = projectLength(project);

  // vertical offsets for per-track overlays
  const trackTops: number[] = [];
  {
    let acc = 0;
    for (const t of project.tracks) {
      trackTops.push(acc);
      acc += t.height + 1;
    }
  }
  const selTracks = new Set(selection.trackIds.length ? selection.trackIds : project.tracks.map((t) => t.id));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Overview />
      <div className="flex shrink-0 border-b border-line">
        <div className="flex shrink-0 items-end border-r border-line bg-panel px-2 pb-1 text-[11px] text-muted" style={{ width: HEADER_W }}>
          <ViewMenu markerCount={project.markers.length} />
        </div>
        <div className="relative min-w-0 flex-1 overflow-hidden">
          <Ruler onPointerDown={onRulerDown} />
          <MarkerLane />
          {hasRange && (
            <div className="pointer-events-none absolute top-0 bg-accent/20" style={{ left: selX0, width: Math.max(1, selX1 - selX0), height: RULER_H }} />
          )}
          <div ref={rulerPlayheadRef} className="pointer-events-none absolute top-0 left-0 h-full w-[2px] bg-white" style={{ display: "none" }} />
        </div>
      </div>

      <div ref={lanesRef} className="relative min-h-0 flex-1">
        <div ref={scrollRef} className="absolute inset-0 overflow-y-auto overflow-x-hidden">
          <div className="relative">
            {project.tracks.map((t, i) => (
              <div key={t.id} className="flex border-b border-line" style={{ height: t.height + 1 }}>
                <TrackHeader track={t} index={i} />
                <TrackLane
                  track={t}
                  index={i}
                  words={wordsByTrack.get(t.id)}
                  peaksVersion={peaksVersion}
                  onPointerDown={onLaneDown}
                  dragClip={dragClip?.trackId === t.id ? dragClip : undefined}
                />
              </div>
            ))}
            {project.tracks.length === 0 && (
              <div className="flex h-60 items-center justify-center text-muted">Drop audio files here to add tracks.</div>
            )}

            {/* overlays */}
            <div className="pointer-events-none absolute top-0 bottom-0 overflow-hidden" style={{ left: HEADER_W, width: view.width }}>
              {/* end of project */}
              {(projectEnd - view.scroll) / view.spp < view.width && (
                <div className="absolute top-0 bottom-0 bg-black/30" style={{ left: Math.max(0, (projectEnd - view.scroll) / view.spp), right: 0 }} />
              )}
              {/* detections */}
              {detections.map((d) => {
                const x0 = (d.start - view.scroll) / view.spp;
                const x1 = (d.end - view.scroll) / view.spp;
                if (x1 < 0 || x0 > view.width) return null;
                const rgb = DETECTION_COLORS[d.kind];
                const lanes = d.trackIds.length ? d.trackIds.map((id) => project.tracks.findIndex((t) => t.id === id)).filter((i) => i >= 0) : null;
                const style = (top: number, height: number) => ({
                  left: x0, width: Math.max(2, x1 - x0), top, height,
                  background: d.enabled ? `rgba(${rgb},0.22)` : `repeating-linear-gradient(45deg, rgba(${rgb},0.08) 0 4px, transparent 4px 8px)`,
                  borderLeft: `1px solid rgba(${rgb},0.8)`, borderRight: `1px solid rgba(${rgb},0.8)`,
                });
                if (!lanes) {
                  return (
                    <div key={d.id} className="absolute" style={style(0, trackTops.length ? trackTops[trackTops.length - 1] + project.tracks[project.tracks.length - 1].height : 0)}>
                      {d.kind === "silence" && d.cutStart !== undefined && (
                        <div
                          className="absolute top-0 bottom-0"
                          style={{
                            left: (d.cutStart - d.start) / view.spp,
                            width: Math.max(1, (d.cutEnd! - d.cutStart) / view.spp),
                            background: d.enabled ? `rgba(${rgb},0.25)` : "transparent",
                          }}
                        />
                      )}
                    </div>
                  );
                }
                return lanes.map((li) => <div key={`${d.id}-${li}`} className="absolute" style={style(trackTops[li] + CLIP_HEADER_H, project.tracks[li].height - CLIP_HEADER_H)} />);
              })}
              {/* selection */}
              {hasRange &&
                project.tracks.map((t, i) =>
                  selTracks.has(t.id) ? (
                    <div key={t.id} className="absolute bg-accent/20 ring-1 ring-inset ring-accent/50" style={{ left: selX0, width: Math.max(1, selX1 - selX0), top: trackTops[i], height: t.height }} />
                  ) : null,
                )}
              {/* cursor */}
              {!hasRange && selX0 >= 0 && selX0 <= view.width && (
                <div className="absolute top-0 bottom-0 w-px bg-accent" style={{ left: selX0 }} />
              )}
              <div ref={playheadRef} className="absolute top-0 left-0 bottom-0 w-[2px] bg-white shadow-[0_0_6px_rgba(255,255,255,0.6)]" style={{ display: "none" }} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

