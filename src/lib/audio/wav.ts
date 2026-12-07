import { readerFromBlob, type MediaReader } from "@/lib/media/reader";

/**
 * WAV (RIFF / RF64 / BWF) parsing and writing.
 *
 * Parsing only reads chunk headers and small metadata chunks from the Blob, so it is
 * cheap even for multi-GB files. PCM data is read lazily by `WavSource`.
 *
 * Markers are collected from every place recorders are known to put them:
 *  - `cue ` chunk + `LIST/adtl` (`labl`, `note`, `ltxt`)  — Reaper, Audition, most recorders
 *  - iXML <MARKER>/<SYNC_POINT> style entries               — some field recorders
 * Every chunk id found is reported in `chunks` so unknown formats can be diagnosed.
 */

export type SampleFormat = "pcm" | "float";

export interface WavMarker {
  /** Position in sample frames from the start of the file's audio. */
  position: number;
  /** Optional region length in frames (ltxt). */
  length?: number;
  label: string;
  note?: string;
  source: "cue" | "ixml";
}

export interface WavChunkInfo {
  id: string;
  offset: number;
  size: number;
}

export interface WavInfo {
  container: "RIFF" | "RF64";
  format: SampleFormat;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  blockAlign: number;
  dataOffset: number;
  dataBytes: number;
  frames: number;
  markers: WavMarker[];
  chunks: WavChunkInfo[];
  channelNames?: string[];
  bext?: {
    description: string;
    originator: string;
    originationDate: string;
    originationTime: string;
    timeReference: number;
  };
  ixml?: string;
}

const MAX_META_CHUNK = 32 * 1024 * 1024;

