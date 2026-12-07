import { describe, expect, it } from "vitest";
import { DEFAULT_BUMP, detectBumps, fitFiller } from "@/lib/analysis/detect";
import type { TimelineFeatures, TrackFeatures } from "@/lib/analysis/features";

const HOP = 480;
const SR = 48000;
const COUNT = 3000;

/** A track at the noise floor; `set` paints hops [a, b). */
function track(id: string) {
  const t: TrackFeatures = {
    trackId: id,
    rmsDb: new Float32Array(COUNT).fill(-70),
    peakDb: new Float32Array(COUNT).fill(-64),
    zcr: new Float32Array(COUNT).fill(0.05),
    hfRatio: new Float32Array(COUNT).fill(0.05),
    lfRatio: new Float32Array(COUNT).fill(0.1),
    vhfRatio: new Float32Array(COUNT),
    midRatio: new Float32Array(COUNT).fill(0.3),
  };
  const set = (a: number, b: number, db: number, extra: { peak?: number; hf?: number; lf?: number } = {}) => {
    for (let i = a; i < b; i++) {
      t.rmsDb[i] = db;
      t.peakDb[i] = extra.peak ?? db + 6;
      if (extra.hf !== undefined) t.hfRatio[i] = extra.hf;
      if (extra.lf !== undefined) t.lfRatio[i] = extra.lf;
    }
  };
  return { t, set };
}

const features = (...tracks: TrackFeatures[]): TimelineFeatures => ({ hop: HOP, count: COUNT, sampleRate: SR, tracks, mixRmsDb: tracks[0].rmsDb });

/** Talk in blocks so the track has a speech level of about -20 dB. */
function talker(id: string) {
  const x = track(id);
  for (let s = 0; s < COUNT; s += 500) x.set(s, s + 200, -20);
  return x;
}

describe("clicks and bumps", () => {
  const click = (x: ReturnType<typeof track>, at: number) => x.set(at, at + 1, -50, { peak: -12, hf: 0.6 });

  it("finds a click in a pause, but not one that starts a word", () => {
    const a = talker("a");
    click(a, 300); // alone in a pause
    click(a, 1300); // a lip smack 0.2 s before the next word
    a.set(1320, 1400, -20);
    const found = detectBumps(features(a.t), DEFAULT_BUMP);
    expect(found.map((d) => [d.kind, d.start / HOP])).toEqual([["click", 300]]);
  });

  it("skips a click that is someone else's sound leaking in", () => {
    const a = talker("a");
    const b = track("b");
    click(a, 300);
    click(a, 800);
    b.set(780, 830, -15); // b is talking loudly right then
    const found = detectBumps(features(a.t, b.t), DEFAULT_BUMP);
    expect(found.map((d) => [d.trackIds[0], d.start / HOP])).toEqual([["a", 300]]);
  });

  it("still finds a loud desk thump in a pause", () => {
    const a = talker("a");
    a.set(300, 310, -18, { peak: -6, lf: 0.9 });
    const found = detectBumps(features(a.t), DEFAULT_BUMP);
    expect(found.map((d) => d.kind)).toEqual(["bump"]);
  });
});

describe("fitting fillers to the audio", () => {
  const levels = { noiseFloorDb: -70, speechDb: -20 };
  const fit = (rms: Float32Array, startHop: number, endHop: number, nextWordHop = Infinity) => {
    const r = fitFiller(rms, levels, HOP, SR, startHop * HOP, endHop * HOP, { notAfter: nextWordHop * HOP });
    return { ...r, start: r.start / HOP, end: r.end / HOP };
  };

  it("trims a stretched filler to its sound, with pauses on both sides", () => {
    const { t, set } = track("a");
    set(100, 140, -20); // a word
    set(200, 230, -18); // "uh"
    set(300, 340, -20); // next word
    // Whisper stretched "uh" over the pause before the next word.
    const r = fit(t.rmsDb, 198, 260);
    expect(r).toMatchObject({ audible: true, clean: true, start: 198, end: 232 });
  });

  it("is not clean when the filler runs straight into the next word", () => {
    const { t, set } = track("a");
    set(200, 230, -18);
    set(230, 260, -26); // the next word, only a small dip after the filler
    const r = fit(t.rmsDb, 200, 230, 231);
    expect(r.audible).toBe(true);
    expect(r.clean).toBe(false);
    expect(r.end).toBeLessThanOrEqual(231);
  });

  it("is not audible when there is nothing near the transcript's timing", () => {
    const { t, set } = track("a");
    set(100, 140, -20);
    expect(fit(t.rmsDb, 200, 230).audible).toBe(false);
  });
});
