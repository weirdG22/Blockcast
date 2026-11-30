"use client";
import { useEffect, useRef } from "react";
import { getEngine } from "@/lib/engine";
import { fmtClock } from "@/state/actions";
import { ensureVisible, useEditor } from "@/state/store";
import { SidePanel } from "./panels/SidePanel";
import { Timeline } from "./timeline/Timeline";
import { Toolbar } from "./Toolbar";
import { JobBar } from "./Toasts";

/** Follows the playhead (page-style scrolling like Audacity) and flips `playing` off when playback ends. */
function usePlaybackFollow() {
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const pos = getEngine().player.position();
      if (pos !== null && useEditor.getState().playing) ensureVisible(pos, true);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
}

function StatusBar() {
  const selection = useEditor((s) => s.selection);
  const project = useEditor((s) => s.project)!;
  const savedAt = useEditor((s) => s.savedAt);
  const sr = project.sampleRate;
  const len = selection.end - selection.start;
  const storageOk = useEditor((s) => s.storagePersistent);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.textContent = savedAt ? `Saved ${new Date(savedAt).toLocaleTimeString()}` : "";
  }, [savedAt]);
  return (
    <div className="flex h-7 min-w-0 shrink-0 items-center gap-4 overflow-hidden whitespace-nowrap border-t border-line bg-panel px-3 text-xs leading-none text-muted [&>*]:flex [&>*]:items-center">
      <span>
        {len > 0
          ? `Selection ${fmtClock(selection.start / sr)} – ${fmtClock(selection.end / sr)} (${fmtClock(len / sr)})`
          : `Cursor ${fmtClock(selection.start / sr)}`}
      </span>
      <span>{project.syncLock ? "Sync-lock ON" : "Sync-lock OFF"}</span>
      <span>
        {sr / 1000} kHz · {project.tracks.length} track{project.tracks.length === 1 ? "" : "s"}
      </span>
      <div className="min-w-0 flex-1">
        <JobBar />
      </div>
      {!storageOk && <span className="text-warn">Not persisted</span>}
      <span ref={ref} />
      <span className="gap-1">
        Press <span className="kbd relative top-px leading-none">?</span> for shortcuts
      </span>
    </div>
  );
}

export default function Editor() {
  usePlaybackFollow();
  return (
    <div className="flex h-full w-full min-w-0 flex-col">
      <Toolbar />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <Timeline />
        </div>
        <SidePanel />
      </div>
      <StatusBar />
    </div>
  );
}
