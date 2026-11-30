"use client";
import { useEffect, useState } from "react";
import { getStorage } from "@/lib/storage/local";
import { fmtClock } from "@/state/actions";
import { useEditor } from "@/state/store";
import { Section } from "../ui";

export function InfoPanel() {
  const project = useEditor((s) => s.project)!;
  const [usage, setUsage] = useState<{ usage: number; quota: number }>();
  useEffect(() => {
    void getStorage().then((s) => s.estimate()).then(setUsage);
  }, [project.sources.length]);

  return (
    <div>
      {project.sources.map((s) => (
        <Section key={s.id} title={s.originalName}>
          <dl className="grid grid-cols-[110px_1fr] gap-y-0.5 text-xs">
            <dt className="text-muted">Format</dt>
            <dd>{s.converted ? "Converted to 32-bit float WAV" : `${s.bitsPerSample}-bit ${s.format === "float" ? "float" : "PCM"}`}</dd>
            <dt className="text-muted">Sample rate</dt>
            <dd>{s.sampleRate} Hz</dd>
            <dt className="text-muted">Channels</dt>
            <dd>{s.channels}</dd>
            <dt className="text-muted">Duration</dt>
            <dd>{fmtClock(s.frames / s.sampleRate)}</dd>
            {s.channelPeakDb && (
              <>
                <dt className="text-muted">Channel peaks</dt>
                <dd className="font-mono text-[11px]">{s.channelPeakDb.map((d) => (d > -119 ? d.toFixed(1) : "−∞")).join(" / ")} dBFS</dd>
              </>
            )}
            {s.bextDescription && (
              <>
                <dt className="text-muted">BWF description</dt>
                <dd className="break-words">{s.bextDescription}</dd>
              </>
            )}
            <dt className="text-muted">RIFF chunks</dt>
            <dd className="font-mono text-[11px] break-words" title="Markers are read from cue/LIST(adtl)/iXML chunks">
              {s.chunks.map((c) => `${c.id.trim()}(${c.size > 1e6 ? `${(c.size / 1e6).toFixed(0)}MB` : c.size})`).join(" ")}
            </dd>
          </dl>
        </Section>
      ))}
      <Section title="Storage">
        <p className="text-xs text-muted">
          Audio is stored privately in this browser (Origin Private File System). Clearing site data deletes projects.
        </p>
        {usage && (
          <p className="text-xs">
            {(usage.usage / 1e9).toFixed(2)} GB used of {(usage.quota / 1e9).toFixed(0)} GB available
          </p>
        )}
      </Section>
    </div>
  );
}
