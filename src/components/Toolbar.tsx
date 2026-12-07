"use client";
import { useEffect, useRef, useState } from "react";
import { getEngine } from "@/lib/engine";
import { fmtClock, fmtLufs, play, runAction, stop } from "@/state/actions";
import { commit, useEditor } from "@/state/store";
import { closeDocument, saveNow } from "@/state/document";
import { canUseFolders } from "@/lib/desktop";
import {
  IconBack, IconExport, IconFit, IconKeyboard, IconLink, IconLoop, IconPlay, IconRedo, IconScissors, IconSkipEnd,
  IconSkipStart, IconSliders, IconStop, IconTranscript, IconUndo, IconZoomIn, IconZoomOut,
} from "./icons";
import { Button } from "./ui";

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
          g.fillStyle = "#1c2438";
          g.fillRect(0, y, w, bh);
          const grad = g.createLinearGradient(0, 0, w, 0);
          grad.addColorStop(0, "#34d399");
          grad.addColorStop(0.75, "#34d399");
          grad.addColorStop(0.9, "#facc15");
          grad.addColorStop(1, "#f87171");
          g.fillStyle = grad;
          g.fillRect(0, y, disp[ch] * w, bh);
          g.fillStyle = hold[ch] > 0.98 ? "#f87171" : "#e7eaf4";
          g.fillRect(hold[ch] * w - 1, y, 2, bh);
        }
        // -18, -12, -6 ticks
        g.fillStyle = "#080c19";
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

/** Where the project lives and whether it is saved; also flags missing audio. */
function DocStatus() {
  const doc = useEditor((s) => s.doc);
  const missing = useEditor((s) => s.missingMedia.length);
  if (!doc) return null;
  const time = doc.savedAt ? new Date(doc.savedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  let state: string;
  let tone = "text-muted";
  if (doc.readOnly) {
    state = "Read-only";
    tone = "text-warn";
  } else if (doc.kind === "browser") state = "In this browser";
  else if (doc.saving) state = "Saving…";
  else if (doc.dirty) {
    state = "Unsaved changes";
    tone = "text-warn";
  } else state = time ? `Saved ${time}` : "Saved";
  return (
    <div className="flex items-center gap-1.5">
      <button
        className="flex h-7 items-center gap-1.5 rounded-md border border-line bg-panel2 px-2 text-[11px] leading-none hover:border-[#354166]"
        title={doc.kind === "browser" ? (canUseFolders ? "Stored inside this browser. Click to save as a project folder you can sync." : "Stored inside this browser") : `Project folder: ${doc.label}${doc.savedBy ? ` · last saved on ${doc.savedBy}` : ""}
Ctrl+S saves now.`}
        onClick={() => void saveNow()}
      >
        <span className={tone}>{state}</span>
        {doc.kind === "browser" && canUseFolders && <span className="text-accent">· Save to folder…</span>}
      </button>
      {missing > 0 && (
        <button
          className="flex h-7 items-center rounded-md border border-danger/40 bg-danger/15 px-2 text-[11px] leading-none text-danger hover:bg-danger/25"
          onClick={() => useEditor.setState({ dialog: "locate" })}
        >
          {missing} recording{missing === 1 ? "" : "s"} missing
        </button>
      )}
    </div>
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

  const icon = "w-8 px-0";
  return (
    <div className="flex h-14 min-w-0 shrink-0 items-center gap-1.5 overflow-x-auto overflow-y-hidden border-b border-line bg-panel px-3 no-select [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>*]:shrink-0">
      <Button variant="ghost" className={icon} onClick={() => { stop(); void closeDocument(); }} title="Back to projects"><IconBack /></Button>
      <ProjectName />
      <DocStatus />
      <div className="mx-1.5 h-8 w-px bg-line" />
      <Button variant="ghost" className={icon} title="Skip to start (Home)" onClick={() => runAction("skipStart")}><IconSkipStart /></Button>
      <Button variant="primary" className="w-12 px-0" title="Play / Stop (Space)" onClick={() => (playing ? stop() : void play())}>
        {playing ? <IconStop /> : <IconPlay />}
      </Button>
      <Button variant="ghost" className={icon} title="Loop play (Shift+Space)" onClick={() => runAction("loopPlay")}><IconLoop /></Button>
      <Button variant="ghost" className={icon} title="Skip to end (End)" onClick={() => runAction("skipEnd")}><IconSkipEnd /></Button>
      <Clock />
      <Meters />
      <div className="mx-1.5 h-8 w-px bg-line" />
      <Button variant="ghost" className={icon} disabled={!canUndo} title={`Undo ${undoLabel ?? ""} (Ctrl+Z)`} onClick={() => runAction("undo")}><IconUndo /></Button>
      <Button variant="ghost" className={icon} disabled={!canRedo} title={`Redo ${redoLabel ?? ""} (Ctrl+Y)`} onClick={() => runAction("redo")}><IconRedo /></Button>
      <Button
        variant="toggle"
        active={syncLock}
        title="Sync-lock: cuts and ripple deletes apply to all tracks so multitrack stays aligned (Ctrl+Shift+Y)"
        onClick={() => runAction("toggleSyncLock")}
      >
        <IconLink />
        <span>Sync</span>
      </Button>
      <Button variant="ghost" className={icon} title="Zoom in (Ctrl+1)" onClick={() => runAction("zoomIn")}><IconZoomIn /></Button>
      <Button variant="ghost" className={icon} title="Zoom out (Ctrl+3)" onClick={() => runAction("zoomOut")}><IconZoomOut /></Button>
      <Button variant="ghost" className={icon} title="Fit project (Ctrl+F)" onClick={() => runAction("zoomFit")}><IconFit /></Button>
      <div className="flex-1" />
      <Button title="Find dead air, breaths, bumps and filler words (Ctrl+Alt+C)" onClick={() => runAction("cleanup")}>
        <IconScissors />
        <span className="hidden xl:inline">Clean up</span>
      </Button>
      <Button title="Balance voices and master to podcast loudness (Ctrl+Shift+M)" onClick={() => runAction("podcastMaster")}>
        <IconSliders />
        <span className="hidden xl:inline">Podcast Master</span>
        {measured !== undefined && <span className="rounded bg-ok/15 px-1.5 py-[3px] text-[11px] font-semibold leading-none tabular-nums text-ok">{fmtLufs(measured)} LUFS</span>}
      </Button>
      <Button title="Transcript" onClick={() => useEditor.setState({ panel: "transcript", panelOpen: true })}>
        <IconTranscript />
        <span className="hidden xl:inline">Transcript</span>
      </Button>
      <Button variant="primary" title="Export (Ctrl+Shift+E)" onClick={() => runAction("export")}>
        <IconExport />
        <span>Export</span>
      </Button>
      <Button variant="ghost" className={icon} title="Keyboard shortcuts (?)" onClick={() => runAction("shortcuts")}><IconKeyboard /></Button>
    </div>
  );
}
