/**
 * Native transcription with whisper.cpp (whisper-cli): Metal on Apple Silicon, multi-threaded CPU on Windows.
 *
 * Flow: ffmpeg extracts the requested channels as 16 kHz mono → whisper-cli with one word per segment
 * (`-ml 1 -sow`) and JSON output → word timings converted to source frames for the renderer.
 * Models are downloaded on demand into the app's data folder and shared by all projects.
 */
import { app, net, type IpcMain, type WebContents } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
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

      // 2) whisper.cpp, one word per segment.
      const threads = Math.max(2, Math.min(16, os.availableParallelism?.() ?? os.cpus().length));
      const args = [
        "-m", modelPath(req.model), "-f", wav, "-t", String(threads),
        "-l", req.language || (req.model.endsWith(".en") ? "en" : "auto"),
        "-ml", "1", "-sow", "-oj", "-of", work, "-pp", "--prompt", FILLER_PROMPT,
      ];
      await new Promise<void>((resolve, reject) => {
        const p = spawn(cli, args, { windowsHide: true, cwd: path.dirname(cli) });
        running.get(req.jobId)?.push(p);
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
        p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(cancelled.has(req.jobId) ? "cancelled" : err.split("\n").filter(Boolean).slice(-3).join(" ") || `whisper-cli exited with ${code}`))));
      });

      // 3) JSON → words in source frames.
      const json = JSON.parse(await fsp.readFile(`${work}.json`, "utf8")) as {
        transcription?: { offsets: { from: number; to: number }; text: string }[];
      };
      const words = (json.transcription ?? [])
        .map((s) => ({ text: s.text.replace(/\s+$/, ""), start: Math.round((s.offsets.from / 1000) * req.sampleRate), end: Math.round((s.offsets.to / 1000) * req.sampleRate) }))
        .filter((w) => w.text.trim() && !/^\[.*\]$/.test(w.text.trim()))
        .map((w) => ({ ...w, text: w.text.startsWith(" ") ? w.text : ` ${w.text}` }));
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
