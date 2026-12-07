import { describe, expect, it } from "vitest";
import { DEFAULT_BREATH, detectBreaths } from "@/lib/analysis/detect";
import type { TimelineFeatures, TrackFeatures } from "@/lib/analysis/features";

const HOP = 480;
const SR = 48000;
const COUNT = 2000;

/** A track at the noise floor with speech blocks; `set` paints hops [a, b) with the given values. */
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
  const set = (a: number, b: number, v: { db: number; hf?: number; vhf?: number; mid?: number }) => {
    for (let i = a; i < b; i++) {
      t.rmsDb[i] = v.db;
      t.peakDb[i] = v.db + 6;
      if (v.hf !== undefined) t.hfRatio[i] = v.hf;
      if (v.vhf !== undefined) t.vhfRatio[i] = v.vhf;
      if (v.mid !== undefined) t.midRatio[i] = v.mid;
    }
  };
  return { t, set };
}

describe("breath detection", () => {
  it("keeps breaths, skips S sounds and other people's speech leaking in", () => {
    const a = track("a");
    const b = track("b");
    for (const s of [100, 600, 1100, 1600]) a.set(s, s + 300, { db: -20 });
    // A breath in a pause: broadband noise centred below 2.5 kHz.
    a.set(450, 470, { db: -45, hf: 0.4, vhf: 0.05, mid: 0.4 });
    // A word-final S trailing into a pause: the energy sits above 5 kHz.
    a.set(950, 970, { db: -45, hf: 0.6, vhf: 0.45, mid: 0.05 });
    // Breath-like hiss while the other mic is talking loudly: their speech leaking in.
    a.set(1450, 1470, { db: -45, hf: 0.4, vhf: 0.05, mid: 0.4 });
    b.set(1430, 1500, { db: -20 });

    const f: TimelineFeatures = { hop: HOP, count: COUNT, sampleRate: SR, tracks: [a.t, b.t], mixRmsDb: a.t.rmsDb };
    const found = detectBreaths(f, DEFAULT_BREATH);
    expect(found.map((d) => [d.trackIds[0], d.start / HOP])).toEqual([["a", 450]]);
  });
});
