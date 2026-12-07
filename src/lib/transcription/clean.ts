/**
 * Tidy what a transcriber returns, before it is stored or shown:
 *
 * - Whisper learned from subtitled video, so in quiet stretches it can "hear" caption notes that were never
 *   said: [VIDEO PLAYBACK], (upbeat music), *laughs*, ♪. With one word per segment these arrive split over
 *   several words ("[VIDEO", "PLAYBACK]"), so they're removed as a span.
 * - Subtitle-style turn dashes ("-And where are we?") are dropped from the word.
 * - A word's end often runs on over the pause after it (whisper.cpp ends a word where the next one starts).
 *   That would make the word swallow the pause when deleted, so ends are capped to a plausible length.
 * - Words with no length get a short one, so they still show and can be clicked.
 *
 * Pure: shared by both transcription providers and the transcript view (older transcripts are cleaned
 * when shown, without redoing them).
 */
export interface WordLike {
  text: string;
  start: number;
  end: number;
}

const OPEN: Record<string, string> = { "[": "]", "(": ")", "*": "*", "♪": "♪" };
/** An unmatched opener only starts a span if the closer comes within this many words. */
const MAX_SPAN_WORDS = 8;
const MIN_WORD_S = 0.08;

/** Longest believable duration for a spoken word of this many characters (seconds). */
export function maxWordSeconds(text: string): number {
  const chars = text.replace(/[^\p{L}\p{N}']/gu, "").length;
  return Math.min(1.6, Math.max(0.6, 0.3 + 0.09 * chars));
}

export function cleanWords<W extends WordLike>(words: readonly W[], sampleRate: number): W[] {
  const out: W[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const t = w.text.trim();
    // Caption notes: from an opening bracket to its closer, if one comes soon.
    const close = OPEN[t[0]];
    if (close) {
      let k = i;
      for (; k < words.length && k - i < MAX_SPAN_WORDS; k++) {
        const s = words[k].text.trim().replace(/[.,!?;:]+$/, "");
        if (s.endsWith(close) && (k > i || s.length > 1)) break;
      }
      if (k < words.length && k - i < MAX_SPAN_WORDS) {
        i = k;
        continue;
      }
    }
    // Turn dashes and stray symbols; a word with nothing speakable left is dropped.
    const text = w.text.replace(/^(\s*)[-–—♪*]+/, "$1").replace(/[♪*]+$/, "");
    if (!/[\p{L}\p{N}]/u.test(text)) continue;
    const start = w.start;
    const maxLen = Math.round(maxWordSeconds(text) * sampleRate);
    const end = Math.max(start + Math.round(MIN_WORD_S * sampleRate), Math.min(w.end, start + maxLen));
    out.push(text === w.text && end === w.end ? w : { ...w, text, end });
  }
  return out;
}
