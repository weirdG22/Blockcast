/**
 * Random-access byte readers for audio sources.
 *
 * A `MediaHandle` is a small, structured-cloneable description of where audio lives. It can be posted
 * to workers, which open their own reader with `openReader`. This is how the same code reads a dropped
 * File in the browser and a file on disk in the desktop app (via the `media://` protocol).
 */

export type MediaHandle =
  | { kind: "blob"; blob: Blob }
  /** Served with HTTP Range support (Electron `media://` protocol). */
  | { kind: "url"; url: string; size: number };

export interface MediaReader {
  readonly size: number;
  read(offset: number, length: number): Promise<ArrayBuffer>;
}

class BlobReader implements MediaReader {
  constructor(private blob: Blob) {}
  get size() {
    return this.blob.size;
  }
  read(offset: number, length: number) {
    return this.blob.slice(offset, Math.min(this.blob.size, offset + length)).arrayBuffer();
  }
}

class UrlReader implements MediaReader {
  constructor(
    private url: string,
    readonly size: number,
  ) {}
  async read(offset: number, length: number) {
    const end = Math.min(this.size, offset + length) - 1;
    if (end < offset) return new ArrayBuffer(0);
    const res = await fetch(this.url, { headers: { Range: `bytes=${offset}-${end}` } });
    if (!res.ok) throw new MediaUnavailableError(`Could not read audio (${res.status} ${res.statusText}).`);
    return res.arrayBuffer();
  }
}

/** Thrown when a source's audio can no longer be read (moved, deleted, storage cleared). */
export class MediaUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaUnavailableError";
  }
}

export function openReader(handle: MediaHandle): MediaReader {
  return handle.kind === "blob" ? new BlobReader(handle.blob) : new UrlReader(handle.url, handle.size);
}

export function readerFromBlob(blob: Blob): MediaReader {
  return new BlobReader(blob);
}

/** Map low-level read failures (OPFS/File "NotFoundError", "NotReadableError") to a clear error. */
export function asMediaError(e: unknown, name: string): Error {
  if (e instanceof MediaUnavailableError) return e;
  const n = (e as { name?: string })?.name;
  if (n === "NotFoundError" || n === "NotReadableError") {
    return new MediaUnavailableError(`The audio file "${name}" is no longer available. Use "Locate audio files" to point to it again.`);
  }
  return e instanceof Error ? e : new Error(String(e));
}
