/**
 * Minimal ID3v2.3 writer: title/artist/album text frames plus CHAP/CTOC chapter frames,
 * which podcast apps (Apple Podcasts, Overcast, Pocket Casts…) display as chapters.
 */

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

export interface Id3Options {
  title?: string;
  artist?: string;
  album?: string;
  chapters?: { startMs: number; endMs: number; title: string }[];
}

export function buildId3(opts: Id3Options): Uint8Array {
  const frames: Uint8Array[] = [];
  if (opts.title) frames.push(frame("TIT2", utf16Text(opts.title)));
  if (opts.artist) frames.push(frame("TPE1", utf16Text(opts.artist)));
  if (opts.album) frames.push(frame("TALB", utf16Text(opts.album)));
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