function fourcc(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function readZString(bytes: Uint8Array): string {
  let end = bytes.indexOf(0);
  if (end < 0) end = bytes.length;
  return new TextDecoder("utf-8").decode(bytes.subarray(0, end)).trim();
}

async function readBytes(r: MediaReader, offset: number, length: number): Promise<ArrayBuffer> {
  return r.read(offset, length);
}

export class WavParseError extends Error {}

export async function parseWav(src: Blob | MediaReader): Promise<WavInfo> {
  const blob: MediaReader = src instanceof Blob ? readerFromBlob(src) : src;
  const head = new DataView(await readBytes(blob, 0, 12));
  if (head.byteLength < 12) throw new WavParseError("File is too small to be a WAV file.");
  const riff = fourcc(head, 0);
  if (riff !== "RIFF" && riff !== "RF64" && riff !== "BW64") {
    throw new WavParseError("Not a RIFF/RF64 WAV file.");
  }
  if (fourcc(head, 8) !== "WAVE") throw new WavParseError("RIFF file is not WAVE.");
  const container = riff === "RIFF" ? "RIFF" : "RF64";

  let ds64DataSize: number | undefined;
  let fmt: Omit<WavInfo, "container" | "dataOffset" | "dataBytes" | "frames" | "markers" | "chunks"> | undefined;
  let dataOffset = -1;
  let dataBytes = 0;
  const chunks: WavChunkInfo[] = [];
  const cuePoints = new Map<number, number>();
  const labels = new Map<number, string>();
  const notes = new Map<number, string>();
  const lengths = new Map<number, number>();
  let ixml: string | undefined;
  let bext: WavInfo["bext"];

  let pos = 12;
  const fileSize = blob.size;
  while (pos + 8 <= fileSize) {
    const hdr = new DataView(await readBytes(blob, pos, 8));
    const id = fourcc(hdr, 0);
    let size = hdr.getUint32(4, true);
    const body = pos + 8;

    if (id === "data") {
      if (container === "RF64" && ds64DataSize !== undefined && size === 0xffffffff) size = ds64DataSize;
      // Some recorders write a bogus size while recording; clamp to the file.
      if (size === 0 || body + size > fileSize) size = fileSize - body;
      dataOffset = body;
      dataBytes = size;
      chunks.push({ id, offset: pos, size });
    } else {
      chunks.push({ id, offset: pos, size });
      if (size <= MAX_META_CHUNK && body + size <= fileSize) {
        const buf = await readBytes(blob, body, size);
        const v = new DataView(buf);
        switch (id) {
          case "ds64": {
            // riffSize(8) dataSize(8) sampleCount(8) ...
            ds64DataSize = Number(v.getBigUint64(8, true));
            break;
          }
          case "fmt ": {
            const tag = v.getUint16(0, true);
            const channels = v.getUint16(2, true);
            const sampleRate = v.getUint32(4, true);
            const blockAlign = v.getUint16(12, true);
            const bitsPerSample = v.getUint16(14, true);
            let sub = tag;
            if (tag === 0xfffe && size >= 40) sub = v.getUint16(24, true);
            let format: SampleFormat;
            if (sub === 1) format = "pcm";
            else if (sub === 3) format = "float";
            else throw new WavParseError(`Unsupported WAV encoding (format tag 0x${sub.toString(16)}).`);
            fmt = { format, sampleRate, channels, bitsPerSample, blockAlign };
            break;
          }
          case "cue ": {
            const count = v.getUint32(0, true);
            for (let i = 0; i < count && 4 + i * 24 + 24 <= size; i++) {
              const o = 4 + i * 24;
              const cueId = v.getUint32(o, true);
              const position = v.getUint32(o + 4, true);
              const sampleOffset = v.getUint32(o + 20, true);
              cuePoints.set(cueId, sampleOffset || position);
            }
            break;
          }
          case "LIST": {
            if (size >= 4 && fourcc(v, 0) === "adtl") {
              let p = 4;
              while (p + 8 <= size) {
                const sid = fourcc(v, p);
                const ssize = v.getUint32(p + 4, true);
                const sb = p + 8;
                if (sb + ssize > size) break;
                const cueId = v.getUint32(sb, true);
                if (sid === "labl" || sid === "note") {
                  const text = readZString(new Uint8Array(buf, sb + 4, Math.max(0, ssize - 4)));
                  (sid === "labl" ? labels : notes).set(cueId, text);
                } else if (sid === "ltxt" && ssize >= 20) {
                  lengths.set(cueId, v.getUint32(sb + 4, true));
                  if (ssize > 20) {
                    const text = readZString(new Uint8Array(buf, sb + 20, ssize - 20));
                    if (text && !labels.has(cueId)) labels.set(cueId, text);
                  }
                }
                p = sb + ssize + (ssize & 1);
              }
            }
            break;
          }
          case "bext": {
            if (size >= 346) {
              const bytes = new Uint8Array(buf);
              const lo = v.getUint32(338, true);
              const hi = v.getUint32(342, true);
              bext = {
                description: readZString(bytes.subarray(0, 256)),
                originator: readZString(bytes.subarray(256, 288)),
                originationDate: readZString(bytes.subarray(320, 330)),
                originationTime: readZString(bytes.subarray(330, 338)),
                timeReference: hi * 2 ** 32 + lo,
              };
            }
            break;
          }
          case "iXML": {
            ixml = new TextDecoder("utf-8").decode(new Uint8Array(buf)).replace(/\0+$/, "");
            break;
          }
        }
      }
    }
    if (size === 0 && id !== "data") {
      // Defensive: zero-sized chunk header followed by garbage — still advance.
    }
    pos = body + size + (size & 1);
  }

  if (!fmt) throw new WavParseError("WAV file has no fmt chunk.");
  if (dataOffset < 0) throw new WavParseError("WAV file has no data chunk.");
  const frames = Math.floor(dataBytes / fmt.blockAlign);

  const markers: WavMarker[] = [];
  for (const [cueId, position] of cuePoints) {
    markers.push({
      position,
      length: lengths.get(cueId) || undefined,
      label: labels.get(cueId) || `Marker ${cueId}`,
      note: notes.get(cueId),
      source: "cue",
    });
  }
  let channelNames: string[] | undefined;
  if (ixml) {
    markers.push(...parseIxmlMarkers(ixml, fmt.sampleRate));
    channelNames = parseIxmlTrackNames(ixml, fmt.channels);
  }
  markers.sort((a, b) => a.position - b.position);

  return {
    container,
    ...fmt,
    dataOffset,
    dataBytes,
    frames,
    markers: markers.filter((m) => m.position <= frames),
    chunks,
    channelNames,
    bext,
    ixml,
  };
}

function tagText(xml: string, tag: string): string | undefined {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "i"));
  return m ? m[1].trim() : undefined;
}

function parseIxmlTrackNames(xml: string, channels: number): string[] | undefined {
  const names: string[] = new Array(channels).fill("");
  const re = /<TRACK>([\s\S]*?)<\/TRACK>/gi;
  let m: RegExpExecArray | null;
  let found = false;
  while ((m = re.exec(xml))) {
    const idx = Number(tagText(m[1], "CHANNEL_INDEX") ?? tagText(m[1], "INTERLEAVE_INDEX"));
    const name = tagText(m[1], "NAME");
    if (idx >= 1 && idx <= channels && name) {
      names[idx - 1] = name;
      found = true;
    }
  }
  return found ? names : undefined;
}

