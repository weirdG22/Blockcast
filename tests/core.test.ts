import { describe, expect, it } from "vitest";
import { Limiter, LoudnessMeter } from "@/lib/audio/dsp";
import { Renderer } from "@/lib/audio/render";
import { WavSource } from "@/lib/audio/source";
import { buildMarkerChunks, buildWavHeader, encodePcm, parseWav } from "@/lib/audio/wav";
import { newProject, newTrack } from "@/lib/project/defaults";
import { addGainRegion, copyRange, paste, projectLength, rippleDelete, rippleDeleteMany, sourceRangeToTimeline } from "@/lib/project/ops";
import type { Project, SourceMeta } from "@/lib/project/types";

function sine(freq: number, sr: number, seconds: number, amp: number) {
  const n = Math.round(sr * seconds);
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr);
  return a;
}

function makeWav(planar: Float32Array[], sr: number, bits: 16 | 24, markers: { position: number; label: string }[] = []) {
  const mk = buildMarkerChunks(markers);
  const header = buildWavHeader({ sampleRate: sr, channels: planar.length, bitsPerSample: bits, format: "pcm", frames: planar[0].length }, mk.byteLength);
  const data = encodePcm(planar, bits, "pcm");
  const pad = data.byteLength & 1 ? [new Uint8Array(1)] : [];
  return new Blob([header, data, ...pad, mk]);
}

describe("wav", () => {
  it("round-trips 24-bit stereo with cue markers", async () => {
    const sr = 48000;
    const l = sine(440, sr, 1, 0.5);
    const r = sine(880, sr, 1, 0.25);
    const blob = makeWav([l, r], sr, 24, [
      { position: 12000, label: "Intro" },
      { position: 36000, label: "Ad break" },
    ]);
    const info = await parseWav(blob);
    expect(info.channels).toBe(2);
    expect(info.sampleRate).toBe(sr);
    expect(info.bitsPerSample).toBe(24);
    expect(info.frames).toBe(sr);
    expect(info.markers.map((m) => [m.position, m.label])).toEqual([
      [12000, "Intro"],
      [36000, "Ad break"],
    ]);
    const meta: SourceMeta = {
      id: "s", name: "s", originalName: "s.wav", sampleRate: sr, channels: 2, frames: info.frames, format: "pcm",
      bitsPerSample: 24, blockAlign: info.blockAlign, dataOffset: info.dataOffset, chunks: info.chunks, converted: false,
    };
    const src = new WavSource(meta, { kind: "blob", blob });
    const [a, b] = await src.read(1000, 100, [0, 1]);
    for (let i = 0; i < 100; i++) {
      expect(a[i]).toBeCloseTo(l[1000 + i], 4);
      expect(b[i]).toBeCloseTo(r[1000 + i], 4);
    }
  });
});

function testProject(): Project {
  const p = newProject("t", 1000);
  const t1 = newTrack("A", 0);
  const t2 = newTrack("B", 1);
  t1.clips = [{ id: "c1", sourceId: "s1", channels: [0], srcStart: 0, length: 10000, start: 0, gainDb: 0, fadeIn: 0, fadeOut: 0 }];
  t2.clips = [{ id: "c2", sourceId: "s2", channels: [0], srcStart: 0, length: 10000, start: 0, gainDb: 0, fadeIn: 0, fadeOut: 0 }];
  p.tracks = [t1, t2];
  p.markers = [
    { id: "m1", time: 1500, label: "a", color: "", origin: "file" },
    { id: "m2", time: 3000, label: "b", color: "", origin: "file" },
    { id: "m3", time: 6000, label: "c", color: "", origin: "file" },
  ];
  return p;
}

