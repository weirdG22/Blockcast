import { describe, expect, it } from "vitest";
import { duplicatePhrases, type SpeakerMap } from "@/lib/analysis/speakers";
import { keptPieces, toSourceRange } from "@/lib/audio/quiet";
import { cleanWords } from "@/lib/transcription/clean";
import { byTurns } from "@/lib/transcription/timeline";

const SR = 48000;
const s = (x: number) => Math.round(x * SR);
/** Words from [text, start s, end s]. */
const ws = (...list: [string, number, number][]) => list.map(([text, a, b]) => ({ text: ` ${text}`, start: s(a), end: s(b) }));
const texts = (list: { text: string }[]) => list.map((w) => w.text.trim()).join(" ");

describe("cleanWords", () => {
  it("drops caption notes Whisper invents, even when split over several words", () => {
    const out = cleanWords(ws(["[VIDEO", 0.1, 0.6], ["PLAYBACK]", 0.6, 1.6], ["And", 1.7, 1.8], ["where", 1.8, 2]), SR);
    expect(texts(out)).toBe("And where");
    expect(texts(cleanWords(ws(["(upbeat", 0, 1], ["music)", 1, 2], ["Hi.", 2, 2.3]), SR))).toBe("Hi.");
    expect(texts(cleanWords(ws(["[BLANK_AUDIO]", 0, 1], ["*laughs*", 1, 2], ["♪", 2, 3], ["Okay.", 3, 3.4]), SR))).toBe("Okay.");
    expect(texts(cleanWords(ws(["[MUSIC", 0, 1], ["PLAYING].", 1, 2], ["Yes", 2, 2.3]), SR))).toBe("Yes");
  });

  it("keeps an unmatched bracket's words rather than swallowing the transcript", () => {
    const words = ws(["(and", 0, 0.2], ...Array.from({ length: 12 }, (_, i) => ["word", 0.2 + i * 0.2, 0.4 + i * 0.2] as [string, number, number]));
    expect(cleanWords(words, SR)).toHaveLength(13);
  });

  it("strips subtitle turn dashes but keeps hyphenated words", () => {
    expect(texts(cleanWords(ws(["-And", 0, 0.2], ["-Yup.", 1, 1.3], ["four-letter", 2, 2.5], ["-", 3, 3.1]), SR))).toBe("And Yup. four-letter");
  });

  it("caps words that run on over a pause, and gives empty words a length", () => {
    const [yes, are] = cleanWords(ws(["Yes,", 1.2, 10.4], ["are", 12, 12]), SR);
    expect(yes.end - yes.start).toBeLessThanOrEqual(s(1));
    expect(are.end).toBeGreaterThan(are.start);
  });

  it("returns untouched words as they are", () => {
    const words = ws(["Hello", 0, 0.4]);
    expect(cleanWords(words, SR)[0]).toBe(words[0]);
  });
});

describe("toSourceRange", () => {
  // Kept: [0,100) at 0, [400,500) at 110, [700,1000) at 220 (gaps of 10).
  const pieces = keptPieces(1000, [[100, 400], [500, 700]], 10);

  it("maps a word inside one piece", () => {
    expect(toSourceRange(pieces, 120, 150)).toEqual([410, 440]);
  });

  it("never stretches a word across a left-out stretch", () => {
    expect(toSourceRange(pieces, 90, 300)).toEqual([90, 100]);
  });

  it("puts a word that starts in a gap into the piece where most of it is", () => {
    expect(toSourceRange(pieces, 105, 140)).toEqual([400, 430]);
    expect(toSourceRange(pieces, 102, 108)).toEqual([100, 100]);
  });
});

describe("byTurns", () => {
  const w = (trackId: string, text: string, a: number, b: number) => ({ trackId, text, start: s(a), end: s(b) });

  it("keeps each person's words together when mic timings interleave", () => {
    // The screenshot's case: three mics with words a fraction of a second apart.
    const words = [
      w("2", "Where", 0.09, 0.4), w("4", "talking", 0.16, 0.5), w("1", "about", 0.41, 0.7), w("2", "are", 0.66, 0.8),
      w("1", "it.", 0.7, 1.07), w("4", "about", 0.98, 1.3), w("1", "Yeah,", 1.07, 1.5), w("2", "we?", 0.8, 1.1),
    ].sort((a, b) => a.start - b.start);
    const out = byTurns(words, SR);
    expect(out.map((x) => x.trackId).join("")).toBe("22244111");
    expect(texts(out)).toBe("Where are we? talking about about it. Yeah,");
  });

  it("starts a new turn after a pause", () => {
    const out = byTurns([w("A", "one", 0, 0.5), w("B", "yeah", 0.6, 0.9), w("A", "two", 2, 2.4)], SR);
    expect(out.map((x) => x.trackId).join("")).toBe("ABA");
  });
});

describe("duplicatePhrases", () => {
  const HOP = 480;
  const count = Math.ceil(s(10) / HOP);
  /** Mic A talks 0–5 s, mic B talks 5–10 s. */
  const map: SpeakerMap = {
    hop: HOP, sampleRate: SR, count, trackIds: ["A", "B"], bleedDb: [[0, 18], [18, 0]],
    own: [
      Uint8Array.from({ length: count }, (_, i) => (i * HOP < s(5) ? 1 : 0)),
      Uint8Array.from({ length: count }, (_, i) => (i * HOP >= s(5) ? 1 : 0)),
    ],
  };

  it("hides the copy of a phrase on the mic that only heard it", () => {
    const a = ws(["talking", 0.16, 0.5], ["about", 0.98, 1.3], ["it", 1.7, 2]);
    const b = ws(["Talking", 0.28, 0.4], ["about", 0.41, 0.7], ["it.", 0.7, 1.07], ["Yeah,", 1.07, 1.5]);
    const out = duplicatePhrases(map, [{ trackId: "A", words: a }, { trackId: "B", words: b }]);
    expect(out.sort()).toEqual([[1, 0], [1, 1], [1, 2]]);
  });

  it("keeps single words two people say at once", () => {
    const out = duplicatePhrases(map, [{ trackId: "A", words: ws(["Yeah.", 4.9, 5.2]) }, { trackId: "B", words: ws(["yeah", 5, 5.3]) }]);
    expect(out).toEqual([]);
  });

  it("keeps both copies when it isn't clear who said it", () => {
    const a = ws(["you", 4.9, 5], ["know", 5, 5.1]);
    const b = ws(["you", 4.9, 5], ["know", 5, 5.1]);
    expect(duplicatePhrases(map, [{ trackId: "A", words: a }, { trackId: "B", words: b }])).toEqual([]);
  });
});
