import { describe, expect, it } from "vitest";
import type { TimelineFeatures, TrackFeatures } from "@/lib/analysis/features";
import { detectBleed, isOwnSpeech, speakerActivity } from "@/lib/analysis/speakers";

const SR = 48000;
const HOP = 480; // 10 ms
const sec = (s: number) => Math.round((s * SR) / HOP);
const powSum = (...db: number[]) => 10 * Math.log10(db.reduce((a, d) => a + Math.pow(10, d / 10), 0));

/**
 * Two mics, 25 s. Host (mic A) talks 0–10 s, guest (mic B, 6 dB quieter gain) 10–20 s, both 20–23 s,
 * nobody 23–25 s. Each mic hears the other person 18 dB (A→B) / 15 dB (B→A) down. Speech has syllable dips.
 */
function scenario(): TimelineFeatures {
  const count = sec(25);
  const floor = -70;
  const a = new Float32Array(count);
  const b = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const syl = i % 25 < 18 ? 0 : -15;
    const hostTalks = i < sec(10) || (i >= sec(20) && i < sec(23));
    const guestTalks = (i >= sec(10) && i < sec(20)) || (i >= sec(20) && i < sec(23));
    const host = hostTalks ? -20 + syl : -120;
    // Offset the guest's syllables so overlapping talk isn't perfectly in step.
    const guest = guestTalks ? -26 + ((i + 9) % 25 < 18 ? 0 : -15) : -120;
    a[i] = powSum(floor, host, guest - 15);
    b[i] = powSum(floor, guest, host - 18);
  }
  const track = (id: string, rms: Float32Array): TrackFeatures => ({
    trackId: id, rmsDb: rms, peakDb: rms, zcr: new Float32Array(count), hfRatio: new Float32Array(count), lfRatio: new Float32Array(count), vhfRatio: new Float32Array(count), midRatio: new Float32Array(count),
  });
  return { hop: HOP, count, sampleRate: SR, tracks: [track("A", a), track("B", b)], mixRmsDb: a };
}

const range = (s0: number, s1: number) => [{ start: Math.round(s0 * SR), end: Math.round(s1 * SR) }];

describe("speaker activity", () => {
  const map = speakerActivity(scenario());

  it("measures each mic's bleed offset", () => {
    expect(map.bleedDb[0][1]).toBeGreaterThan(15);
    expect(map.bleedDb[0][1]).toBeLessThan(21);
    expect(map.bleedDb[1][0]).toBeGreaterThan(12);
    expect(map.bleedDb[1][0]).toBeLessThan(18);
  });

  it("keeps each speaker's own words and drops what their mic only picked up", () => {
    expect(isOwnSpeech(map, "A", range(3, 3.4))).toBe(true);
    expect(isOwnSpeech(map, "B", range(3, 3.4))).toBe(false);
    expect(isOwnSpeech(map, "B", range(14, 14.4))).toBe(true);
    expect(isOwnSpeech(map, "A", range(14, 14.4))).toBe(false);
  });

  it("keeps both speakers while they talk over each other", () => {
    expect(isOwnSpeech(map, "A", range(21, 21.4))).toBe(true);
    expect(isOwnSpeech(map, "B", range(21, 21.4))).toBe(true);
  });

  it("never filters a single-mic recording", () => {
    const f = scenario();
    const single = speakerActivity({ ...f, tracks: [f.tracks[0]] });
    expect(isOwnSpeech(single, "A", range(14, 14.4))).toBe(true);
  });

  it("suggests gentle bleed reduction only while someone else talks", () => {
    const dets = detectBleed(map, { A: "Host", B: "Guest" });
    const forA = dets.filter((d) => d.trackIds[0] === "A");
    const forB = dets.filter((d) => d.trackIds[0] === "B");
    expect(forA.length).toBeGreaterThan(0);
    expect(forB.length).toBeGreaterThan(0);
    const s = (x: number) => x / SR;
    // Host mic is turned down only during the guest's solo part, guest mic only during the host's.
    for (const d of forA) expect(s(d.start) >= 10 && s(d.end) <= 20).toBe(true);
    for (const d of forB) expect(s(d.end) <= 10).toBe(true);
    // Long, steady regions rather than choppy ones; gentle default.
    expect(forA.reduce((a, d) => a + d.end - d.start, 0) / SR).toBeGreaterThan(8);
    expect(dets.every((d) => d.gainDb === -6 && d.action === "duck")).toBe(true);
  });
});

