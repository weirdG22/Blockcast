import type { CoverArt } from "./tags";

/** Largest side embedded in exports: plenty for players, small enough not to bloat every download. */
export const COVER_MAX = 1400;

/**
 * Reads an image for embedding as cover art. JPEG/PNG files that are already small are kept byte for byte;
 * anything larger than COVER_MAX (or another format) is re-encoded as JPEG.
 */
export async function loadCover(file: Blob): Promise<CoverArt> {
  const bmp = await createImageBitmap(file);
  try {
    const { width, height } = bmp;
    const scale = Math.min(1, COVER_MAX / Math.max(width, height));
    const mime = file.type === "image/jpeg" || file.type === "image/png" ? file.type : null;
    if (scale === 1 && mime && file.size <= 2_000_000) return { mime, data: new Uint8Array(await file.arrayBuffer()), width, height };
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext("2d")!;
    g.fillStyle = "#fff"; // JPEG has no transparency
    g.fillRect(0, 0, w, h);
    g.imageSmoothingQuality = "high";
    g.drawImage(bmp, 0, 0, w, h);
    const blob = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("Couldn't encode the image."))), "image/jpeg", 0.9));
    return { mime: "image/jpeg", data: new Uint8Array(await blob.arrayBuffer()), width: w, height: h };
  } finally {
    bmp.close();
  }
}
