/** Metadata written into exported files (ID3 in MP3; LIST/INFO plus an `id3 ` chunk in WAV). */
export interface AudioTags {
  title?: string;
  /** Host(s) or show author. */
  artist?: string;
  /** Podcast / show name. */
  album?: string;
  /** Episode number. */
  track?: string;
  year?: string;
  genre?: string;
  /** Episode description / show notes. */
  comment?: string;
  copyright?: string;
  cover?: CoverArt;
}

export interface CoverArt {
  mime: "image/jpeg" | "image/png";
  data: Uint8Array;
  width: number;
  height: number;
}

/** Text tags kept with a project (the cover lives in app settings, so project folders stay small). */
export type ProjectTags = Omit<AudioTags, "cover" | "title">;

/** Show-level tags remembered across projects. */
export const SHOW_TAG_KEYS = ["artist", "album", "genre", "copyright"] as const;

/** Drops empty and whitespace-only values. */
export function cleanTags<T extends Partial<Record<keyof AudioTags, unknown>>>(t: T): T {
  const out = {} as T;
  for (const [k, v] of Object.entries(t)) {
    if (typeof v === "string") {
      if (v.trim()) (out as Record<string, unknown>)[k] = v.trim();
    } else if (v !== undefined && v !== null) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}
