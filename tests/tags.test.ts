import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { Mp3Encoder } from "@breezystack/lamejs";
import { afterAll, describe, expect, it } from "vitest";
import { wavInfo } from "@/lib/audio/export";
import { buildId3 } from "@/lib/audio/id3";
import { cleanTags, type AudioTags } from "@/lib/audio/tags";
import { buildTagChunks, buildWavHeader, encodePcm } from "@/lib/audio/wav";

/** A valid 2×2 red PNG, enough for players and ffmpeg to recognise the cover. */
function tinyPng(): Uint8Array {
  const crcTable = new Int32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c;
  });
  const crc = (b: Uint8Array) => {
    let c = -1;
    for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    Buffer.from(data).copy(out, 8);
    out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.from([0, 255, 0, 0, 255, 0, 0, 0, 255, 0, 0, 255, 0, 0]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))]);
}

const TAGS: AudioTags = {
  title: "Episode 42: Blocks",
  artist: "Eli & Co",
  album: "The Show",
  track: "42",
  year: "2026",
  genre: "Podcast",
  comment: "Line one.\nLine two with ümlauts.",
  copyright: "© 2026 The Show",
  cover: { mime: "image/png", data: tinyPng(), width: 2, height: 2 },
};

/** Lists ID3v2.3 frame ids and bodies. */
function frames(tag: Uint8Array) {
  const size = (tag[6] << 21) | (tag[7] << 14) | (tag[8] << 7) | tag[9];
  const out: Record<string, Uint8Array> = {};
  let o = 10;
  while (o < 10 + size) {
    const id = String.fromCharCode(...tag.subarray(o, o + 4));
    const n = (tag[o + 4] << 24) | (tag[o + 5] << 16) | (tag[o + 6] << 8) | tag[o + 7];
    out[id] = tag.subarray(o + 10, o + 10 + n);
    o += 10 + n;
  }
  return out;
}

describe("export tags", () => {
  it("writes every ID3 frame", () => {
    const f = frames(buildId3({ ...TAGS, chapters: [{ startMs: 0, endMs: 1000, title: "Intro" }] }));
    expect(Object.keys(f).sort()).toEqual(["APIC", "CHAP", "COMM", "CTOC", "TALB", "TCON", "TCOP", "TIT2", "TPE1", "TRCK", "TYER"]);
    // APIC: Latin-1, MIME, front cover, empty description, then the image bytes
    const apic = f.APIC;
    expect(String.fromCharCode(...apic.subarray(1, 10))).toBe("image/png");
    expect([...apic.subarray(10, 13)]).toEqual([0, 3, 0]);
    expect([...apic.subarray(13)]).toEqual([...TAGS.cover!.data]);
    // COMM: UTF-16, English, empty description
    expect(String.fromCharCode(...f.COMM.subarray(1, 4))).toBe("eng");
  });

  it("drops empty values", () => {
    expect(cleanTags({ title: " x ", artist: "  ", album: undefined })).toEqual({ title: "x" });
  });

  const ffmpeg = createRequire(import.meta.url)("ffmpeg-static") as string | null;
  const dir = mkdtempSync(join(tmpdir(), "blockcast-tags-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  /** ffmpeg's view of a file: metadata lines and streams (it exits 1 with no output file, which is fine). */
  const probe = (p: string) => {
    try {
      return execFileSync(ffmpeg!, ["-hide_banner", "-i", p], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return String((e as { stderr?: string }).stderr);
    }
  };

  it.skipIf(!ffmpeg || !existsSync(ffmpeg))("MP3 tags and cover are readable by ffmpeg", () => {
    const enc = new Mp3Encoder(1, 44100, 64);
    const parts = [buildId3(TAGS), enc.encodeBuffer(new Int16Array(44100)), enc.flush()].map((b) => Buffer.from(b));
    const file = join(dir, "t.mp3");
    writeFileSync(file, Buffer.concat(parts));
    const out = probe(file);
    expect(out).toMatch(/title\s*: Episode 42: Blocks/);
    expect(out).toMatch(/artist\s*: Eli & Co/);
    expect(out).toMatch(/album\s*: The Show/);
    expect(out).toMatch(/track\s*: 42/);
    expect(out).toMatch(/genre\s*: Podcast/);
    expect(out).toMatch(/copyright\s*: © 2026 The Show/);
    expect(out).toMatch(/comment\s*: Line one\./);
    expect(out).toMatch(/Video: png.*\(attached pic\)/);
  });

  it.skipIf(!ffmpeg || !existsSync(ffmpeg))("WAV INFO and id3 chunks are readable by ffmpeg", () => {
    const pcm = new Uint8Array(encodePcm([new Float32Array(4800)], 16, "pcm"));
    const tags = buildTagChunks(wavInfo(TAGS), buildId3(TAGS));
    const header = new Uint8Array(buildWavHeader({ sampleRate: 48000, channels: 1, bitsPerSample: 16, format: "pcm", frames: 4800 }, tags.length));
    const file = join(dir, "t.wav");
    writeFileSync(file, Buffer.concat([header, pcm, tags]));
    const out = probe(file);
    expect(out).toMatch(/title\s*: Episode 42: Blocks/);
    expect(out).toMatch(/album\s*: The Show/);
    expect(out).toMatch(/Duration: 00:00:00\.10/);
  });
});
