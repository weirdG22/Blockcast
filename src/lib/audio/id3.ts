/**
 * Minimal ID3v2.3 writer: text frames (title, artist, album, episode number, year, genre, copyright), a description
 * (COMM), cover art (APIC) and CHAP/CTOC chapter frames, which podcast apps (Apple Podcasts, Overcast, Pocket
 * Casts…) display as chapters.
 */
import type { AudioTags } from "./tags";

function utf16Text(s: string): Uint8Array {
  // encoding byte 0x01 + BOM + UTF-16LE
  const out = new Uint8Array(1 + 2 + s.length * 2);
  out[0] = 0x01;
  out[1] = 0xff;
  out[2] = 0xfe;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out[3 + i * 2] = c & 0xff;
    out[4 + i * 2] = c >> 8;
  }
  return out;
}

function frame(id: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(10 + body.length);
  for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i);
  const n = body.length;
  out[4] = (n >>> 24) & 0xff;
  out[5] = (n >>> 16) & 0xff;
  out[6] = (n >>> 8) & 0xff;
  out[7] = n & 0xff;
  out.set(body, 10);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const ascii = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0) & 0x7f));
const u32 = (n: number) => Uint8Array.of((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);

export interface Id3Options extends AudioTags {
  chapters?: { startMs: number; endMs: number; title: string }[];
}

/** UTF-16 string with BOM and a two-byte terminator (for COMM's description field). */
function utf16z(s: string): Uint8Array {
  const t = utf16Text(s).subarray(1);
  return concat([t, Uint8Array.of(0, 0)]);
}

export function buildId3(opts: Id3Options): Uint8Array {
  const frames: Uint8Array[] = [];
  const text: [string, string | undefined][] = [
    ["TIT2", opts.title],
    ["TPE1", opts.artist],
    ["TALB", opts.album],
    ["TRCK", opts.track],
    ["TYER", opts.year],
    ["TCON", opts.genre],
    ["TCOP", opts.copyright],
  ];
  for (const [id, v] of text) if (v) frames.push(frame(id, utf16Text(v)));
  if (opts.comment) {
    // encoding, language, empty short description, then the text
    frames.push(frame("COMM", concat([Uint8Array.of(0x01), ascii("eng"), utf16z(""), utf16Text(opts.comment).subarray(1)])));
  }
  if (opts.cover) {
    // encoding (Latin-1), MIME type, picture type 3 = front cover, empty description, image data
    frames.push(frame("APIC", concat([Uint8Array.of(0), ascii(opts.cover.mime), Uint8Array.of(0, 0x03, 0), opts.cover.data])));
  }
  const chapters = (opts.chapters ?? []).slice(0, 255);
  if (chapters.length) {
    const ids = chapters.map((_, i) => `ch${i}`);
    frames.push(
      frame(
        "CTOC",
        concat([ascii("toc"), Uint8Array.of(0, 0x03, chapters.length), ...ids.map((id) => concat([ascii(id), Uint8Array.of(0)]))]),
      ),
    );
    chapters.forEach((c, i) => {
      frames.push(
        frame(
          "CHAP",
          concat([
            ascii(ids[i]),
            Uint8Array.of(0),
            u32(Math.round(c.startMs)),
            u32(Math.round(c.endMs)),
            u32(0xffffffff),
            u32(0xffffffff),
            frame("TIT2", utf16Text(c.title)),
          ]),
        ),
      );
    });
  }
  const body = concat(frames);
  const size = body.length;
  const header = Uint8Array.of(
    0x49, 0x44, 0x33, 3, 0, 0,
    (size >>> 21) & 0x7f, (size >>> 14) & 0x7f, (size >>> 7) & 0x7f, size & 0x7f,
  );
  return concat([header, body]);
}
