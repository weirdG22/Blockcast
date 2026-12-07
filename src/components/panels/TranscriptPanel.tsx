"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { isFillerWord } from "@/lib/analysis/detect";
import { getEngine } from "@/lib/engine";
import { mergeRanges } from "@/lib/project/ops";
import { PROVIDERS } from "@/lib/transcription/providers";
import { timelineWords, type TimelineWord } from "@/lib/transcription/timeline";
import { deleteTimelineRanges, downloadBlob, fmtClock, markMicBleed, seekTo, transcribeTracks } from "@/state/actions";
import { setSelection, useEditor, zoomToRange } from "@/state/store";
import { Button, Field, Section, Select, cx } from "../ui";

function srtTime(s: number, sep: "," | ".") {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const ms = Math.floor((s % 1) * 1000);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}${sep}${String(ms).padStart(3, "0")}`;
}

interface Paragraph {
  trackName: string;
  color: string;
  start: number;
  words: { w: TimelineWord; i: number }[];
}

function paragraphs(words: TimelineWord[], sr: number): Paragraph[] {
  const out: Paragraph[] = [];
  words.forEach((w, i) => {
    const last = out[out.length - 1];
    const prev = words[i - 1];
    if (!last || last.trackName !== w.trackName || (prev && w.start - prev.end > sr * 2) || last.words.length > 120) {
      out.push({ trackName: w.trackName, color: w.color, start: w.start, words: [{ w, i }] });
    } else last.words.push({ w, i });
  });
  return out;
}

export function TranscriptPanel() {
  const project = useEditor((s) => s.project)!;
  const transcripts = useEditor((s) => s.transcripts);
  const jobs = useEditor((s) => s.jobs);
  const sr = project.sampleRate;
  const [providerId, setProviderId] = useState(PROVIDERS[0].id);
  const provider = PROVIDERS.find((p) => p.id === providerId)!;
  const [model, setModel] = useState(provider.models[0].id);
  const [language, setLanguage] = useState("en");
  const [sel, setSel] = useState<{ a: number; b: number } | null>(null);
  const [query, setQuery] = useState("");
  const [matchIdx, setMatchIdx] = useState(0);
  const [showBleed, setShowBleed] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const words = useMemo(() => timelineWords(project, transcripts, { showBleed }), [project, transcripts, showBleed]);
  const bleedCount = useMemo(() => Object.values(transcripts).reduce((a, t) => a + t.words.filter((w) => w.bleed).length, 0), [transcripts]);
  const multitrack = project.tracks.filter((t) => t.clips.length).length > 1;
  const hasOlder = Object.values(transcripts).some((t) => !t.separated);
  const paras = useMemo(() => paragraphs(words, sr), [words, sr]);
  // For the playhead highlight: each speaker's words in time order (the list itself is turn by turn). Bleed copies
  // are left out so a word lights up once, under the person who said it.
  const byTrack = useMemo(() => {
    const m = new Map<string, number[]>();
    words.forEach((w, i) => {
      if (w.bleed) return;
      const list = m.get(w.trackId) ?? [];
      list.push(i);
      m.set(w.trackId, list);
    });
    for (const list of m.values()) list.sort((a, b) => words[a].start - words[b].start);
    return [...m.values()];
  }, [words]);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [] as number[];
    const parts = q.split(/\s+/);
    const out: number[] = [];
    for (let i = 0; i < words.length; i++) {
      let ok = true;
      for (let k = 0; k < parts.length && ok; k++) {
        const w = words[i + k]?.text.toLowerCase().replace(/[^a-z0-9']/g, "");
        if (!w || !w.startsWith(parts[k].replace(/[^a-z0-9']/g, ""))) ok = false;
      }
      if (ok) out.push(i);
    }
    return out;
  }, [query, words]);
  const transcribing = jobs.some((j) => /transcrib|speech model|downloading model/i.test(j.label));
  const untranscribed = project.tracks.filter((t) => t.clips.some((c) => !transcripts[`${c.sourceId}:${c.channels.join(",")}`]));

  // Highlight what each speaker is saying under the playhead (several words when people talk over each other),
  // tinted in the speaker's color, without re-rendering React.
  useEffect(() => {
    let raf = 0;
    let lit = new Map<number, HTMLElement>();
    const hold = sr * 0.3; // keep a word lit briefly after it ends, unless the same speaker's next word starts
    const tick = () => {
      const pos = getEngine().player.position();
      const now = new Map<number, HTMLElement>();
      if (pos !== null && listRef.current) {
        for (const list of byTrack) {
          let lo = 0, hi = list.length - 1, k = -1;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (words[list[mid]].start <= pos) { k = mid; lo = mid + 1; } else hi = mid - 1;
          }
          if (k < 0) continue;
          const i = list[k];
          const next = k + 1 < list.length ? words[list[k + 1]].start : Infinity;
          if (pos > Math.min(words[i].end + hold, next)) continue;
          const el = lit.get(i) ?? listRef.current.querySelector<HTMLElement>(`[data-i="${i}"]`);
          if (el) now.set(i, el);
        }
      }
      let changed = false;
      for (const [i, el] of lit) if (!now.has(i)) { el.style.backgroundColor = ""; changed = true; }
      for (const [i, el] of now) if (!lit.has(i)) { el.style.backgroundColor = /^#[0-9a-f]{6}$/i.test(words[i].color) ? `${words[i].color}59` : "rgb(255 255 255 / 0.25)"; changed = true; }
      lit = now;
      // Follow along only when none of the lit words is in view, so overlapping speakers don't make the list jump.
      if (changed && now.size && listRef.current) {
        const pr = listRef.current.getBoundingClientRect();
        const inView = [...now.values()].some((el) => {
          const r = el.getBoundingClientRect();
          return r.bottom > pr.top && r.top < pr.bottom;
        });
        if (!inView) {
          const newest = [...now.keys()].reduce((a, b) => (words[b].start > words[a].start ? b : a));
          now.get(newest)!.scrollIntoView({ block: "center" });
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      for (const el of lit.values()) el.style.backgroundColor = "";
    };
  }, [words, byTrack, sr]);

  /** The audio covered by words a..b of the list (turn order, so not always in time order). */
  const spanOf = (a: number, b: number) => {
    const list = words.slice(Math.min(a, b), Math.max(a, b) + 1);
    return list.reduce((r, w) => ({ start: Math.min(r.start, w.start), end: Math.max(r.end, w.end) }), { start: Infinity, end: -Infinity });
  };

  const selRange = sel ? { a: Math.min(sel.a, sel.b), b: Math.max(sel.a, sel.b) } : null;

  const clickWord = (i: number, shift: boolean) => {
    const next = shift && sel ? { a: sel.a, b: i } : { a: i, b: i };
    setSel(next);
    setSelection(spanOf(next.a, next.b));
    if (!shift) seekTo(words[i].start);
  };

  const deleteSelected = () => {
    if (!selRange) return;
    const ranges = mergeRanges(words.slice(selRange.a, selRange.b + 1).map((w) => ({ start: w.start, end: w.end })));
    // Delete the span between first and last word, so the gaps go too.
    deleteTimelineRanges([{ start: ranges[0].start, end: ranges[ranges.length - 1].end }], "Delete words");
    setSel(null);
  };

  const gotoMatch = (k: number) => {
    if (!matches.length) return;
    const idx = ((k % matches.length) + matches.length) % matches.length;
    setMatchIdx(idx);
    const i = matches[idx];
    const n = Math.max(1, query.trim().split(/\s+/).length);
    const last = Math.min(words.length - 1, i + n - 1);
    setSel({ a: i, b: last });
    setSelection(spanOf(i, last));
    zoomToRange(words[i].start - sr * 4, words[i].end + sr * 4);
    listRef.current?.querySelector(`[data-i="${i}"]`)?.scrollIntoView({ block: "center" });
  };

  const exportText = (fmt: "txt" | "srt" | "vtt") => {
    let out = fmt === "vtt" ? "WEBVTT\n\n" : "";
    if (fmt === "txt") {
      out = paras.map((p) => `[${fmtClock(p.start / sr, false)}] ${p.trackName}: ${p.words.map((x) => x.w.text.trim()).join(" ")}`).join("\n\n");
    } else {
      // ~7-word cues within each speaker's turn, in time order (cues may overlap when people talk at once).
      const cues: TimelineWord[][] = [];
      for (const p of paras) for (let i = 0; i < p.words.length; i += 7) cues.push(p.words.slice(i, i + 7).map((x) => x.w));
      cues.sort((a, b) => a[0].start - b[0].start);
      const sep = fmt === "srt" ? "," : ".";
      cues.forEach((chunk, n) => {
        const end = Math.max(...chunk.map((w) => w.end));
        out += `${fmt === "srt" ? `${n + 1}\n` : ""}${srtTime(chunk[0].start / sr, sep)} --> ${srtTime(end / sr, sep)}\n${chunk.map((w) => w.text.trim()).join(" ")}\n\n`;
      });
    }
    downloadBlob(new Blob([out], { type: "text/plain" }), `${project.name}.${fmt}`);
  };

  return (
    <div className="flex h-full flex-col">
      <Section title="Transcribe">
        <Field label="Provider">
          <Select
            value={providerId}
            onChange={(v) => { setProviderId(v); setModel(PROVIDERS.find((p) => p.id === v)!.models[0].id); }}
            options={PROVIDERS.map((p) => ({ value: p.id, label: p.label }))}
          />
        </Field>
        <p className="text-[11px] text-muted">{provider.description}</p>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Model">
            <Select value={model} onChange={setModel} options={provider.models.map((m) => ({ value: m.id, label: m.label }))} />
          </Field>
          <Field label="Language">
            <Select value={language} onChange={setLanguage} options={[{ value: "en", label: "English" }, { value: "", label: "Auto-detect" }, { value: "es", label: "Spanish" }, { value: "fr", label: "French" }, { value: "de", label: "German" }]} />
          </Field>
        </div>
        {/* Lined up with the Model / Language columns above. */}
        <div className="grid grid-cols-2 gap-2">
          <Button
            variant="primary"
            className="w-full"
            disabled={!provider.available || transcribing || (!untranscribed.length && words.length > 0)}
            onClick={() => void transcribeTracks({ providerId, model, language: language || undefined })}
          >
            {transcribing ? "Transcribing…" : untranscribed.length ? `Transcribe ${untranscribed.length} track${untranscribed.length === 1 ? "" : "s"}` : "All tracks transcribed"}
          </Button>
          {words.length > 0 && !transcribing && (
            <Button
              className="w-full"
              title="Transcribe every track again. Each track keeps its current transcript until its new one is ready."
              onClick={() => confirm("Re-transcribe every track? Each track keeps its current transcript until its new one is ready.") && void transcribeTracks({ providerId, model, language: language || undefined, force: true })}
            >
              Redo all tracks
            </Button>
          )}
        </div>
        {multitrack && (
          <div className="space-y-1 text-[11px] text-muted">
            <p>
              Each mic is transcribed without the stretches where someone else is talking, so every word appears once,
              under the person who said it. When people talk over each other, both keep their words.
            </p>
            {words.length > 0 && !transcribing && (
              <div className={cx("flex flex-wrap items-center gap-2", hasOlder && "text-warn")}>
                <span>
                  {hasOlder ? "Made before mic separation" : "Separated by mic"}
                  {bleedCount ? `: ${bleedCount} words hidden as bleed` : ""}.{hasOlder ? " Redo for the best result, or" : ""}
                </span>
                <button className="text-accent hover:underline" title="Hide words a mic only picked up from someone else, including phrases two mics both transcribed" onClick={() => void markMicBleed()}>
                  check for bleed
                </button>
                {bleedCount > 0 && (
                  <button className="text-accent hover:underline" onClick={() => setShowBleed((v) => !v)}>
                    {showBleed ? "hide them" : "show them"}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </Section>

      {words.length > 0 && (
        <>
          <div className="space-y-2 border-b border-line px-3 py-2">
            <div className="flex gap-2">
              <input
                className="h-7 min-w-0 flex-1 rounded border border-line bg-panel2 px-2 text-xs outline-none focus:border-accent"
                placeholder="Search transcript…"
                value={query}
                onChange={(e) => { setQuery(e.target.value); setMatchIdx(0); }}
                onKeyDown={(e) => e.key === "Enter" && gotoMatch(e.shiftKey ? matchIdx - 1 : matches[matchIdx] === sel?.a ? matchIdx + 1 : matchIdx)}
              />
              {query && <span className="self-center text-[11px] text-muted">{matches.length ? `${matchIdx + 1}/${matches.length}` : "0"}</span>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={!selRange} onClick={deleteSelected} title="Ripple-delete the selected words from every track">
                Delete selected words
              </Button>
              <span className="text-[11px] text-muted">Click a word to jump, Shift+click to select a span.</span>
            </div>
            <div className="flex gap-1">
              <Button size="sm" variant="ghost" onClick={() => exportText("txt")}>.txt</Button>
              <Button size="sm" variant="ghost" onClick={() => exportText("srt")}>.srt</Button>
              <Button size="sm" variant="ghost" onClick={() => exportText("vtt")}>.vtt</Button>
            </div>
          </div>
          <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-2 text-[13px] leading-relaxed">
            {paras.map((p, pi) => (
              <div key={pi} className="mb-3">
                <div className="mb-0.5 flex items-center gap-2 text-[11px]">
                  <span className="font-semibold" style={{ color: p.color }}>{p.trackName}</span>
                  <button className="font-mono text-muted hover:text-accent" onClick={() => seekTo(p.start)}>{fmtClock(p.start / sr, false)}</button>
                </div>
                <p>
                  {p.words.map(({ w, i }) => (
                    <span
                      key={w.key}
                      data-i={i}
                      onClick={(e) => clickWord(i, e.shiftKey)}
                      className={cx(
                        "cursor-pointer rounded px-[1px] hover:bg-accent/20",
                        selRange && i >= selRange.a && i <= selRange.b && "bg-accent/40",
                        matches.includes(i) && "underline decoration-warn",
                        isFillerWord(w.text) && "text-warn",
                        w.bleed && "text-muted line-through decoration-muted/50",
                      )}
                      title={w.bleed ? "Picked up from another mic" : undefined}
                    >
                      {w.text}
                    </span>
                  ))}
                </p>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
