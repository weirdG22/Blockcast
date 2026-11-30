"use client";
import { useRef } from "react";
import { removeMarker, updateMarker } from "@/lib/project/ops";
import { addMarkerAt, exportMarkers, fmtClock, importLabelFile, seekTo } from "@/state/actions";
import { commit, setCursor, useEditor } from "@/state/store";
import { Button, Section } from "../ui";

export function MarkersPanel() {
  const markers = useEditor((s) => s.project!.markers);
  const sr = useEditor((s) => s.project!.sampleRate);
  const cursor = useEditor((s) => s.selection.start);
  const fileRef = useRef<HTMLInputElement>(null);

  return (
    <div>
      <Section
        title={`Markers (${markers.length})`}
        right={<Button size="sm" onClick={() => addMarkerAt(cursor)}>+ At cursor</Button>}
      >
        <p className="text-[11px] text-muted">
          Markers from RØDECaster WAVs appear in orange. Press <span className="kbd">M</span> / <span className="kbd">Ctrl+B</span> to add one,{" "}
          <span className="kbd">Tab</span> / <span className="kbd">Shift+Tab</span> to jump between them. They move with ripple edits.
        </p>
      </Section>
      <ul className="divide-y divide-line">
        {markers.map((m) => (
          <li key={m.id} className="group flex items-center gap-2 px-3 py-1.5 hover:bg-panel2">
            <span className="h-3 w-1 rounded" style={{ background: m.color }} />
            <button
              className="w-[86px] shrink-0 text-left font-mono text-[11px] text-accent hover:underline"
              onClick={() => {
                setCursor(m.time);
                seekTo(m.time);
              }}
            >
              {fmtClock(m.time / sr)}
            </button>
            <input
              className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 text-xs outline-none hover:border-line focus:border-accent"
              defaultValue={m.label}
              key={m.label}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v && v !== m.label) commit("Rename marker", (p) => updateMarker(p, m.id, { label: v }), { timeline: false });
              }}
              onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            />
            <button
              className="invisible text-muted hover:text-danger group-hover:visible"
              title="Delete marker"
              onClick={() => commit("Delete marker", (p) => removeMarker(p, m.id), { timeline: false })}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <Section title="Import / export">
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => exportMarkers("youtube")} title="00:00 Title — paste into YouTube/Spotify descriptions">Chapters (text)</Button>
          <Button size="sm" onClick={() => exportMarkers("audacity")}>Audacity labels</Button>
          <Button size="sm" onClick={() => exportMarkers("csv")}>CSV</Button>
          <Button size="sm" onClick={() => fileRef.current?.click()}>Import label file…</Button>
        </div>
        <p className="text-[11px] text-muted">MP3 exports embed markers as podcast chapters; WAV exports keep them as cue markers.</p>
        <input
          ref={fileRef}
          type="file"
          accept=".txt,.tsv"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) void importLabelFile(f);
          }}
        />
      </Section>
    </div>
  );
}
