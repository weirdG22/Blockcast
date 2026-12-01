"use client";
import { useEffect, useState } from "react";
import { getCache, type MediaMapEntry } from "@/lib/storage/local";
import { fmtClock } from "@/state/actions";
import { locateOne } from "@/state/media";
import { useEditor } from "@/state/store";
import { Button, Section } from "../ui";

function whereText(e: MediaMapEntry | undefined, converted: boolean): string {
  if (!e) return converted ? "Decoded copy in this computer's cache" : "Not located on this computer";
  switch (e.location.kind) {
    case "path":
      return e.location.path;
    case "handle":
      return `${e.location.handle.name} (on disk)`;
    case "opfs":
      return e.location.dir === "converted" ? "Decoded copy in this computer's cache" : "Copy kept inside this browser";
  }
}

export function InfoPanel() {
  const project = useEditor((s) => s.project)!;
  const doc = useEditor((s) => s.doc);
  const missing = useEditor((s) => s.missingMedia);
  const [media, setMedia] = useState<Record<string, MediaMapEntry>>({});
  const [usage, setUsage] = useState<{ usage: number; quota: number }>();
  useEffect(() => {
    void getCache().then(async (c) => {
      setMedia(Object.fromEntries((await c.mediaForProject(project.id)).map((e) => [e.sourceId, e])));
      setUsage(await c.estimate());
    });
  }, [project.id, project.sources.length, missing.length]);

  return (
    <div>
      <Section title="Project">
        <dl className="grid grid-cols-[110px_1fr] gap-y-0.5 text-xs">
          <dt className="text-muted">Saved in</dt>
          <dd className="break-words">{doc?.kind === "browser" ? "This browser" : doc?.label}</dd>
          {project.savedBy && (
            <>
              <dt className="text-muted">Last saved on</dt>
              <dd>{project.savedBy.name}</dd>
            </>
          )}
          {doc?.kind !== "browser" && (
            <>
              <dt className="text-muted">Revision</dt>
              <dd>{project.revision ?? 0}</dd>
            </>
          )}
        </dl>
      </Section>
      {project.sources.map((s) => {
        const isMissing = missing.some((m) => m.meta.id === s.id);
        return (
          <Section key={s.id} title={s.original?.name ?? s.originalName}>
            <dl className="grid grid-cols-[110px_1fr] gap-y-0.5 text-xs">
              <dt className="text-muted">On this computer</dt>
              <dd className={isMissing ? "text-warn" : "break-words"}>
                {isMissing ? "Missing" : whereText(media[s.id], !!s.original && !s.original.direct)}
                <Button size="sm" variant="ghost" className="ml-1" onClick={() => void locateOne(s)}>
                  {isMissing ? "Locate…" : "Change…"}
                </Button>
              </dd>
              <dt className="text-muted">Format</dt>
              <dd>{s.converted ? "Decoded to 32-bit float WAV" : `${s.bitsPerSample}-bit ${s.format === "float" ? "float" : "PCM"}`}</dd>
              <dt className="text-muted">Sample rate</dt>
              <dd>{s.sampleRate} Hz</dd>
              <dt className="text-muted">Channels</dt>
              <dd>{s.channels}</dd>
              <dt className="text-muted">Duration</dt>
              <dd>{fmtClock(s.frames / s.sampleRate)}</dd>
              {s.original && (
                <>
                  <dt className="text-muted">Fingerprint</dt>
                  <dd className="font-mono text-[11px]" title="Identifies this recording on any computer, even if renamed">
                    {s.original.fingerprint.slice(0, 16)}
                  </dd>
                </>
              )}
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
        );
      })}
      <Section title="Local cache">
        <p className="text-xs text-muted">
          Waveforms, decoded MP3/M4A copies and where each recording lives on this computer are kept locally and never synced.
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