function parseIxmlMarkers(xml: string, sampleRate: number): WavMarker[] {
  const out: WavMarker[] = [];
  const re = /<(?:MARKER|SYNC_POINT|CUE)>([\s\S]*?)<\/(?:MARKER|SYNC_POINT|CUE)>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const body = m[1];
    const lo = tagText(body, "SYNC_POINT_LOW") ?? tagText(body, "POSITION") ?? tagText(body, "SAMPLE");
    const hi = tagText(body, "SYNC_POINT_HIGH");
    const seconds = tagText(body, "TIME");
    let position: number | undefined;
    if (lo !== undefined) position = Number(lo) + (hi ? Number(hi) * 2 ** 32 : 0);
    else if (seconds !== undefined) position = Math.round(Number(seconds) * sampleRate);
    if (position === undefined || !Number.isFinite(position)) continue;
    const label =
      tagText(body, "NAME") ?? tagText(body, "LABEL") ?? tagText(body, "SYNC_POINT_COMMENT") ?? "Marker";
    out.push({ position, label, source: "ixml" });
  }
  return out;
}

/* --------------------------------------------------------------------------------------------- */
/* PCM decoding                                                                                  */
/* --------------------------------------------------------------------------------------------- */

/**
 * Decode interleaved PCM bytes into planar Float32 arrays for the requested channels.
 */
export function decodePcm(
  buf: ArrayBuffer,
  info: Pick<WavInfo, "format" | "bitsPerSample" | "blockAlign" | "channels">,
  channels: readonly number[],
): Float32Array[] {
  const frames = Math.floor(buf.byteLength / info.blockAlign);
  const view = new DataView(buf);
  const bytesPer = info.bitsPerSample / 8;
  const out = channels.map(() => new Float32Array(frames));
  const { blockAlign } = info;
  for (let ci = 0; ci < channels.length; ci++) {
    const ch = channels[ci];
    const dst = out[ci];
    let o = ch * bytesPer;
    if (info.format === "float") {
      if (info.bitsPerSample === 32) for (let i = 0; i < frames; i++, o += blockAlign) dst[i] = view.getFloat32(o, true);
      else for (let i = 0; i < frames; i++, o += blockAlign) dst[i] = view.getFloat64(o, true);
    } else {
      switch (info.bitsPerSample) {
        case 8:
          for (let i = 0; i < frames; i++, o += blockAlign) dst[i] = (view.getUint8(o) - 128) / 128;
          break;
        case 16:
          for (let i = 0; i < frames; i++, o += blockAlign) dst[i] = view.getInt16(o, true) / 32768;
          break;
        case 24:
          for (let i = 0; i < frames; i++, o += blockAlign) {
            let s = view.getUint8(o) | (view.getUint8(o + 1) << 8) | (view.getUint8(o + 2) << 16);
            if (s & 0x800000) s -= 0x1000000;
            dst[i] = s / 8388608;
          }
          break;
        case 32:
          for (let i = 0; i < frames; i++, o += blockAlign) dst[i] = view.getInt32(o, true) / 2147483648;
          break;
        default:
          throw new WavParseError(`Unsupported bit depth ${info.bitsPerSample}.`);
      }
    }
  }
  return out;
}

/* --------------------------------------------------------------------------------------------- */
/* Writing                                                                                       */
/* --------------------------------------------------------------------------------------------- */

export interface WavWriteOptions {
  sampleRate: number;
  channels: number;
  bitsPerSample: 16 | 24 | 32;
  format: SampleFormat;
  frames: number;
  markers?: { position: number; label: string }[];
}

function writeStr(v: DataView, o: number, s: string) {
  for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
}

/**
 * Builds the metadata chunks placed after the data chunk: LIST/INFO text tags (read by most audio software) and an
 * `id3 ` chunk carrying the same tags plus cover art (read by Apple Music, foobar2000, Mp3tag and others).
 */
export function buildTagChunks(info: [string, string | undefined][], id3: Uint8Array | null): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const chunk = (id: string, body: Uint8Array) => {
    const out = new Uint8Array(8 + body.length + (body.length & 1));
    for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i);
    new DataView(out.buffer).setUint32(4, body.length, true);
    out.set(body, 8);
    return out;
  };
  const sub = info.filter(([, v]) => v).map(([id, v]) => chunk(id, concatBytes([enc.encode(v!), Uint8Array.of(0)])));
  if (sub.length) parts.push(chunk("LIST", concatBytes([enc.encode("INFO"), ...sub])));
  if (id3?.length) parts.push(chunk("id3 ", id3));
  return concatBytes(parts);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Builds the `cue ` + `LIST/adtl` chunks (placed after the data chunk). */
