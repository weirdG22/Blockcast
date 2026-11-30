"use client";
/**
 * Streaming playback: renders the timeline ~1 s ahead on the main thread and feeds an AudioWorklet.
 * Because playback uses the same Renderer as export, effects/edits sound exactly as they will export.
 */
import { Renderer } from "./render";
import type { SourceProvider } from "./source";
import type { Project } from "@/lib/project/types";

const CHUNK = 4096;
const TARGET_AHEAD_SECONDS = 0.8;
const METER_BLOCK = 1024;

export interface PlayRequest {
  from: number;
  /** Stop when reaching this timeline position. */
  to?: number;
  /** Loop this range forever (overrides `to`). */
  loop?: { start: number; end: number };
}

interface Segment {
  pushedAt: number;
  t: number;
  len: number;
}

export interface MeterReading {
  peak: [number, number];
  rms: [number, number];
}

export class Player {
  private ctx?: AudioContext;
  private node?: AudioWorkletNode;
  private renderer: Renderer;
  private project: Project;
  private generation = 0;
  private segments: Segment[] = [];
  private meters: { at: number; m: MeterReading }[] = [];
  private pushed = 0;
  private played = 0;
  private playedAt = 0;
  private cursor = 0;
  private endT = 0;
  private loop?: { start: number; end: number };
  private finished = false;
  private feedingGen = -1;
  private timer?: ReturnType<typeof setInterval>;
  private request?: PlayRequest;
  private restartTimer?: ReturnType<typeof setTimeout>;
  playing = false;
  onEnded?: () => void;
  onError?: (e: unknown) => void;

  constructor(sources: SourceProvider, project: Project) {
    this.project = project;
    this.renderer = new Renderer(sources, project);
  }

