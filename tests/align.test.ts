import { describe, expect, it } from "vitest";
import { alignWords, dtwPreset, levelsDb } from "@/lib/transcription/align";

/** Levels every 10 ms: quiet floor with speech at the given [start, end) seconds. */
function levels(seconds: number, speech: [number, number][]): Float32Array {
  const l = new Float32Array(seconds * 100).fill(-70);
  for (const [a, b] of speech) for (let i = Math.round(a * 100); i < Math.round(b * 100); i++) l[i] = -25;
  return l;
}

const near = (x: number, y: number) => expect(Math.abs(x - y)).toBeLessThan(0.021);

describe("placing Whisper's words on the audio", () => {
  it("snaps a phrase start onto the speech and ends the phrase where the sound stops", () => {
    // "so anyway" spoken 2.00–2.80 s, then a pause, "yes" at 4.00–4.30 s.
    const l = levels(6, [[2, 2.8], [4, 4.3]]);
    const words = alignWords(
      [
        { text: " so", from: 1.2, to: 2.3, dtw: 2.2 }, // DTW runs late; whisper's own start is far too early
        { text: " anyway", from: 2.3, to: 3.9, dtw: 2.45 },
        { text: " yes", from: 3.9, to: 4.4, dtw: 4.12 },
      ],
      l,
    );
    near(words[0].start, 2.0);
    near(words[1].start, 2.3);
    near(words[1].end, 2.85); // not stretched over the pause
    near(words[2].start, 4.0);
  });

  it("moves a start that lands in silence forward onto the sound, but not past the next word", () => {
    const l = levels(4, [[1.5, 2.5]]);
    const [a, b] = alignWords(
      [
        { text: " well", from: 1.0, to: 1.6 },
        { text: " no", from: 1.3, to: 1.9 },
      ],
      l,
    );
    // "well" can't move past "no" (1.3), so it stays; "no" moves onto the sound.
    near(a.start, 1.0);
    near(b.start, 1.5);
    expect(a.end).toBeLessThanOrEqual(b.start);
  });

  it("keeps words in order and gives each a minimum length", () => {
    const l = levels(3, [[0.5, 2.5]]);
    const out = alignWords(
      [
        { text: " a", from: 1, to: 1, dtw: 1.3 },
        { text: " b", from: 1, to: 1, dtw: 1.2 },
      ],
      l,
    );
    expect(out[1].start).toBeGreaterThan(out[0].start);
    expect(out.every((w) => w.end - w.start >= 0.08)).toBe(true);
  });

  it("measures levels", () => {
    const x = new Float32Array(1600).fill(0.1);
    const l = levelsDb(x, 16000);
    expect(l.length).toBe(10);
    near(l[0], -20);
  });

  it("knows whisper.cpp's DTW presets", () => {
    expect(dtwPreset("medium.en")).toBe("medium.en");
    expect(dtwPreset("large-v3-turbo")).toBe("large.v3.turbo");
    expect(dtwPreset("base")).toBe("base");
    expect(dtwPreset("distil-whatever")).toBeUndefined();
  });
});