export function buildMarkerChunks(markers: { position: number; label: string }[]): ArrayBuffer {
  if (!markers.length) return new ArrayBuffer(0);
  const enc = new TextEncoder();
  const labelBytes = markers.map((m) => enc.encode(m.label));
  const cueSize = 4 + markers.length * 24;
  let adtlSize = 4;
  for (const lb of labelBytes) {
    const s = 4 + lb.length + 1;
    adtlSize += 8 + s + (s & 1);
  }
  const total = 8 + cueSize + 8 + adtlSize;
  const buf = new ArrayBuffer(total);
  const v = new DataView(buf);
  let o = 0;
  writeStr(v, o, "cue ");
  v.setUint32(o + 4, cueSize, true);
  v.setUint32(o + 8, markers.length, true);
  o += 12;
  markers.forEach((m, i) => {
    v.setUint32(o, i + 1, true);
    v.setUint32(o + 4, m.position, true);
    writeStr(v, o + 8, "data");
    v.setUint32(o + 12, 0, true);
    v.setUint32(o + 16, 0, true);
    v.setUint32(o + 20, m.position, true);
    o += 24;
  });
  writeStr(v, o, "LIST");
  v.setUint32(o + 4, adtlSize, true);
  writeStr(v, o + 8, "adtl");
  o += 12;
  const bytes = new Uint8Array(buf);
  labelBytes.forEach((lb, i) => {
    const s = 4 + lb.length + 1;
    writeStr(v, o, "labl");
    v.setUint32(o + 4, s, true);
    v.setUint32(o + 8, i + 1, true);
    bytes.set(lb, o + 12);
    o += 8 + s + (s & 1);
  });
  return buf;
}

/**
 * Header for a WAV whose frame count is known in advance. Markers are written after the data.
 * Uses RF64 automatically when the file would exceed 4 GB.
 */
export function buildWavHeader(opts: WavWriteOptions, markerChunkBytes: number): ArrayBuffer {
  const blockAlign = opts.channels * (opts.bitsPerSample / 8);
  const dataBytes = opts.frames * blockAlign;
  const padded = dataBytes + (dataBytes & 1);
  const fmtSize = 16;
  const rf64 = 4 + 8 + 28 + 8 + fmtSize + 8 + padded + markerChunkBytes > 0xfffffff0;
  const headerSize = 12 + (rf64 ? 8 + 28 : 0) + 8 + fmtSize + 8;
  const buf = new ArrayBuffer(headerSize);
  const v = new DataView(buf);
  const riffSize = headerSize - 8 + padded + markerChunkBytes;
  let o = 0;
  writeStr(v, 0, rf64 ? "RF64" : "RIFF");
  v.setUint32(4, rf64 ? 0xffffffff : riffSize, true);
  writeStr(v, 8, "WAVE");
  o = 12;
  if (rf64) {
    writeStr(v, o, "ds64");
    v.setUint32(o + 4, 28, true);
    v.setBigUint64(o + 8, BigInt(riffSize), true);
    v.setBigUint64(o + 16, BigInt(dataBytes), true);
    v.setBigUint64(o + 24, BigInt(opts.frames), true);
    v.setUint32(o + 32, 0, true);
    o += 36;
  }
  writeStr(v, o, "fmt ");
  v.setUint32(o + 4, fmtSize, true);
  v.setUint16(o + 8, opts.format === "float" ? 3 : 1, true);
  v.setUint16(o + 10, opts.channels, true);
  v.setUint32(o + 12, opts.sampleRate, true);
  v.setUint32(o + 16, opts.sampleRate * blockAlign, true);
  v.setUint16(o + 20, blockAlign, true);
  v.setUint16(o + 22, opts.bitsPerSample, true);
  o += 24;
  writeStr(v, o, "data");
  v.setUint32(o + 4, rf64 ? 0xffffffff : dataBytes, true);
  return buf;
}

/** Interleave and encode planar float audio. 16-bit output gets TPDF dither. */
export function encodePcm(
  planar: Float32Array[],
  bitsPerSample: 16 | 24 | 32,
  format: SampleFormat,
): ArrayBuffer {
  const channels = planar.length;
  const frames = planar[0]?.length ?? 0;
  const bytesPer = bitsPerSample / 8;
  const buf = new ArrayBuffer(frames * channels * bytesPer);
  const v = new DataView(buf);
  let o = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      let s = planar[c][i];
      if (format === "float") {
        v.setFloat32(o, s, true);
      } else if (bitsPerSample === 16) {
        s = s * 32767 + (Math.random() - Math.random());
        v.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(s))), true);
      } else if (bitsPerSample === 24) {
        let x = Math.round(Math.max(-1, Math.min(1, s)) * 8388607);
        if (x < 0) x += 0x1000000;
        v.setUint8(o, x & 0xff);
        v.setUint8(o + 1, (x >> 8) & 0xff);
        v.setUint8(o + 2, (x >> 16) & 0xff);
      } else {
        v.setInt32(o, Math.round(Math.max(-1, Math.min(1, s)) * 2147483647), true);
      }
      o += bytesPer;
    }
  }
  return buf;
}
