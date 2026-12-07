/**
 * Native helpers exposed over IPC:
 *  - ffmpeg: decode any audio file to a cached float WAV; encode MP3 (with ID3 chapters) from a rendered WAV
 *  - whisper.cpp: see whisper.ts
 * Until a tool is available, the renderer falls back to its in-browser implementation.
 */
import { app, type IpcMain, type WebContents } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { registerWhisper } from "./whisper";

const EXE = process.platform === "win32" ? ".exe" : "";

/** Bundled binaries live in resources/bin when packaged; in development they come from node_modules. */
export function binPath(name: "ffmpeg" | "whisper-cli"): string | undefined {
  const packaged = path.join(process.resourcesPath ?? "", "bin", name + EXE);
  if (app.isPackaged && existsSync(packaged)) return packaged;
  if (name === "ffmpeg") {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const p = require("ffmpeg-static") as string | null;
      if (p && existsSync(p)) return p;
    } catch {
      /* not installed */
    }
  }
  const dev = path.join(app.getAppPath(), "vendor", "bin", `${process.platform}-${process.arch}`, name + EXE);
  return existsSync(dev) ? dev : undefined;
}

export const convertedDir = () => path.join(app.getPath("userData"), "converted");

/** Run ffmpeg; resolves with stderr. Progress is parsed from `time=` against `durationSec` when given. */
export function runFfmpeg(args: string[], opts: { durationSec?: number; onProgress?: (f: number) => void; register?: (p: ChildProcess) => void } = {}): Promise<string> {
  const exe = binPath("ffmpeg");
  if (!exe) return Promise.reject(new Error("ffmpeg is not available"));
  return new Promise((resolve, reject) => {
    const p = spawn(exe, ["-hide_banner", "-nostdin", "-y", ...args], { windowsHide: true });
    opts.register?.(p);
    let err = "";
    p.stderr.on("data", (d: Buffer) => {
      const s = d.toString();
      err = (err + s).slice(-8000);
      if (opts.durationSec && opts.onProgress) {
        const m = /time=(\d+):(\d+):(\d+\.?\d*)/.exec(s);
        if (m) opts.onProgress(Math.min(1, (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) / opts.durationSec));
      }
    });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(err) : reject(new Error(err.split("\n").filter(Boolean).slice(-3).join(" ") || `ffmpeg exited with ${code}`))));
  });
}

/** Escape a value for ffmpeg's FFMETADATA format (a backslash also continues a value onto the next line). */
const meta = (s: string) => s.replace(/\r\n?/g, "\n").replace(/[=;#\\\n]/g, (c) => `\\${c}`);

export interface Mp3Request {
  wavPath: string;
  outPath: string;
  kbps: number;
  tags: {
    title?: string;
    artist?: string;
    album?: string;
    track?: string;
    year?: string;
    genre?: string;
    comment?: string;
    copyright?: string;
    cover?: { mime: string; data: Uint8Array };
  };
  chapters: { startMs: number; endMs: number; title: string }[];
  durationSec: number;
}

export function registerTools(ipc: IpcMain, pathForMediaUrl: (url: string) => string | undefined) {
  ipc.handle("ffmpeg:available", () => !!binPath("ffmpeg"));

  ipc.handle("ffmpeg:cached", async (_e, cacheName: string) => {
    const p = path.join(convertedDir(), path.basename(cacheName));
    return existsSync(p) ? p : undefined;
  });

  ipc.handle("ffmpeg:decode", async (_e, input: string, sampleRate: number, cacheName: string) => {
    try {
      await fsp.mkdir(convertedDir(), { recursive: true });
      const out = path.join(convertedDir(), path.basename(cacheName));
      if (existsSync(out)) return { path: out };
      const tmp = `${out}.${process.pid}.tmp.wav`;
      await runFfmpeg(["-i", input, "-vn", "-map_metadata", "-1", "-ar", String(sampleRate), "-c:a", "pcm_f32le", "-rf64", "auto", "-f", "wav", tmp]);
      await fsp.rename(tmp, out);
      return { path: out };
    } catch (e) {
      return { error: (e as Error).message };
    }
  });

  ipc.handle("ffmpeg:encodeMp3", async (e, req: Mp3Request) => {
    const sender: WebContents = e.sender;
    const metaPath = `${req.outPath}.ffmeta.txt`;
    const tmpOut = `${req.outPath}.partial.mp3`;
    const t = req.tags ?? {};
    const coverPath = t.cover ? `${req.outPath}.cover.${t.cover.mime === "image/png" ? "png" : "jpg"}` : undefined;
    try {
      const lines = [";FFMETADATA1"];
      // ffmpeg's ID3v2.3 names: date → TYER, track → TRCK, comment → COMM, copyright → TCOP
      const keys = { title: t.title, artist: t.artist, album: t.album, track: t.track, date: t.year, genre: t.genre, comment: t.comment, copyright: t.copyright };
      for (const [k, v] of Object.entries(keys)) if (v) lines.push(`${k}=${meta(v)}`);
      for (const c of req.chapters) {
        lines.push("[CHAPTER]", "TIMEBASE=1/1000", `START=${Math.round(c.startMs)}`, `END=${Math.round(c.endMs)}`, `title=${meta(c.title)}`);
      }
      await fsp.writeFile(metaPath, lines.join("\n") + "\n", "utf8");
      if (coverPath && t.cover) await fsp.writeFile(coverPath, t.cover.data);
      // Input 2 (when present) is the cover, embedded as an ID3 APIC front-cover picture.
      const coverIn = coverPath ? ["-i", coverPath] : [];
      const coverOut = coverPath
        ? ["-map", "2:v", "-c:v", "copy", "-disposition:v:0", "attached_pic", "-metadata:s:v", "title=Album cover", "-metadata:s:v", "comment=Cover (front)"]
        : [];
      await runFfmpeg(
        ["-i", req.wavPath, "-i", metaPath, ...coverIn, "-map", "0:a", "-map_metadata", "1", "-map_chapters", "1", ...coverOut, "-c:a", "libmp3lame", "-b:a", `${req.kbps}k`, "-id3v2_version", "3", "-write_id3v1", "1", tmpOut],
        { durationSec: req.durationSec, onProgress: (f) => !sender.isDestroyed() && sender.send("ffmpeg:progress", f) },
      );
      await fsp.rm(req.outPath, { force: true });
      await fsp.rename(tmpOut, req.outPath);
      return { ok: true };
    } catch (err) {
      await fsp.rm(tmpOut, { force: true }).catch(() => {});
      return { error: (err as Error).message };
    } finally {
      await fsp.rm(metaPath, { force: true }).catch(() => {});
      if (coverPath) await fsp.rm(coverPath, { force: true }).catch(() => {});
      await fsp.rm(req.wavPath, { force: true }).catch(() => {});
    }
  });

  registerWhisper(ipc, pathForMediaUrl);
}
