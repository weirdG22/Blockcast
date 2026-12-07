"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { COVER_MAX, loadCover } from "@/lib/audio/cover";
import type { ExportOptions } from "@/lib/audio/export";
import { cleanTags, SHOW_TAG_KEYS, type CoverArt, type ProjectTags } from "@/lib/audio/tags";
import { projectLength } from "@/lib/project/ops";
import { getCache } from "@/lib/storage/local";
import { exportAudio, fmtClock, fmtLufs } from "@/state/actions";
import { patchProject, toast, useEditor } from "@/state/store";
import { Button, Field, Modal, Select, Toggle } from "../ui";

/** App setting: show details and cover art from the last export, offered for every project. */
const SHOW_SETTING = "exportShow";
type ShowSetting = { tags: Pick<ProjectTags, (typeof SHOW_TAG_KEYS)[number]>; cover?: CoverArt };

const input = "h-8 w-full rounded-md border border-line bg-panel2 px-2 outline-none focus:border-accent";

export function ExportDialog() {
  const project = useEditor((s) => s.project)!;
  const selection = useEditor((s) => s.selection);
  const readOnly = useEditor((s) => !!s.doc?.readOnly);
  const close = () => useEditor.setState({ dialog: null });
  const [format, setFormat] = useState<"mp3" | "wav">("mp3");
  const [bits, setBits] = useState<16 | 24 | 32>(24);
  const [float, setFloat] = useState(false);
  const [kbps, setKbps] = useState(128);
  const [mono, setMono] = useState(false);
  const [onlySel, setOnlySel] = useState(false);
  const [markers, setMarkers] = useState(true);
  const [name, setName] = useState(project.name);
  const [tags, setTags] = useState<ProjectTags>(() => ({ genre: "Podcast", year: String(new Date().getFullYear()), ...project.exportTags }));
  const [cover, setCover] = useState<CoverArt>();
  const coverInput = useRef<HTMLInputElement>(null);
  const set = (k: keyof ProjectTags) => (e: { target: { value: string } }) => setTags((t) => ({ ...t, [k]: e.target.value }));

  // Fill show details this project hasn't set yet from the last export, and bring back the cover.
  useEffect(() => {
    void getCache()
      .then((c) => c.getSetting<ShowSetting>(SHOW_SETTING))
      .then((saved) => {
        if (!saved) return;
        const own = project.exportTags ?? {};
        setTags((t) => {
          const next = { ...t };
          for (const k of SHOW_TAG_KEYS) if (own[k] === undefined && saved.tags[k]) next[k] = saved.tags[k];
          return next;
        });
        if (saved.cover) setCover((c) => c ?? saved.cover);
      });
  }, [project.exportTags]);

  const coverUrl = useMemo(() => (cover ? URL.createObjectURL(new Blob([cover.data as BlobPart], { type: cover.mime })) : undefined), [cover]);
  useEffect(() => () => void (coverUrl && URL.revokeObjectURL(coverUrl)), [coverUrl]);

  const hasSel = selection.end > selection.start;
  const len = onlySel && hasSel ? selection.end - selection.start : projectLength(project);
  const seconds = len / project.sampleRate;
  const coverMB = (cover?.data.byteLength ?? 0) / 1e6;
  const estMB =
    (format === "mp3" ? (kbps * 1000 * seconds) / 8 / 1e6 : (seconds * project.sampleRate * (mono ? 1 : 2) * (float ? 4 : bits / 8)) / 1e6) + coverMB;
  const m = project.master;

  const go = () => {
    const kept = cleanTags(tags);
    if (!readOnly && JSON.stringify(kept) !== JSON.stringify(project.exportTags ?? {})) patchProject((p) => ({ ...p, exportTags: kept }));
    const show: ShowSetting = { tags: {}, cover };
    for (const k of SHOW_TAG_KEYS) if (kept[k]) show.tags[k] = kept[k];
    void getCache().then((c) => c.setSetting(SHOW_SETTING, show));

    const opts: ExportOptions = {
      format, bitsPerSample: bits, float, mp3Kbps: kbps, mono,
      range: onlySel && hasSel ? { start: selection.start, end: selection.end } : undefined,
      includeMarkers: markers,
      tags: cleanTags({ ...kept, title: name, cover }),
    };
    close();
    void exportAudio(opts, `${name.replace(/[\\/:*?"<>|]/g, "_")}.${format}`);
  };

  return (
    <Modal
      title="Export"
      width={640}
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
          <input className={input} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Format">
          <Select value={format} onChange={setFormat} options={[{ value: "mp3", label: "MP3 (for publishing)" }, { value: "wav", label: "WAV (lossless master)" }]} />
        </Field>
        {format === "mp3" ? (
          <Field label="Bitrate">
            <Select value={kbps} onChange={setKbps} options={[64, 96, 128, 160, 192, 256, 320].map((v) => ({ value: v, label: `${v} kbps${v === 128 ? " (typical stereo)" : v === 64 ? " (typical mono)" : ""}` }))} />
          </Field>
        ) : (
          <Field label="Bit depth">
            <Select
              value={float ? 32.5 : bits}
              onChange={(v) => { if (v === 32.5) { setFloat(true); setBits(32); } else { setFloat(false); setBits(v as 16 | 24); } }}
              options={[{ value: 16, label: "16-bit (dithered)" }, { value: 24, label: "24-bit" }, { value: 32.5, label: "32-bit float" }]}
            />
          </Field>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Episode number">
            <input className={input} inputMode="numeric" placeholder="e.g. 42" value={tags.track ?? ""} onChange={set("track")} />
          </Field>
          <Field label="Year">
            <input className={input} inputMode="numeric" value={tags.year ?? ""} onChange={set("year")} />
          </Field>
        </div>
        <div className="col-span-2">
          <Field label="Description / show notes">
            <textarea
              className="min-h-16 w-full resize-y rounded-md border border-line bg-panel2 px-2 py-1.5 outline-none focus:border-accent"
              rows={3}
              value={tags.comment ?? ""}
              onChange={set("comment")}
            />
          </Field>
        </div>
      </div>

      <div className="mt-5 mb-2 flex items-baseline justify-between">
        <h3 className="text-[11px] font-semibold tracking-wider text-muted uppercase">Show details</h3>
        <span className="text-[11px] text-muted">Remembered for your next episode</span>
      </div>
      <div className="flex gap-4">
        <div className="w-28 shrink-0">
          <button
            type="button"
            className="group relative flex aspect-square w-full items-center justify-center overflow-hidden rounded-lg border border-dashed border-line bg-panel2 text-center text-[11px] text-muted hover:border-accent hover:text-text"
            title="Choose cover art (JPEG or PNG, square)"
            onClick={() => coverInput.current?.click()}
          >
            {coverUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={coverUrl} alt="Cover art" className="size-full object-cover" />
            ) : (
              <span className="px-2">Add cover art</span>
            )}
          </button>
          {cover && (
            <div className="mt-1 flex items-center justify-between text-[11px] text-muted">
              <span className={cover.width !== cover.height ? "text-warn" : undefined} title={cover.width !== cover.height ? "Not square: podcast apps will crop it" : undefined}>
                {cover.width}×{cover.height}
              </span>
              <button className="hover:text-text" onClick={() => setCover(undefined)}>Remove</button>
            </div>
          )}
          <input
            ref={coverInput}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void loadCover(f).then(setCover, (err: Error) => toast(`Couldn't read that image: ${err.message}`, "error"));
            }}
          />
        </div>
        <div className="grid flex-1 grid-cols-2 content-start gap-3">
          <Field label="Host / artist">
            <input className={input} value={tags.artist ?? ""} onChange={set("artist")} />
          </Field>
          <Field label="Podcast name (album)">
            <input className={input} value={tags.album ?? ""} onChange={set("album")} />
          </Field>
          <Field label="Genre">
            <input className={input} value={tags.genre ?? ""} onChange={set("genre")} />
          </Field>
          <Field label="Copyright">
            <input className={input} placeholder={`© ${new Date().getFullYear()} …`} value={tags.copyright ?? ""} onChange={set("copyright")} />
          </Field>
        </div>
      </div>
      <div className="mt-1 text-[11px] text-muted">
        Cover art is embedded at up to {COVER_MAX}×{COVER_MAX}.{format === "wav" && " WAV files carry the same tags, but fewer apps read tags in WAV."}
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
