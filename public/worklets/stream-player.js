/* global registerProcessor, AudioWorkletProcessor, sampleRate */
/**
 * Plays stereo audio pushed from the main thread through a ring buffer.
 * Reports how many frames have actually been played so the UI playhead stays exact.
 */
class StreamPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = sampleRate * 6;
    this.L = new Float32Array(this.capacity);
    this.R = new Float32Array(this.capacity);
    this.read = 0;
    this.write = 0;
    this.available = 0;
    this.played = 0;
    this.generation = 0;
    this.quanta = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === "push") {
        if (m.generation !== this.generation) return;
        const n = m.l.length;
        for (let i = 0; i < n; i++) {
          this.L[this.write] = m.l[i];
          this.R[this.write] = m.r[i];
          this.write = (this.write + 1) % this.capacity;
        }
        this.available = Math.min(this.capacity, this.available + n);
      } else if (m.type === "reset") {
        this.read = this.write = this.available = this.played = 0;
        this.generation = m.generation;
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const l = out[0];
    const r = out[1] || out[0];
    const n = l.length;
    const take = Math.min(n, this.available);
    for (let i = 0; i < take; i++) {
      l[i] = this.L[this.read];
      r[i] = this.R[this.read];
      this.read = (this.read + 1) % this.capacity;
    }
    for (let i = take; i < n; i++) {
      l[i] = 0;
      r[i] = 0;
    }
    this.available -= take;
    this.played += take;
    if (++this.quanta % 4 === 0 || take < n) {
      this.port.postMessage({ type: "pos", played: this.played, available: this.available, generation: this.generation, underrun: take < n });
    }
    return true;
  }
}

registerProcessor("stream-player", StreamPlayer);
