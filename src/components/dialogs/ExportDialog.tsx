"use client";
import { useState } from "react";
import type { ExportOptions } from "@/lib/audio/export";
import { projectLength } from "@/lib/project/ops";
import { exportAudio, fmtClock, fmtLufs } from "@/state/actions";
import { useEditor } from "@/state/store";
import { Button, Field, Modal, Select, Toggle } from "../ui";

export function ExportDialog() {
  const project = useEditor((s) => s.project)!;
  const selection = useEditor((s) => s.selection);
  const close = () => useEditor.setState({ dialog: null });
  const [format, setFormat] = useState<"mp3" | "wav">("mp3");
  const [bits, setBits] = useState<16 | 24 | 32>(24);
  const [float, setFloat] = useState(false);
  const [kbps, setKbps] = useState(128);
  const [mono, setMono] = useState(false);
  const [onlySel, setOnlySel] = useState(false);
  const [markers, setMarkers] = useState(true);
  const [name, setName] = useState(project.name);
  const [artist, setArtist] = useState("");
  const [album, setAlbum] = useState("");

  const hasSel = selection.end > selection.start;
  const len = onlySel && hasSel ? selection.end - selection.start : projectLength(project);
  const seconds = len / project.sampleRate;
  const estMB = format === "mp3" ? (kbps * 1000 * seconds) / 8 / 1e6 : (seconds * project.sampleRate * (mono ? 1 : 2) * (float ? 4 : bits / 8)) / 1e6;
  const m = project.master;

  const go = () => {
    const opts: ExportOptions = {
      format, bitsPerSample: bits, float, mp3Kbps: kbps, mono,
      range: onlySel && hasSel ? { start: selection.start, end: selection.end } : undefined,
      includeMarkers: markers, title: name, artist: artist || undefined, album: album || undefined,
    };
    close();
    void exportAudio(opts, `${name.replace(/[\\/:*?"<>|]/g, "_")}.${format}`);
  };

  return (
    <Modal
      title="Export"
      onClose={close}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" onClick={go}>Export {format.toUpperCase()}</Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="File name / episode title">
          <input className="h-8 w-full rounded-md border border-line bg-panel2 px-2 outline-none focus:border-accent" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Format">
          <Select value={format} onChange={setFormat} options={[{ value: "mp3", label: "MP3 (for publishing)" }, { value: "wav", label: "WAV (lossless master)" }]} />
        </Field>
        {format === "mp3" ? (
          <>
            <Field label="Bitrate">
              <Select value={kbps} onChange={setKbps} options={[64, 96, 128, 160, 192, 256, 320].map((v) => ({ value: v, label: `${v} kbps${v === 128 ? " (typical stereo)" : v === 64 ? " (typical mono)" : ""}` }))} />
            </Field>
            <Field label="Artist / show">
              <input className="h-8 w-full rounded-md border border-line bg-panel2 px-2 outline-none focus:border-accent" value={artist} onChange={(e) => setArtist(e.target.value)} />
            </Field>
            <Field label="Album / podcast name">
              <input className="h-8 w-full rounded-md border border-line bg-panel2 px-2 outline-none focus:border-accent" value={album} onChange={(e) => setAlbum(e.target.value)} />
            </Field>
          </>
        ) : (
          <Field label="Bit depth">
            <Select
              value={float ? 32.5 : bits}
              onChange={(v) => { if (v === 32.5) { setFloat(true); setBits(32); } else { setFloat(false); setBits(v as 16 | 24); } }}
              options={[{ value: 16, label: "16-bit (dithered)" }, { value: 24, label: "24-bit" }, { value: 32.5, label: "32-bit float" }]}
            />
          </Field>
        )}
      </div>
      <div className="mt-4 space-y-2">
        <Toggle checked={mono} onChange={setMono} label="Mono (half the size; target −19 LUFS when mastering for mono)" />
        <Toggle checked={markers} onChange={setMarkers} label={format === "mp3" ? `Embed ${project.markers.length} markers as chapters (ID3)` : `Include ${project.markers.length} markers as cue points`} />
        <Toggle checked={onlySel && hasSel} onChange={setOnlySel} label={hasSel ? `Only the selection (${fmtClock((selection.end - selection.start) / project.sampleRate)})` : "Only the selection (nothing selected)"} />
      </div>
      <div className="mt-4 rounded-lg border border-line bg-panel2 px-3 py-2 text-xs text-muted">
        Length {fmtClock(seconds)} · about {estMB.toFixed(0)} MB · master {m.gainDb >= 0 ? "+" : ""}{m.gainDb.toFixed(1)} dB, limiter {m.limiter.enabled ? `${m.limiter.ceilingDb} dB` : "off"}
        {m.measuredLufs !== undefined && ` · last measured ${fmtLufs(m.measuredLufs)} LUFS`}
      </div>
    </Modal>
  );
}
