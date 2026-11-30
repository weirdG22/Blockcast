"use client";
import { useEffect, useRef, useState } from "react";
import { getEngine } from "@/lib/engine";
import { fmtClock, fmtLufs, play, runAction, stop } from "@/state/actions";
import { closeProject, commit, useEditor } from "@/state/store";
import { Button, cx } from "./ui";

function Clock() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const st = useEditor.getState();
      const sr = st.project?.sampleRate ?? 48000;
      const pos = getEngine().player.position() ?? st.selection.start;
      if (ref.current) ref.current.textContent = fmtClock(pos / sr);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  return <div ref={ref} className="w-[120px] rounded-md border border-line bg-black/40 px-2 py-1 text-center font-mono text-lg tabular-nums text-accent" />;
}

function Meters() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let raf = 0;
    const hold = [0, 0];
    const holdT = [0, 0];
    const disp = [0, 0];
    const draw = () => {
      const c = ref.current;
      if (c) {
        const g = c.getContext("2d")!;
        const w = c.width;
        const h = c.height;
        g.clearRect(0, 0, w, h);
        const m = getEngine().player.meter();
        const now = performance.now();
        for (let ch = 0; ch < 2; ch++) {
          const pk = m ? m.peak[ch] : 0;
          const db = pk > 0 ? 20 * Math.log10(pk) : -90;
          const v = Math.max(0, Math.min(1, (db + 60) / 60));
          disp[ch] = v > disp[ch] ? v : disp[ch] * 0.92;
          if (v >= hold[ch] || now - holdT[ch] > 1500) {
            hold[ch] = v;
            holdT[ch] = now;
          }
          const y = ch * (h / 2) + 1;
          const bh = h / 2 - 2;
          g.fillStyle = "#222833";
          g.fillRect(0, y, w, bh);
          const grad = g.createLinearGradient(0, 0, w, 0);
          grad.addColorStop(0, "#34d399");
          grad.addColorStop(0.75, "#34d399");
          grad.addColorStop(0.9, "#facc15");
          grad.addColorStop(1, "#f87171");
          g.fillStyle = grad;
          g.fillRect(0, y, disp[ch] * w, bh);
          g.fillStyle = hold[ch] > 0.98 ? "#f87171" : "#e6e9ef";
          g.fillRect(hold[ch] * w - 1, y, 2, bh);
        }
        // -18, -12, -6 ticks
        g.fillStyle = "#0f1115";
        for (const d of [-18, -12, -6]) g.fillRect(((d + 60) / 60) * w, 0, 1, h);
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div className="flex flex-col items-stretch" title="Output level (peak), -60…0 dBFS">
      <canvas ref={ref} width={180} height={18} className="rounded" />
      <div className="flex justify-between font-mono text-[9px] text-muted"><span>-60</span><span>-18</span><span>-6</span><span>0</span></div>
    </div>
  );
}

function ProjectName() {
  const name = useEditor((s) => s.project?.name ?? "");
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  if (editing) {
    return (
      <input
        autoFocus
        className="h-7 w-48 rounded border border-accent bg-panel2 px-2 outline-none"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => {
          setEditing(false);
          if (value.trim() && value !== name) commit("Rename project", (p) => ({ ...p, name: value.trim() }), { timeline: false });
        }}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
    );
  }
  return (
    <button className="max-w-56 truncate rounded px-1 font-semibold hover:bg-panel2" title="Rename" onClick={() => { setValue(name); setEditing(true); }}>
      {name}
    </button>
  );
}

export function Toolbar() {
  const playing = useEditor((s) => s.playing);
  const canUndo = useEditor((s) => s.past.length > 0);
  const canRedo = useEditor((s) => s.future.length > 0);
  const syncLock = useEditor((s) => s.project?.syncLock ?? true);
  const measured = useEditor((s) => s.project?.master.measuredLufs);
  const undoLabel = useEditor((s) => s.past[s.past.length - 1]?.label);
  const redoLabel = useEditor((s) => s.future[0]?.label);

  return (
    <div className="flex h-14 min-w-0 shrink-0 items-center gap-2 overflow-x-auto overflow-y-hidden border-b border-line bg-panel px-3 no-select [&>*]:shrink-0">
      <Button variant="ghost" onClick={() => { stop(); void closeProject(); }} title="Back to projects">←</Button>
      <ProjectName />
      <div className="mx-2 h-8 w-px bg-line" />
      <Button variant="ghost" title="Skip to start (Home)" onClick={() => runAction("skipStart")}>⏮</Button>
      <Button
        variant="primary"
        className="w-12"
        title="Play / Stop (Space)"
        onClick={() => (playing ? stop() : void play())}
      >
        {playing ? "■" : "▶"}
      </Button>
      <Button variant="ghost" title="Loop play (Shift+Space)" onClick={() => runAction("loopPlay")}>⟲</Button>
      <Button variant="ghost" title="Skip to end (End)" onClick={() => runAction("skipEnd")}>⏭</Button>
      <Clock />
      <Meters />
      <div className="mx-2 h-8 w-px bg-line" />
      <Button variant="ghost" disabled={!canUndo} title={`Undo ${undoLabel ?? ""} (Ctrl+Z)`} onClick={() => runAction("undo")}>↶</Button>
      <Button variant="ghost" disabled={!canRedo} title={`Redo ${redoLabel ?? ""} (Ctrl+Y)`} onClick={() => runAction("redo")}>↷</Button>
      <Button
        variant="toggle"
        active={syncLock}
        title="Sync-lock: cuts and ripple deletes apply to all tracks so multitrack stays aligned (Ctrl+Shift+Y)"
        onClick={() => runAction("toggleSyncLock")}
      >
        🔗 Sync
      </Button>
      <Button variant="ghost" title="Zoom in (Ctrl+1)" onClick={() => runAction("zoomIn")}>＋</Button>
      <Button variant="ghost" title="Zoom out (Ctrl+3)" onClick={() => runAction("zoomOut")}>－</Button>
      <Button variant="ghost" title="Fit project (Ctrl+F)" onClick={() => runAction("zoomFit")}>⤢</Button>
      <div className="flex-1" />
      <Button title="Find dead air, breaths, bumps and filler words (Ctrl+Shift+C)" onClick={() => runAction("cleanup")}>✂ Clean up</Button>
      <Button title="Balance voices and master to podcast loudness (Ctrl+Shift+M)" onClick={() => runAction("podcastMaster")}>
        🎚 Podcast Master
        {measured !== undefined && <span className={cx("ml-1 font-mono text-[11px]", "text-ok")}>{fmtLufs(measured)} LUFS</span>}
      </Button>
      <Button title="Transcript" onClick={() => useEditor.setState({ panel: "transcript", panelOpen: true })}>📝 Transcript</Button>
      <Button variant="primary" title="Export (Ctrl+Shift+E)" onClick={() => runAction("export")}>Export</Button>
      <Button variant="ghost" title="Keyboard shortcuts (?)" onClick={() => runAction("shortcuts")}>⌨</Button>
    </div>
  );
}
