/**
 * Silence ranges of a buffer with short fades. Used to keep other people's mic bleed away from Whisper:
 * a mic is silenced while someone else is clearly talking, so the transcriber only hears its own speaker.
 * Pure and dependency-free: shared by the in-app transcription worker and the desktop main process.
 */
export type QuietRange = readonly [start: number, end: number];

/**
 * Multiply `samples` (which start at frame `offset`) by 0 inside each range, fading over `ramp` frames
 * inside the range edges. Ranges must be sorted and non-overlapping. Works on Float32Array and Int16Array.
 */
export function applyQuiet(samples: { length: number; [i: number]: number }, offset: number, ranges: readonly QuietRange[], ramp: number) {
  const end = offset + samples.length;
  for (const [a, b] of ranges) {
    if (b <= offset) continue;
    if (a >= end) break;
    const r = Math.max(1, Math.min(ramp, Math.floor((b - a) / 2)));
    for (let f = Math.max(a, offset); f < Math.min(b, end); f++) {
      const edge = Math.min(f - a, b - 1 - f);
      samples[f - offset] *= edge >= r ? 0 : 1 - edge / r;
    }
  }
}

/** A kept stretch of audio after cutting the quiet ranges out: `len` frames from `src` placed at `out`. */
export interface Piece {
  src: number;
  out: number;
  len: number;
}

/**
 * The stretches left after removing `ranges` from [0, total), packed one after another with `gap` frames of
 * silence between them. Transcribing the packed audio avoids long silences (which throw off Whisper's word
 * timing); `toSource` maps the transcript's times back.
 */
export function keptPieces(total: number, ranges: readonly QuietRange[], gap: number): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  let pos = 0;
  const push = (a: number, b: number) => {
    if (b - a <= 0) return;
    if (out.length) at += gap;
    out.push({ src: a, out: at, len: b - a });
    at += b - a;
  };
  for (const [a, b] of ranges) {
    push(pos, Math.min(a, total));
    pos = Math.max(pos, b);
    if (pos >= total) break;
  }
  push(pos, total);
  return out;
}

/**
 * Map a frame of the packed audio back to the original. Times in a gap belong to the piece before it:
 * Whisper's word times run late, so a word "in the gap" is the end of the previous stretch.
 */
export function toSource(pieces: readonly Piece[], frame: number): number {
  if (!pieces.length) return frame;
  const p = pieces[pieceIndex(pieces, frame)];
  if (frame < p.out) return p.src;
  if (frame >= p.out + p.len) return p.src + p.len;
  return p.src + (frame - p.out);
}

/** The last piece starting at or before `frame` (the first piece if none does). */
function pieceIndex(pieces: readonly Piece[], frame: number): number {
  let lo = 0;
  let hi = pieces.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pieces[mid].out <= frame) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Map a word's [start, end) in the packed audio back to the original, keeping it inside one piece: the
 * pieces can be minutes apart in the original, so a word that runs on past its piece's end must not
 * stretch across the stretch that was left out. A word starting in a gap belongs to the piece after it
 * if most of it lies there.
 */
export function toSourceRange(pieces: readonly Piece[], start: number, end: number): [number, number] {
  if (!pieces.length) return [start, Math.max(start, end)];
  let i = pieceIndex(pieces, start);
  const p = pieces[i];
  const next = pieces[i + 1];
  if (start >= p.out + p.len && next && end - next.out > next.out - start) i++;
  const q = pieces[i];
  const a = Math.min(q.src + q.len, q.src + Math.max(0, start - q.out));
  const b = Math.min(q.src + q.len, q.src + Math.max(0, end - q.out));
  return [a, Math.max(a, b)];
}
