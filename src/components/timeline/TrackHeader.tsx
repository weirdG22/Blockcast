"use client";
import { useState } from "react";
import { updateTrack } from "@/lib/project/ops";
import type { Track } from "@/lib/project/types";
import { beginGesture, commit, endGesture, patchProject, setSelection, useEditor } from "@/state/store";
import { cx } from "../ui";
import { HEADER_W } from "./draw";

export function TrackHeader({ track, index }: { track: Track; index: number }) {
  const selected = useEditor((s) => s.selection.trackIds.includes(track.id));
  const trackCount = useEditor((s) => s.project!.tracks.length);
  const [name, setName] = useState<string | null>(null);
  const fxOn = track.fx.highpass.enabled || track.fx.compressor.enabled || track.fx.eq.enabled || track.fx.gate.enabled || track.fx.inputGainDb !== 0;
  const regions = track.gainRegions.length;

  const set = (label: string, patch: Partial<Track>) => commit(label, (p) => updateTrack(p, track.id, patch), { timeline: false });

  return (
    <div
      className={cx("relative flex shrink-0 flex-col gap-1 border-r border-line px-2 py-1.5 no-select", selected ? "bg-[#1b2230]" : "bg-panel")}
      style={{ width: HEADER_W, height: track.height }}
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).closest("input,button")) return;
        const st = useEditor.getState();
        const ids = e.ctrlKey || e.metaKey
          ? selected ? st.selection.trackIds.filter((x) => x !== track.id) : [...st.selection.trackIds, track.id]
          : [track.id];
        setSelection({ trackIds: ids });
      }}
    >
      <div className="absolute left-0 top-0 h-full w-1" style={{ background: track.color }} />
      <div className="flex items-center gap-1">
        {name !== null ? (
          <input
            autoFocus
            className="h-5 min-w-0 flex-1 rounded border border-accent bg-panel2 px-1 text-xs outline-none"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => {
              if (name.trim() && name !== track.name) set("Rename track", { name: name.trim() });
              setName(null);
            }}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          />
        ) : (
          <button className="min-w-0 flex-1 truncate text-left text-xs font-medium" onDoubleClick={() => setName(track.name)} title="Double-click to rename">
            {track.name}
          </button>
        )}
        <button
          className={cx("h-5 w-5 rounded text-[10px] font-bold", track.mute ? "bg-warn text-black" : "bg-panel2 text-muted hover:text-text")}
          title="Mute"
          onClick={() => set(track.mute ? "Unmute" : "Mute", { mute: !track.mute })}
        >
          M
        </button>
        <button
          className={cx("h-5 w-5 rounded text-[10px] font-bold", track.solo ? "bg-ok text-black" : "bg-panel2 text-muted hover:text-text")}
          title="Solo"
          onClick={() => set(track.solo ? "Unsolo" : "Solo", { solo: !track.solo })}
        >
          S
        </button>
        <button
          className="h-5 w-5 rounded text-muted hover:bg-danger/20 hover:text-danger"
          title="Remove track"
          onClick={() => {
            if (confirm(`Remove track "${track.name}"? (Undo with Ctrl+Z)`)) commit("Remove track", (p) => ({ ...p, tracks: p.tracks.filter((t) => t.id !== track.id) }));
          }}
        >
          ×
        </button>
      </div>
      {track.height >= 70 && (
        <>
          <label className="flex items-center gap-1 text-[10px] text-muted" title="Track volume">
            <span className="w-6">Vol</span>
            <input
              type="range" min={-30} max={18} step={0.5} value={track.gainDb} className="min-w-0 flex-1"
              onChange={(e) => patchProject((p) => updateTrack(p, track.id, { gainDb: Number(e.target.value) }))}
              onPointerDown={beginGesture}
              onPointerUp={() => endGesture("Track volume")}
              onDoubleClick={() => set("Reset volume", { gainDb: 0 })}
            />
            <span className="w-11 text-right font-mono">{track.gainDb > 0 ? "+" : ""}{track.gainDb.toFixed(1)}</span>
          </label>
          <label className="flex items-center gap-1 text-[10px] text-muted" title="Pan (double-click to centre)">
            <span className="w-6">Pan</span>
            <input
              type="range" min={-1} max={1} step={0.05} value={track.pan} className="min-w-0 flex-1"
              onPointerDown={beginGesture}
              onPointerUp={() => endGesture("Pan")}
              onChange={(e) => patchProject((p) => updateTrack(p, track.id, { pan: Number(e.target.value) }))}
              onDoubleClick={() => set("Centre pan", { pan: 0 })}
            />
            <span className="w-11 text-right font-mono">{track.pan === 0 ? "C" : track.pan < 0 ? `L${Math.round(-track.pan * 100)}` : `R${Math.round(track.pan * 100)}`}</span>
          </label>
        </>
      )}
      {track.height >= 96 && (
        <div className="mt-auto flex items-center gap-1 text-[10px]">
          <button
            className={cx("rounded px-1.5 py-[1px]", fxOn ? "bg-accent/20 text-accent" : "bg-panel2 text-muted")}
            onClick={() => {
              setSelection({ trackIds: [track.id] });
              useEditor.setState({ panel: "effects" });
            }}
          >
            FX {fxOn ? "on" : "off"}
          </button>
          {regions > 0 && <span className="text-muted">{regions} gain edit{regions === 1 ? "" : "s"}</span>}
          <span className="ml-auto flex gap-0.5">
            <button className="px-1 text-muted hover:text-text disabled:opacity-30" disabled={index === 0} title="Move up"
              onClick={() => commit("Move track", (p) => { const t = [...p.tracks]; [t[index - 1], t[index]] = [t[index], t[index - 1]]; return { ...p, tracks: t }; }, { timeline: false })}>▲</button>
            <button className="px-1 text-muted hover:text-text disabled:opacity-30" disabled={index === trackCount - 1} title="Move down"
              onClick={() => commit("Move track", (p) => { const t = [...p.tracks]; [t[index + 1], t[index]] = [t[index], t[index + 1]]; return { ...p, tracks: t }; }, { timeline: false })}>▼</button>
          </span>
        </div>
      )}
      {/* resize handle */}
      <div
        className="absolute bottom-0 left-0 h-1.5 w-full cursor-ns-resize hover:bg-accent/40"
        onPointerDown={(e) => {
          e.preventDefault();
          const startY = e.clientY;
          const startH = track.height;
          (e.target as HTMLElement).setPointerCapture(e.pointerId);
          const move = (ev: PointerEvent) => patchProject((p) => updateTrack(p, track.id, { height: Math.max(48, Math.min(480, startH + ev.clientY - startY)) }));
          const up = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
          };
          window.addEventListener("pointermove", move);
          window.addEventListener("pointerup", up);
        }}
      />
    </div>
  );
}