/**
 * Three gated mics (as on a RØDECaster), 50 s. A talks 0–20 s, B 20–40 s, C joins A for 10–13 s. Speech has
 * syllables and a loud word every 2 s. Every mic hears the others 16 dB down; each channel's gate opens above
 * -45 dB, holds open for 0.4 s after the last loud moment, and turns its input down 24 dB while closed.
 * So bleed sits near the floor most of the time, but jumps to 16 dB below the talker on loud words and
 * stays there for the gate's release, while the talker is already quieter again.
 */
function gatedScenario(): TimelineFeatures {
  const count = sec(50);
  const talking = [
    (i: number) => i < sec(20),
    (i: number) => i >= sec(20) && i < sec(40),
    (i: number) => i >= sec(10) && i < sec(13),
  ];
  const voice = (k: number, i: number) => {
    if (!talking[k](i)) return -120;
    const t = i + k * 7;
    const loud = t % sec(2) < sec(0.3);
    return (loud ? -22 : -32) + (t % 25 < 18 ? 0 : -15);
  };
  const tracks = ["A", "B", "C"].map((id, k) => {
    const out = new Float32Array(count);
    let openUntil = -1;
    for (let i = 0; i < count; i++) {
      const input = powSum(-75, voice(k, i), ...[0, 1, 2].filter((u) => u !== k).map((u) => voice(u, i) - 16));
      if (input > -45) openUntil = i + sec(0.4);
      out[i] = i <= openUntil ? input : input - 24;
    }
    return { trackId: id, rmsDb: out, peakDb: out, zcr: new Float32Array(count), hfRatio: new Float32Array(count), lfRatio: new Float32Array(count), vhfRatio: new Float32Array(count), midRatio: new Float32Array(count) } as TrackFeatures;
  });
  return { hop: HOP, count, sampleRate: SR, tracks, mixRmsDb: tracks[0].rmsDb };
}

describe("speaker activity with gated mics", () => {
  const map = speakerActivity(gatedScenario());
  const share = (k: number, s0: number, s1: number) => {
    let n = 0;
    for (let i = sec(s0); i < sec(s1); i++) n += map.own[k][i];
    return n / (sec(s1) - sec(s0));
  };

  it("doesn't take bleed through an opened gate for the listener's own speech", () => {
    expect(share(1, 0, 20)).toBeLessThan(0.03);
    expect(share(2, 0, 9.5)).toBeLessThan(0.03);
    expect(share(2, 13.5, 20)).toBeLessThan(0.03);
    expect(share(0, 20.5, 40)).toBeLessThan(0.03);
    expect(share(2, 20.5, 40)).toBeLessThan(0.03);
  });

  it("still finds each talker, and both people when they talk at once", () => {
    expect(share(0, 0, 20)).toBeGreaterThan(0.6);
    expect(share(1, 20, 40)).toBeGreaterThan(0.6);
    expect(share(0, 10, 13)).toBeGreaterThan(0.6);
    expect(share(2, 10, 13)).toBeGreaterThan(0.6);
  });
});

describe("applyQuiet", () => {
  it("silences ranges with fades, across buffer boundaries", async () => {
    const { applyQuiet } = await import("@/lib/audio/quiet");
    const a = new Float32Array(100).fill(1);
    applyQuiet(a, 1000, [[1010, 1030], [1090, 1200]], 4);
    expect(a[9]).toBe(1);
    expect(a[10]).toBe(1); // fade starts at full level
    expect(a[12]).toBeCloseTo(0.5);
    expect(a[20]).toBe(0);
    expect(a[29]).toBe(1);
    expect(a[30]).toBe(1);
    expect(a[99]).toBe(0); // range continues past this buffer
    const pcm = new Int16Array(10).fill(1000);
    applyQuiet(pcm, 0, [[2, 8]], 1);
    // Fades start and end at full level, at the range edges.
    expect(Array.from(pcm)).toEqual([1000, 1000, 1000, 0, 0, 0, 0, 1000, 1000, 1000]);
  });
});

describe("keptPieces / toSource", () => {
  it("packs the kept audio and maps times back", async () => {
    const { keptPieces, toSource } = await import("@/lib/audio/quiet");
    const pieces = keptPieces(1000, [[100, 400], [600, 650]], 10);
    expect(pieces).toEqual([
      { src: 0, out: 0, len: 100 },
      { src: 400, out: 110, len: 200 },
      { src: 650, out: 320, len: 350 },
    ]);
    expect(toSource(pieces, 50)).toBe(50);
    expect(toSource(pieces, 115)).toBe(405);
    expect(toSource(pieces, 102)).toBe(100); // in a gap: end of the piece before it
    expect(toSource(pieces, 108)).toBe(100);
    expect(toSource(pieces, 669)).toBe(999);
    expect(keptPieces(500, [], 10)).toEqual([{ src: 0, out: 0, len: 500 }]);
    expect(keptPieces(500, [[0, 500]], 10)).toEqual([]);
  });
});
