"use client";
import { useEffect, useMemo, useState } from "react";
import { autoSilenceThreshold, type Detection, type DetectionAction } from "@/lib/analysis/detect";
import { getEngine } from "@/lib/engine";
import {
  analyzeForCleanup, applyDetections, clearRegionsInSelection, DEFAULT_CLEANUP, fmtClock, runDetectors, type CleanupParams,
} from "@/state/actions";
import { setSelection, useEditor, zoomToRange } from "@/state/store";
import { Button, Section, Select, Slider, Toggle, cx } from "../ui";

const KIND_LABEL: Record<string, string> = { silence: "Dead air", breath: "Breaths", bump: "Bumps", click: "Clicks", filler: "Filler words", bleed: "Mic bleed" };
const KIND_COLOR: Record<string, string> = { silence: "#f59e0b", breath: "#22d3ee", bump: "#f87171", click: "#f472b6", filler: "#a78bfa", bleed: "#34d399" };

export function CleanupPanel() {
  const [params, setParams] = useState<CleanupParams>(DEFAULT_CLEANUP);
  const detections = useEditor((s) => s.detections);
  const features = useEditor((s) => s.features);
  const editVersion = useEditor((s) => s.editVersion);
  const detVersion = useEditor((s) => s.detectionsVersion);
  const hasTranscript = useEditor((s) => Object.keys(s.transcripts).length > 0);
  const sr = useEditor((s) => s.project!.sampleRate);
  const multitrack = useEditor((s) => s.project!.tracks.filter((t) => t.clips.length).length > 1);
  const stale = detections.length > 0 && detVersion !== editVersion;
  const ready = features && features.version === editVersion;

  // Re-run detectors instantly when parameters change (features are cached).
  useEffect(() => {
    if (!ready || !features) return;
    useEditor.setState({ detections: runDetectors(features.data, params), detectionsVersion: editVersion });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params]);

  const autoThr = useMemo(() => (ready && features ? autoSilenceThreshold(features.data) : null), [ready, features]);
  const groups = useMemo(() => {
    const g = new Map<string, Detection[]>();
    for (const d of detections) {
      if (!g.has(d.kind)) g.set(d.kind, []);
      g.get(d.kind)!.push(d);
    }
    return g;
  }, [detections]);

  const enabled = detections.filter((d) => d.enabled);
  const saved = enabled.reduce((a, d) => a + (d.action === "shorten" ? (d.cutEnd ?? 0) - (d.cutStart ?? 0) : d.action === "cut" ? d.end - d.start : 0), 0);

  const setDet = (fn: (d: Detection) => Detection) => useEditor.setState({ detections: useEditor.getState().detections.map(fn) });
  const p = <K extends keyof CleanupParams>(k: K, patch: Partial<CleanupParams[K]>) => setParams((x) => ({ ...x, [k]: { ...x[k], ...patch } }));

  const preview = (d: Detection) => {
    setSelection({ start: d.start, end: d.end });
    const player = getEngine().player;
    void player.play({ from: Math.max(0, d.start - sr * 1.5), to: d.end + sr * 1.5 }).then(() => useEditor.setState({ playing: true }));
    player.onEnded = () => useEditor.setState({ playing: false });
  };

  return (
    <div>
      <Section title="Dead air">
        <Toggle checked={params.silence.enabled} onChange={(v) => p("silence", { enabled: v })} label="Shorten long pauses" />
        <Toggle
          checked={params.silence.thresholdDb === null}
          onChange={(v) => p("silence", { thresholdDb: v ? null : (autoThr ?? -45) })}
          label={`Automatic threshold${autoThr !== null ? ` (${autoThr.toFixed(0)} dBFS)` : ""}`}
        />
        {params.silence.thresholdDb !== null && (
          <Slider label="Threshold" value={params.silence.thresholdDb} min={-75} max={-20} step={1} unit=" dB" onChange={(v) => p("silence", { thresholdDb: v })} />
        )}
        <Slider label="Longer than" value={params.silence.minSeconds} min={0.3} max={5} step={0.1} unit=" s" onChange={(v) => p("silence", { minSeconds: v })} />
        <Slider label="Leave" value={params.silence.keepSeconds} min={0.1} max={2} step={0.05} format={(v) => `${v.toFixed(2)} s`} onChange={(v) => p("silence", { keepSeconds: Math.min(v, params.silence.minSeconds) })} />
      </Section>
      <Section title="Breaths">
        <Toggle checked={params.breath.enabled} onChange={(v) => p("breath", { enabled: v })} label="Find breaths" />
        <Slider label="Sensitivity" value={params.breath.sensitivity} min={0} max={1} step={0.05} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => p("breath", { sensitivity: v })} />
        <div className="grid grid-cols-[96px_1fr] items-center gap-2 text-xs">
          <span className="text-muted">Action</span>
          <Select<DetectionAction>
            value={params.breath.action}
            onChange={(v) => p("breath", { action: v as CleanupParams["breath"]["action"] })}
            options={[{ value: "duck", label: "Turn down (−15 dB)" }, { value: "mute", label: "Silence" }, { value: "cut", label: "Cut (ripple)" }]}
          />
        </div>
      </Section>
      <Section title="Bumps & clicks">
        <Toggle checked={params.bump.enabled} onChange={(v) => p("bump", { enabled: v })} label="Find mic/desk bumps, pops and clicks" />
        <Slider label="Sensitivity" value={params.bump.sensitivity} min={0} max={1} step={0.05} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => p("bump", { sensitivity: v })} />
      </Section>
      <Section title="Filler words">
        <Toggle checked={params.fillers.enabled} onChange={(v) => p("fillers", { enabled: v })} label="Cut “um”, “uh”, “er”…" />
        {!hasTranscript && <p className="text-[11px] text-warn">Needs a transcript — open the Transcript tab first.</p>}
        {hasTranscript && (
          <p className="text-[11px] text-muted">
            Whisper tends to drop some fillers, so this may miss a few. Ones that run straight into a word are listed but left unticked, and ones said
            over someone else are silenced on that mic instead of cut.
          </p>
        )}
      </Section>
      {multitrack && (
        <Section title="Mic bleed (multitrack)">
          <Toggle checked={params.bleed.enabled} onChange={(v) => p("bleed", { enabled: v })} label="Turn each mic down while someone else talks" />
          <Slider
            label="Turn down by"
            value={-params.bleed.reductionDb}
            min={3}
            max={15}
            step={1}
            format={(v) => `${v} dB`}
            onChange={(v) => p("bleed", { reductionDb: -v })}
          />
          <p className="text-[11px] text-muted">
            Gentle on purpose: only while another person is clearly talking, never while people talk over each other, with slow fades. Separate from the transcript, which handles bleed on its own.
          </p>
        </Section>
      )}

      <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-line bg-panel px-3 py-2">
        <Button variant="primary" onClick={() => void analyzeForCleanup(params)}>
          {ready ? "Re-analyze" : "Analyze"}
        </Button>
        <Button disabled={!enabled.length || stale} onClick={() => applyDetections(detections)}>
          Apply {enabled.length}
        </Button>
        {saved > 0 && <span className="text-xs text-ok">−{fmtClock(saved / sr)}</span>}
        <div className="flex-1" />
        <Button size="sm" variant="ghost" title="Remove ducks/mutes/fades inside the selection" onClick={clearRegionsInSelection}>Undo gain in sel.</Button>
      </div>
      {stale && <div className="bg-warn/10 px-3 py-2 text-xs text-warn">The timeline changed — re-analyze before applying.</div>}

      {[...groups.entries()].map(([kind, list]) => (
        <div key={kind} className="border-b border-line">
          <div className="flex items-center gap-2 bg-panel2 px-3 py-1.5 text-xs">
            <span className="h-2.5 w-2.5 rounded-sm" style={{ background: KIND_COLOR[kind] }} />
            <span className="font-medium">{KIND_LABEL[kind]}</span>
            <span className="text-muted">({list.filter((d) => d.enabled).length}/{list.length})</span>
            <div className="flex-1" />
            <button className="text-muted hover:text-text" onClick={() => setDet((d) => (d.kind === kind ? { ...d, enabled: true } : d))}>all</button>
            <button className="text-muted hover:text-text" onClick={() => setDet((d) => (d.kind === kind ? { ...d, enabled: false } : d))}>none</button>
          </div>
          <ul className="max-h-72 overflow-y-auto">
            {list.map((d) => (
              <li key={d.id} className={cx("flex items-center gap-2 px-3 py-1 text-xs hover:bg-panel2", !d.enabled && "opacity-50")}>
                <input type="checkbox" checked={d.enabled} onChange={(e) => setDet((x) => (x.id === d.id ? { ...x, enabled: e.target.checked } : x))} />
                <button
                  className="w-[78px] text-left font-mono text-[11px] text-accent hover:underline"
                  onClick={() => {
                    setSelection({ start: d.start, end: d.end });
                    zoomToRange(d.start - sr * 3, d.end + sr * 3);
                  }}
                >
                  {fmtClock(d.start / sr)}
                </button>
                <span className="flex-1 truncate">{d.label}</span>
                <span className="text-[10px] text-muted">{d.action === "shorten" ? "shorten" : d.action}</span>
                <button className="text-muted hover:text-text" title="Preview (plays around it)" onClick={() => preview(d)}>▶</button>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {!detections.length && (
        <p className="px-3 py-4 text-xs text-muted">
          Click <b>Analyze</b> to scan the whole episode. Nothing changes until you review the results and click <b>Apply</b>; every cleanup is a single undo step.
        </p>
      )}
    </div>
  );
}
