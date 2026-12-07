/**
 * Native transcription with whisper.cpp (whisper-cli): Metal on Apple Silicon, multi-threaded CPU on Windows.
 *
 * Flow: ffmpeg extracts the requested channels as 16 kHz mono → whisper-cli with one word per segment
 * (`-ml 1 -sow`), DTW word times and full JSON output → words placed on the audio (align.ts) → converted to source
 * frames for the renderer.
 * Models are downloaded on demand into the app's data folder and shared by all projects.
 */
import { app, net, type IpcMain, type WebContents } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { keptPieces, toSourceRange, type Piece } from "../src/lib/audio/quiet";
import { alignWords, dtwPreset, levelsDb, type HeardWord } from "../src/lib/transcription/align";
import { cleanWords } from "../src/lib/transcription/clean";
import { binPath, runFfmpeg } from "./tools";

export const WHISPER_MODELS = [
  { id: "base.en", label: "Base, English (142 MB · good balance)", sizeMB: 142 },
  { id: "small.en", label: "Small, English (466 MB · more accurate)", sizeMB: 466 },
  { id: "tiny.en", label: "Tiny, English (75 MB · fastest)", sizeMB: 75 },
  { id: "medium.en", label: "Medium, English (1.5 GB · best English)", sizeMB: 1500 },
  { id: "large-v3-turbo", label: "Large v3 Turbo, multilingual (1.6 GB)", sizeMB: 1600 },
  { id: "base", label: "Base, multilingual (142 MB)", sizeMB: 142 },
];

const modelsDir = () => process.env.PODCAST_EDITOR_MODELS_DIR ?? path.join(app.getPath("userData"), "whisper-models");
const modelPath = (id: string) => path.join(modelsDir(), `ggml-${id}.bin`);
const MODEL_URL = (id: string) => `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${id}.bin`;

/** Nudges Whisper to keep disfluencies so "remove filler words" has something to find. */
const FILLER_PROMPT = "Umm, so, uh, I mean, like, you know, I was, uh, thinking about it.";

interface TranscribeRequest {
  jobId: string;
  mediaUrl: string;
  channels: number[];
  model: string;
  language?: string;
  sampleRate: number;
  /** [start, end] seconds to silence before transcribing: other people's talk picked up by this mic. */
  quiet?: [number, number][];
}