describe("edit ops", () => {
  it("ripple delete with sync-lock shifts all tracks and markers", () => {
    const p = rippleDelete(testProject(), 2000, 4000, []);
    expect(projectLength(p)).toBe(8000);
    for (const t of p.tracks) {
      expect(t.clips.map((c) => [c.start, c.srcStart, c.length])).toEqual([
        [0, 0, 2000],
        [2000, 4000, 6000],
      ]);
      expect(t.clips[0].fadeOut).toBeGreaterThan(0);
      expect(t.clips[1].fadeIn).toBeGreaterThan(0);
    }
    expect(p.markers.map((m) => m.time)).toEqual([1500, 2000, 4000]);
  });

  it("ripple delete without sync-lock only touches selected tracks", () => {
    const base = { ...testProject(), syncLock: false };
    const p = rippleDelete(base, 2000, 4000, [base.tracks[0].id]);
    expect(projectLength({ ...p, tracks: [p.tracks[0]] })).toBe(8000);
    expect(projectLength({ ...p, tracks: [p.tracks[1]] })).toBe(10000);
  });

  it("many deletes compose correctly and keep source mapping", () => {
    const p = rippleDeleteMany(testProject(), [{ start: 5000, end: 6000 }, { start: 1000, end: 2000 }, { start: 1500, end: 2500 }], []);
    expect(projectLength(p)).toBe(10000 - 1500 - 1000);
    // source frame 7000 should now be at 7000 - 2500
    expect(sourceRangeToTimeline(p.tracks[0], "s1", 7000, 7001)[0].start).toBe(4500);
    // deleted source region is gone
    expect(sourceRangeToTimeline(p.tracks[0], "s1", 1200, 1300)).toEqual([]);
  });

  it("copy + paste is ripple insert", () => {
    const p0 = testProject();
    const clip = copyRange(p0, 0, 1000, [p0.tracks[0].id, p0.tracks[1].id]);
    const p = paste(p0, 5000, clip, [p0.tracks[0].id]);
    expect(projectLength(p)).toBe(11000);
    expect(p.markers.map((m) => m.time)).toEqual([1500, 3000, 7000]);
  });

  it("gain regions are anchored to source and survive cuts", () => {
    let p = addGainRegion(testProject(), [], 6000, 7000, "mute");
    p = rippleDelete(p, 0, 3000, []);
    const g = p.tracks[0].gainRegions[0];
    expect([g.start, g.end]).toEqual([6000, 7000]);
  });
});

describe("loudness + limiter", () => {
  it("997 Hz sine at -20 dBFS on both channels reads -20 LUFS", () => {
    const sr = 48000;
    const s = sine(997, sr, 5, Math.pow(10, -20 / 20));
    const m = new LoudnessMeter(sr, 2);
    m.push([s, new Float32Array(s)]);
    // A full-scale sine on one channel is -3.01 LUFS; at -20 dB on two channels it's -20.0.
    expect(m.integrated()).toBeCloseTo(-20.0, 0);
  });

  it("limiter never exceeds the ceiling", () => {
    const sr = 48000;
    const x = sine(100, sr, 1, 2);
    for (let i = 20000; i < 20010; i++) x[i] = 4; // spike
    const lim = new Limiter(-1, 50, sr, 1);
    const buf = [x];
    lim.process(buf);
    const ceiling = Math.pow(10, -1 / 20);
    let max = 0;
    for (const v of x) max = Math.max(max, Math.abs(v));
    expect(max).toBeLessThanOrEqual(ceiling + 1e-6);
  });

  it("renderer with limiter is aligned with the unlimited render", async () => {
    const sr = 8000;
    const s = sine(200, sr, 1, 0.1);
    const blob = makeWav([s], sr, 16);
    const info = await parseWav(blob);
    const meta: SourceMeta = {
      id: "s1", name: "s", originalName: "s.wav", sampleRate: sr, channels: 1, frames: info.frames, format: "pcm",
      bitsPerSample: 16, blockAlign: info.blockAlign, dataOffset: info.dataOffset, chunks: [], converted: false,
    };
    const src = new WavSource(meta, { kind: "blob", blob });
    const p = newProject("r", sr);
    const t = newTrack("A", 0);
    t.clips = [{ id: "c", sourceId: "s1", channels: [0], srcStart: 0, length: sr, start: 0, gainDb: 0, fadeIn: 0, fadeOut: 0 }];
    p.tracks = [t];
    const prov = { get: () => src };
    const withLim = await new Renderer(prov, p).render(1000, 500, { fx: false, master: true });
    const noLim = await new Renderer(prov, { ...p, master: { ...p.master, limiter: { ...p.master.limiter, enabled: false } } }).render(1000, 500, { fx: false, master: true });
    for (let i = 0; i < 500; i++) expect(withLim[0][i]).toBeCloseTo(noLim[0][i], 3);
  });
});

describe("keymap", () => {
  it("normalises key events with and without a physical key code", async () => {
    const { eventToCombo } = await import("@/lib/keymap");
    const ev = (o: Partial<KeyboardEvent>) => ({ ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, code: "", key: "", ...o }) as KeyboardEvent;
    expect(eventToCombo(ev({ code: "KeyC", key: "c", ctrlKey: true, altKey: true }))).toBe("Ctrl+Alt+C");
    expect(eventToCombo(ev({ key: "c", ctrlKey: true, altKey: true }))).toBe("Ctrl+Alt+C");
    expect(eventToCombo(ev({ key: "?", shiftKey: true }))).toBe("Shift+/");
    expect(eventToCombo(ev({ key: " " }))).toBe("Space");
    expect(eventToCombo(ev({ code: "Comma", key: "<", shiftKey: true }))).toBe("Shift+,");
    expect(eventToCombo(ev({ key: "Shift", shiftKey: true }))).toBeNull();
  });
});
