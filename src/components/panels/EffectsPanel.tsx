"use client";
import { defaultTrackFx, voiceFx } from "@/lib/project/defaults";
import { updateTrack } from "@/lib/project/ops";
import type { MasterSettings, TrackFx } from "@/lib/project/types";
import { fmtLufs, measureLoudness } from "@/state/actions";
import { beginGesture, commit, endGesture, patchProject, setSelection, useEditor } from "@/state/store";
import { Button, Section, Select, Slider, Toggle } from "../ui";

function FxSlider(props: { label: string; value: number; min: number; max: number; step?: number; unit?: string; onChange: (v: number) => void; format?: (v: number) => string }) {
  return (
    <div onPointerDown={beginGesture} onPointerUp={() => endGesture(`Adjust ${props.label}`)}>
      <Slider {...props} />
    </div>
  );
}

export function EffectsPanel() {
  const project = useEditor((s) => s.project)!;
  const selIds = useEditor((s) => s.selection.trackIds);
  const track = project.tracks.find((t) => t.id === selIds[0]) ?? project.tracks[0];

  const setFx = (fn: (fx: TrackFx) => TrackFx) => track && patchProject((p) => updateTrack(p, track.id, { fx: fn(track.fx) }));
  const toggleFx = (label: string, fn: (fx: TrackFx) => TrackFx) =>
    track && commit(label, (p) => updateTrack(p, track.id, { fx: fn(track.fx) }), { timeline: false });
  const setMaster = (fn: (m: MasterSettings) => MasterSettings) => patchProject((p) => ({ ...p, master: fn(p.master) }));

  const m = project.master;

  return (
    <div>
      {track && (
        <>
          <Section title="Track effects">
            <Select
              value={track.id}
              onChange={(id) => setSelection({ trackIds: [id] })}
              options={project.tracks.map((t) => ({ value: t.id, label: t.name }))}
            />
            <div className="flex gap-2">
              <Button size="sm" onClick={() => commit("Voice preset", (p) => updateTrack(p, track.id, { fx: { ...voiceFx(), inputGainDb: track.fx.inputGainDb } }), { timeline: false })}>
                Voice preset
              </Button>
              <Button size="sm" onClick={() => commit("Reset effects", (p) => updateTrack(p, track.id, { fx: defaultTrackFx() }), { timeline: false })}>
                Reset
              </Button>
              <Button size="sm" onClick={() => commit("Copy effects to all tracks", (p) => ({ ...p, tracks: p.tracks.map((t) => ({ ...t, fx: { ...track.fx, inputGainDb: t.fx.inputGainDb } })) }), { timeline: false })}>
                Copy to all
              </Button>
            </div>
            <FxSlider label="Input gain" value={track.fx.inputGainDb} min={-24} max={30} step={0.5} unit=" dB" onChange={(v) => setFx((f) => ({ ...f, inputGainDb: v }))} />
          </Section>

          <Section title="High-pass (rumble)" right={<Toggle checked={track.fx.highpass.enabled} onChange={(v) => toggleFx("High-pass", (f) => ({ ...f, highpass: { ...f.highpass, enabled: v } }))} label="" />}>
            <FxSlider label="Frequency" value={track.fx.highpass.freq} min={20} max={300} step={5} unit=" Hz" onChange={(v) => setFx((f) => ({ ...f, highpass: { ...f.highpass, freq: v } }))} />
          </Section>

          <Section title="Noise gate / expander" right={<Toggle checked={track.fx.gate.enabled} onChange={(v) => toggleFx("Gate", (f) => ({ ...f, gate: { ...f.gate, enabled: v } }))} label="" />}>
            <FxSlider label="Threshold" value={track.fx.gate.thresholdDb} min={-80} max={-20} step={1} unit=" dB" onChange={(v) => setFx((f) => ({ ...f, gate: { ...f.gate, thresholdDb: v } }))} />
            <FxSlider label="Reduction" value={track.fx.gate.rangeDb} min={-60} max={0} step={1} unit=" dB" onChange={(v) => setFx((f) => ({ ...f, gate: { ...f.gate, rangeDb: v } }))} />
            <FxSlider label="Release" value={track.fx.gate.releaseMs} min={20} max={800} step={10} unit=" ms" onChange={(v) => setFx((f) => ({ ...f, gate: { ...f.gate, releaseMs: v } }))} />
            <p className="text-[11px] text-muted">Great for multitrack: turns down each mic while that person isn&apos;t talking, which removes bleed and room noise.</p>
          </Section>

          <Section title="EQ" right={<Toggle checked={track.fx.eq.enabled} onChange={(v) => toggleFx("EQ", (f) => ({ ...f, eq: { ...f.eq, enabled: v } }))} label="" />}>
            <FxSlider label="Low (150 Hz)" value={track.fx.eq.lowShelfDb} min={-12} max={12} step={0.5} unit=" dB" onChange={(v) => setFx((f) => ({ ...f, eq: { ...f.eq, lowShelfDb: v } }))} />
            <FxSlider label="Presence" value={track.fx.eq.presenceDb} min={-12} max={12} step={0.5} unit=" dB" onChange={(v) => setFx((f) => ({ ...f, eq: { ...f.eq, presenceDb: v } }))} />
            <FxSlider label="Air (10 kHz)" value={track.fx.eq.highShelfDb} min={-12} max={12} step={0.5} unit=" dB" onChange={(v) => setFx((f) => ({ ...f, eq: { ...f.eq, highShelfDb: v } }))} />
          </Section>

          <Section title="Compressor" right={<Toggle checked={track.fx.compressor.enabled} onChange={(v) => toggleFx("Compressor", (f) => ({ ...f, compressor: { ...f.compressor, enabled: v } }))} label="" />}>
            <FxSlider label="Threshold" value={track.fx.compressor.thresholdDb} min={-50} max={0} step={1} unit=" dB" onChange={(v) => setFx((f) => ({ ...f, compressor: { ...f.compressor, thresholdDb: v } }))} />
            <FxSlider label="Ratio" value={track.fx.compressor.ratio} min={1} max={10} step={0.1} format={(v) => `${v.toFixed(1)}:1`} onChange={(v) => setFx((f) => ({ ...f, compressor: { ...f.compressor, ratio: v } }))} />
            <FxSlider label="Attack" value={track.fx.compressor.attackMs} min={0.5} max={50} step={0.5} unit=" ms" onChange={(v) => setFx((f) => ({ ...f, compressor: { ...f.compressor, attackMs: v } }))} />
            <FxSlider label="Release" value={track.fx.compressor.releaseMs} min={20} max={600} step={10} unit=" ms" onChange={(v) => setFx((f) => ({ ...f, compressor: { ...f.compressor, releaseMs: v } }))} />
            <FxSlider label="Makeup" value={track.fx.compressor.makeupDb} min={0} max={18} step={0.5} unit=" dB" onChange={(v) => setFx((f) => ({ ...f, compressor: { ...f.compressor, makeupDb: v } }))} />
          </Section>
        </>
      )}

      <Section title="Master">
        <div onPointerDown={beginGesture} onPointerUp={() => endGesture("Master gain")}>
          <Slider label="Gain" value={m.gainDb} min={-24} max={30} step={0.1} unit=" dB" onChange={(v) => setMaster((x) => ({ ...x, gainDb: v }))} />
        </div>
        <Toggle
          checked={m.limiter.enabled}
          onChange={(v) => commit("Limiter", (p) => ({ ...p, master: { ...p.master, limiter: { ...p.master.limiter, enabled: v } } }), { timeline: false })}
          label="Peak limiter"
        />
        <div onPointerDown={beginGesture} onPointerUp={() => endGesture("Limiter ceiling")}>
          <Slider label="Ceiling" value={m.limiter.ceilingDb} min={-6} max={0} step={0.1} unit=" dB" onChange={(v) => setMaster((x) => ({ ...x, limiter: { ...x.limiter, ceilingDb: v } }))} />
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => void measureLoudness()}>Measure loudness</Button>
          {m.measuredLufs !== undefined && <span className="font-mono text-xs">{fmtLufs(m.measuredLufs)} LUFS (target {m.targetLufs})</span>}
        </div>
        <p className="text-[11px] text-muted">
          Effects play back live and export exactly as heard. Use <b>Podcast Master</b> in the toolbar to set all of this automatically.
        </p>
      </Section>
    </div>
  );
}
