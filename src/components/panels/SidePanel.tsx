"use client";
import { useEditor, type Panel } from "@/state/store";
import { cx } from "../ui";
import { CleanupPanel } from "./CleanupPanel";
import { EffectsPanel } from "./EffectsPanel";
import { HistoryPanel } from "./HistoryPanel";
import { InfoPanel } from "./InfoPanel";
import { MarkersPanel } from "./MarkersPanel";
import { TranscriptPanel } from "./TranscriptPanel";

const TABS: { id: Panel; label: string }[] = [
  { id: "markers", label: "Markers" },
  { id: "cleanup", label: "Clean up" },
  { id: "transcript", label: "Transcript" },
  { id: "effects", label: "Effects" },
  { id: "history", label: "History" },
  { id: "info", label: "Info" },
];

export function SidePanel() {
  const panel = useEditor((s) => s.panel);
  const open = useEditor((s) => s.panelOpen);
  if (!open) {
    return (
      <button
        className="w-6 shrink-0 border-l border-line bg-panel text-muted hover:text-text"
        title="Show side panel"
        onClick={() => useEditor.setState({ panelOpen: true })}
      >
        ‹
      </button>
    );
  }
  return (
    <aside className="flex w-[370px] shrink-0 flex-col border-l border-line bg-panel">
      <nav className="flex shrink-0 flex-wrap items-center border-b border-line no-select">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={cx("px-2.5 py-2 text-xs", panel === t.id ? "border-b-2 border-accent text-text" : "text-muted hover:text-text")}
            onClick={() => useEditor.setState({ panel: t.id })}
          >
            {t.label}
          </button>
        ))}
        <button className="ml-auto px-2 text-muted hover:text-text" title="Hide side panel" onClick={() => useEditor.setState({ panelOpen: false })}>›</button>
      </nav>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {panel === "markers" && <MarkersPanel />}
        {panel === "cleanup" && <CleanupPanel />}
        {panel === "transcript" && <TranscriptPanel />}
        {panel === "effects" && <EffectsPanel />}
        {panel === "history" && <HistoryPanel />}
        {panel === "info" && <InfoPanel />}
      </div>
    </aside>
  );
}
