/**
 * Content fingerprints identify a recording regardless of its name or location, so a project
 * opened on another machine can find "the same file" even if it was renamed.
 *
 * For WAVs only the audio data is hashed (not the header), so rewriting metadata or markers in another
 * tool doesn't change the identity. Hashing just the first and last MiB keeps this instant
 * even for multi-GB files.
 */
import type { MediaReader } from "./reader";

const EDGE = 1 << 20; // 1 MiB

function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 over: region length (8 bytes) + first MiB + last MiB of the region. */
export async function fingerprint(reader: MediaReader, region?: { offset: number; length: number }): Promise<string> {
  const offset = region?.offset ?? 0;
  const length = region?.length ?? reader.size;
  const lenBytes = new ArrayBuffer(8);
  new DataView(lenBytes).setBigUint64(0, BigInt(length), true);
  const parts: ArrayBuffer[] = [lenBytes];
  if (length <= EDGE * 2) {
    parts.push(await reader.read(offset, length));
  } else {
    parts.push(await reader.read(offset, EDGE));
    parts.push(await reader.read(offset + length - EDGE, EDGE));
  }
  const total = parts.reduce((a, p) => a + p.byteLength, 0);
  const joined = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    joined.set(new Uint8Array(p), o);
    o += p.byteLength;
  }
  return hex(await crypto.subtle.digest("SHA-256", joined)).slice(0, 32);
}