/** The samples of the 16-bit mono WAV ffmpeg wrote. */
async function readWav16(file: string): Promise<{ pcm: Int16Array; rate: number }> {
  const buf = await fsp.readFile(file);
  let pos = 12;
  let rate = 16000;
  while (pos + 8 <= buf.length) {
    const id = buf.toString("ascii", pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (id === "fmt ") rate = buf.readUInt32LE(pos + 12);
    if (id === "data") {
      const at = pos + 8;
      const len = Math.min(size, buf.length - at) >> 1;
      const pcm = new Int16Array(len);
      for (let i = 0; i < len; i++) pcm[i] = buf.readInt16LE(at + i * 2);
      return { pcm, rate };
    }
    pos += 8 + size + (size & 1);
  }
  throw new Error("Unexpected audio format from ffmpeg");
}

async function writeWav16(file: string, pcm: Int16Array, rate: number) {
  const out = Buffer.alloc(44 + pcm.length * 2);
  out.write("RIFF", 0);
  out.writeUInt32LE(36 + pcm.length * 2, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(pcm.length * 2, 40);
  for (let i = 0; i < pcm.length; i++) out.writeInt16LE(pcm[i], 44 + i * 2);
  await fsp.writeFile(file, out);
}

/**
 * Cut [start, end]-second ranges out of the audio, packing what's left with short silent gaps, so Whisper hears
 * only this mic's own speaker without long silences (which throw off its word timing). Returns the packed audio
 * and the pieces for mapping word times back.
 */
function packWithout(pcm: Int16Array, rate: number, ranges: [number, number][]): { packed: Int16Array; pieces: Piece[] } {
  const pieces = keptPieces(pcm.length, ranges.map(([x, y]) => [Math.round(x * rate), Math.round(y * rate)] as const), Math.round(rate * 0.5));
  const total = pieces.length ? pieces[pieces.length - 1].out + pieces[pieces.length - 1].len : 0;
  const packed = new Int16Array(total);
  const fade = Math.round(rate * 0.01);
  for (const p of pieces) {
    for (let i = 0; i < p.len; i++) {
      const g = Math.min(1, (i + 1) / fade, (p.len - i) / fade);
      packed[p.out + i] = Math.round(pcm[p.src + i] * g);
    }
  }
  return { packed, pieces };
}

/** One word per segment, from `-ojf` output. `t_dtw` is in 10 ms units, -1 when DTW is off. */
interface WhisperSegment {
  offsets: { from: number; to: number };
  text: string;
  tokens?: { text: string; t_dtw?: number }[];
}

const running = new Map<string, ChildProcess[]>();
const cancelled = new Set<string>();

export function registerWhisper(ipc: IpcMain, pathForMediaUrl: (url: string) => string | undefined) {
  ipc.handle("whisper:available", () => !!binPath("whisper-cli") && !!binPath("ffmpeg"));

  ipc.handle("whisper:models", () => WHISPER_MODELS.map((m) => ({ ...m, downloaded: existsSync(modelPath(m.id)) })));

  ipc.handle("whisper:download", async (e, id: string) => {
    const m = WHISPER_MODELS.find((x) => x.id === id);
    if (!m) return { ok: false, error: "Unknown model" };
    if (existsSync(modelPath(id))) return { ok: true };
    const sender: WebContents = e.sender;
    const tmp = `${modelPath(id)}.download`;
    try {
      await fsp.mkdir(modelsDir(), { recursive: true });
      const res = await net.fetch(MODEL_URL(id));
      if (!res.ok || !res.body) throw new Error(`Download failed (${res.status})`);
      const total = Number(res.headers.get("content-length")) || m.sizeMB * 1e6;
      const out = createWriteStream(tmp);
      let done = 0;
      let last = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        done += value.byteLength;
        if (!out.write(value)) await new Promise<void>((r) => out.once("drain", () => r()));
        if (Date.now() - last > 150) {
          last = Date.now();
          if (!sender.isDestroyed()) sender.send("whisper:progress", { jobId: `download:${id}`, fraction: done / total, label: `Downloading ${m.label.split(" (")[0]} model (${Math.round(done / 1e6)} of ${Math.round(total / 1e6)} MB, once)` });
        }
      }
      await new Promise<void>((r, j) => out.end((err?: Error | null) => (err ? j(err) : r())));
      await fsp.rename(tmp, modelPath(id));
      return { ok: true };
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return { ok: false, error: (err as Error).message };
    }
  });

  ipc.handle("whisper:transcribe", async (e, req: TranscribeRequest) => {
    const sender: WebContents = e.sender;
    const progress = (fraction: number, label: string) => !sender.isDestroyed() && sender.send("whisper:progress", { jobId: req.jobId, fraction, label });
    const input = pathForMediaUrl(req.mediaUrl);
    const cli = binPath("whisper-cli");
    if (!input) return { error: "This recording isn't available to the desktop transcriber." };
    if (!cli) return { error: "whisper.cpp is not bundled with this build." };
    if (!existsSync(modelPath(req.model))) return { error: "The speech model hasn't been downloaded." };
    const work = path.join(app.getPath("temp"), `podcast-editor-${req.jobId}`);
    const wav = `${work}.wav`;
    running.set(req.jobId, []);
    try {
      // 1) The requested channel(s) → 16 kHz mono.
      progress(0, "Preparing audio");
      const mix = req.channels.length > 1 ? req.channels.map((c) => `${(1 / req.channels.length).toFixed(4)}*c${c}`).join("+") : `c${req.channels[0] ?? 0}`;
      await runFfmpeg(["-i", input, "-vn", "-af", `pan=mono|c0=${mix}`, "-ar", "16000", "-c:a", "pcm_s16le", wav], {
        register: (p) => running.get(req.jobId)?.push(p),
      });
      if (cancelled.has(req.jobId)) throw new Error("cancelled");
      // Multitrack: leave out the stretches where someone else is talking (their bleed on this mic). The audio
      // Whisper hears is kept, to place its words on.
      const read = await readWav16(wav);
      const rate = read.rate;
      let heard = read.pcm;
      let pieces: Piece[] | undefined;
      if (req.quiet?.length) {
        const p = packWithout(read.pcm, rate, req.quiet);
        if (!p.pieces.length) return { words: [] };
        heard = p.packed;
        pieces = p.pieces;
        await writeWav16(wav, heard, rate);
      }
      const toSrc = (from: number, to: number) => {
        const [a, b] = pieces ? toSourceRange(pieces, Math.round(from * rate), Math.round(to * rate)).map((f) => f / rate) : [from, to];
        return { start: Math.round(a * req.sampleRate), end: Math.round(b * req.sampleRate) };
      };

      // 2) whisper.cpp, one word per segment.
      const threads = Math.max(2, Math.min(16, os.availableParallelism?.() ?? os.cpus().length));
      const args = [
        "-m", modelPath(req.model), "-f", wav, "-t", String(threads),
        "-l", req.language || (req.model.endsWith(".en") ? "en" : "auto"),
        "-ml", "1", "-sow", "-ojf", "-of", work, "-pp", "--prompt", FILLER_PROMPT,
        // Don't write caption notes like [VIDEO PLAYBACK] or (music), or subtitle turn dashes (OpenAI's
        // Whisper suppresses these by default; whisper.cpp only on request).
        "-sns",
      ];
      // Word times from the model's attention (much steadier than the default heuristic; needs flash attention off).
      const dtw = dtwPreset(req.model);
      try {
        await runWhisper(cli, dtw ? [...args, "-nfa", "-dtw", dtw] : args, req.jobId, progress);
      } catch (err) {
        if (!dtw || cancelled.has(req.jobId)) throw err;
        console.warn("whisper-cli failed with DTW, retrying without:", (err as Error).message);
        await runWhisper(cli, args, req.jobId, progress);
      }

      // 3) JSON → words placed on the audio Whisper heard → source frames.
      const json = JSON.parse(await fsp.readFile(`${work}.json`, "utf8")) as { transcription?: WhisperSegment[] };
      const heardWords: HeardWord[] = (json.transcription ?? [])
        .filter((s) => /\S/.test(s.text))
        .map((s) => {
          const dtwCs = s.tokens?.find((t) => !t.text.startsWith("[_") && t.text.trim())?.t_dtw;
          return { text: s.text.replace(/\s+$/, ""), from: s.offsets.from / 1000, to: s.offsets.to / 1000, dtw: dtwCs !== undefined && dtwCs >= 0 ? dtwCs / 100 : undefined };
        });
      const placed = alignWords(heardWords, levelsDb(heard, rate, 1 / 32768));
      const raw = placed
        .map((w) => ({ text: w.text, ...toSrc(w.start, w.end) }))
        .map((w) => ({ ...w, text: w.text.startsWith(" ") ? w.text : ` ${w.text}` }));
      const words = cleanWords(raw, req.sampleRate);
      progress(1, "Transcribing");
      return { words };
    } catch (err) {
      return { error: (err as Error).message };
    } finally {
      running.delete(req.jobId);
      cancelled.delete(req.jobId);
      await fsp.rm(wav, { force: true }).catch(() => {});
      await fsp.rm(`${work}.json`, { force: true }).catch(() => {});
    }
  });

  ipc.on("whisper:cancel", (_e, jobId: string) => {
    cancelled.add(jobId);
    for (const p of running.get(jobId) ?? []) p.kill();
  });
}

function runWhisper(cli: string, args: string[], jobId: string, progress: (fraction: number, label: string) => void) {
  return new Promise<void>((resolve, reject) => {
    const p = spawn(cli, args, { windowsHide: true, cwd: path.dirname(cli) });
    running.get(jobId)?.push(p);
    let err = "";
    const onData = (d: Buffer) => {
      const s = d.toString();
      err = (err + s).slice(-6000);
      const m = /progress\s*=\s*(\d+)%/.exec(s);
      if (m) progress(Number(m[1]) / 100, "Transcribing");
    };
    p.stderr.on("data", onData);
    p.stdout.on("data", onData);
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(cancelled.has(jobId) ? "cancelled" : err.split("\n").filter(Boolean).slice(-3).join(" ") || `whisper-cli exited with ${code}`))));
  });
}