  setProject(p: Project, restartIfPlaying: boolean) {
    const changedRate = p.sampleRate !== this.project.sampleRate;
    this.project = p;
    this.renderer.setProject(p);
    if (changedRate && this.ctx) {
      this.stop();
      void this.ctx.close();
      this.ctx = undefined;
      this.node = undefined;
    } else if (restartIfPlaying && this.playing && this.request) {
      // Re-render from what is currently heard so edits/fx changes apply quickly.
      // Debounced so dragging a fader does not stutter.
      if (this.restartTimer) clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined;
        const pos = this.position();
        if (pos !== null && this.playing && this.request) void this.play({ ...this.request, from: pos });
      }, 90);
    }
  }

  private async ensure() {
    if (this.ctx && this.node) {
      if (this.ctx.state === "suspended") await this.ctx.resume();
      return;
    }
    this.ctx = new AudioContext({ sampleRate: this.project.sampleRate, latencyHint: "playback" });
    await this.ctx.audioWorklet.addModule("/worklets/stream-player.js");
    this.node = new AudioWorkletNode(this.ctx, "stream-player", { numberOfInputs: 0, outputChannelCount: [2] });
    this.node.connect(this.ctx.destination);
    this.node.port.onmessage = (e) => {
      const m = e.data as { type: string; played: number; generation: number };
      if (m.type !== "pos" || m.generation !== this.generation) return;
      this.played = m.played;
      this.playedAt = performance.now();
      if (this.finished && this.played >= this.pushed && this.playing) {
        this.stop();
        this.onEnded?.();
      }
    };
    if (this.ctx.state === "suspended") await this.ctx.resume();
  }

  async play(req: PlayRequest) {
    await this.ensure();
    this.generation++;
    this.request = req;
    this.node!.port.postMessage({ type: "reset", generation: this.generation });
    this.segments = [];
    this.meters = [];
    this.pushed = 0;
    this.played = 0;
    this.playedAt = performance.now();
    this.loop = req.loop && req.loop.end > req.loop.start ? req.loop : undefined;
    this.cursor = this.loop ? Math.max(this.loop.start, Math.min(req.from, this.loop.end - 1)) : req.from;
    this.endT = this.loop ? this.loop.end : (req.to ?? Number.MAX_SAFE_INTEGER);
    this.finished = false;
    this.renderer.reset();
    this.playing = true;
    if (!this.timer) this.timer = setInterval(() => void this.feed(), 40);
    await this.feed();
  }

  stop() {
    this.playing = false;
    this.generation++;
    this.node?.port.postMessage({ type: "reset", generation: this.generation });
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  setEnd(totalLength: number) {
    if (!this.loop && this.request && this.request.to === undefined) this.endT = totalLength;
  }

  private async feed() {
    const gen = this.generation;
    if (!this.playing || this.feedingGen === gen || this.finished) return;
    this.feedingGen = gen;
    const sr = this.project.sampleRate;
    try {
      while (this.playing && gen === this.generation && !this.finished && this.pushed - this.estimatedPlayed() < TARGET_AHEAD_SECONDS * sr) {
        const n = Math.min(CHUNK, this.endT - this.cursor);
        if (n <= 0) {
          if (this.loop) {
            this.cursor = this.loop.start;
            continue;
          }
          this.finished = true;
          if (this.played >= this.pushed) {
            this.stop();
            this.onEnded?.();
          }
          break;
        }
        const t = this.cursor;
        const [l, r] = await this.renderer.render(t, n, { fx: true, master: true });
        if (gen !== this.generation) return;
        this.recordMeters(this.pushed, l, r);
        this.node!.port.postMessage({ type: "push", generation: gen, l, r }, [l.buffer, r.buffer]);
        this.segments.push({ pushedAt: this.pushed, t, len: n });
        this.pushed += n;
        this.cursor = t + n;
        if (this.segments.length > 400) this.segments.splice(0, 200);
      }
    } catch (e) {
      this.onError?.(e);
      this.stop();
    } finally {
      if (this.feedingGen === gen) this.feedingGen = -1;
    }
  }

  /** Meter values per ~20 ms block of pushed audio, looked up by play position. */
  private recordMeters(at: number, l: Float32Array, r: Float32Array) {
    for (let o = 0; o < l.length; o += METER_BLOCK) {
      let pl = 0, pr = 0, sl = 0, sr = 0;
      const e = Math.min(l.length, o + METER_BLOCK);
      for (let i = o; i < e; i++) {
        const a = Math.abs(l[i]);
        const b = Math.abs(r[i]);
        if (a > pl) pl = a;
        if (b > pr) pr = b;
        sl += l[i] * l[i];
        sr += r[i] * r[i];
      }
      this.meters.push({ at: at + o, m: { peak: [pl, pr], rms: [Math.sqrt(sl / (e - o)), Math.sqrt(sr / (e - o))] } });
    }
    if (this.meters.length > 2000) this.meters.splice(0, 1000);
  }

  private estimatedPlayed(): number {
    if (!this.playing || !this.ctx) return this.played;
    const sr = this.project.sampleRate;
    const dt = (performance.now() - this.playedAt) / 1000;
    return Math.min(this.pushed, this.played + Math.min(dt, 0.1) * sr);
  }

  /** Timeline position currently audible, or null when stopped. */
  position(): number | null {
    if (!this.playing || !this.ctx) return null;
    const sr = this.project.sampleRate;
    const latency = (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0);
    const x = Math.max(0, this.estimatedPlayed() - latency * sr);
    for (let i = this.segments.length - 1; i >= 0; i--) {
      const s = this.segments[i];
      if (x >= s.pushedAt) return s.t + Math.min(s.len, x - s.pushedAt);
    }
    return this.segments[0]?.t ?? this.cursor;
  }

  meter(): MeterReading | null {
    if (!this.playing) return null;
    const x = this.estimatedPlayed();
    for (let i = this.meters.length - 1; i >= 0; i--) if (this.meters[i].at <= x) return this.meters[i].m;
    return null;
  }

}
