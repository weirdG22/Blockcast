/**
 * Plain-JS DSP shared by playback, analysis and export, so what you hear is exactly what you export.
 * All processors are stateful and process planar Float32Array buffers in place.
 */

export const dbToGain = (db: number) => (db <= -200 ? 0 : Math.pow(10, db / 20));
export const gainToDb = (g: number) => (g <= 1e-10 ? -200 : 20 * Math.log10(g));

/* ------------------------------------------- Biquad ------------------------------------------- */

export type BiquadType = "highpass" | "lowpass" | "lowshelf" | "highshelf" | "peaking";

export interface BiquadCoefs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/** RBJ audio EQ cookbook. */
export function biquadCoefs(type: BiquadType, sampleRate: number, freq: number, q: number, gainDb = 0): BiquadCoefs {
  const w0 = (2 * Math.PI * Math.min(freq, sampleRate * 0.49)) / sampleRate;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  const A = Math.pow(10, gainDb / 40);
  const alpha = sin / (2 * q);
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  switch (type) {
    case "highpass":
      b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2;
      a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
      break;
    case "lowpass":
      b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2;
      a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
      break;
    case "peaking":
      b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A;
      a0 = 1 + alpha / A; a1 = -2 * cos; a2 = 1 - alpha / A;
      break;
    case "lowshelf": {
      const s = 2 * Math.sqrt(A) * alpha;
      b0 = A * (A + 1 - (A - 1) * cos + s);
      b1 = 2 * A * (A - 1 - (A + 1) * cos);
      b2 = A * (A + 1 - (A - 1) * cos - s);
      a0 = A + 1 + (A - 1) * cos + s;
      a1 = -2 * (A - 1 + (A + 1) * cos);
      a2 = A + 1 + (A - 1) * cos - s;
      break;
    }
    case "highshelf": {
      const s = 2 * Math.sqrt(A) * alpha;
      b0 = A * (A + 1 + (A - 1) * cos + s);
      b1 = -2 * A * (A - 1 + (A + 1) * cos);
      b2 = A * (A + 1 + (A - 1) * cos - s);
      a0 = A + 1 - (A - 1) * cos + s;
      a1 = 2 * (A - 1 - (A + 1) * cos);
      a2 = A + 1 - (A - 1) * cos - s;
      break;
    }
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

export class Biquad {
  private z1: Float64Array;
  private z2: Float64Array;
  constructor(public c: BiquadCoefs, channels: number) {
    this.z1 = new Float64Array(channels);
    this.z2 = new Float64Array(channels);
  }
  reset() {
    this.z1.fill(0);
    this.z2.fill(0);
  }
  process(bufs: Float32Array[]) {
    const { b0, b1, b2, a1, a2 } = this.c;
    for (let ch = 0; ch < bufs.length; ch++) {
      const x = bufs[ch];
      let z1 = this.z1[ch];
      let z2 = this.z2[ch];
      for (let i = 0; i < x.length; i++) {
        const xi = x[i];
        const y = b0 * xi + z1;
        z1 = b1 * xi - a1 * y + z2;
        z2 = b2 * xi - a2 * y;
        x[i] = y;
      }
      // Flush denormals.
      this.z1[ch] = Math.abs(z1) < 1e-25 ? 0 : z1;
      this.z2[ch] = Math.abs(z2) < 1e-25 ? 0 : z2;
    }
  }
}

const timeCoef = (ms: number, sr: number) => (ms <= 0 ? 0 : Math.exp(-1 / ((ms / 1000) * sr)));

/* ------------------------------------------- Compressor ------------------------------------------- */

export interface CompressorParams {
  thresholdDb: number;
  ratio: number;
  kneeDb: number;
  attackMs: number;
  releaseMs: number;
  makeupDb: number;
}

/** Feed-forward, log-domain, stereo-linked compressor with soft knee. */
export class Compressor {
  private grDb = 0;
  private att: number;
  private rel: number;
  constructor(private p: CompressorParams, sr: number) {
    this.att = timeCoef(p.attackMs, sr);
    this.rel = timeCoef(p.releaseMs, sr);
  }
  reset() {
    this.grDb = 0;
  }
  /** Current gain reduction in dB (positive number), for metering. */
  get reductionDb() {
    return this.grDb;
  }
  process(bufs: Float32Array[]) {
    const { thresholdDb: T, ratio: R, kneeDb: W } = this.p;
    const makeup = dbToGain(this.p.makeupDb);
    const n = bufs[0].length;
    let gr = this.grDb;
    for (let i = 0; i < n; i++) {
      let peak = 0;
      for (let ch = 0; ch < bufs.length; ch++) {
        const a = Math.abs(bufs[ch][i]);
        if (a > peak) peak = a;
      }
      const x = peak > 1e-9 ? 20 * Math.log10(peak) : -180;
      let y: number;
      const over = x - T;
      if (2 * over < -W) y = x;
      else if (2 * Math.abs(over) <= W) y = x + ((1 / R - 1) * (over + W / 2) ** 2) / (2 * W);
      else y = T + over / R;
      const target = x - y;
      gr = target > gr ? this.att * gr + (1 - this.att) * target : this.rel * gr + (1 - this.rel) * target;
      const g = Math.pow(10, -gr / 20) * makeup;
      for (let ch = 0; ch < bufs.length; ch++) bufs[ch][i] *= g;
    }
    this.grDb = gr;
  }
}

/* ------------------------------------------- Gate / expander ------------------------------------------- */

export interface GateParams {
  thresholdDb: number;
  rangeDb: number;
  attackMs: number;
  holdMs: number;
  releaseMs: number;
}

export class Gate {
  private env = 0;
  private gain = 1;
  private hold = 0;
  private envRel: number;
  private att: number;
  private rel: number;
  private holdSamples: number;
  private floor: number;
  private thresh: number;
  constructor(p: GateParams, sr: number) {
    this.envRel = timeCoef(20, sr);
    this.att = timeCoef(p.attackMs, sr);
    this.rel = timeCoef(p.releaseMs, sr);
    this.holdSamples = Math.round((p.holdMs / 1000) * sr);
    this.floor = dbToGain(p.rangeDb);
    this.thresh = dbToGain(p.thresholdDb);
  }
  reset() {
    this.env = 0;
    this.gain = 1;
    this.hold = 0;
  }
  process(bufs: Float32Array[]) {
    const n = bufs[0].length;
    for (let i = 0; i < n; i++) {
      let peak = 0;
      for (let ch = 0; ch < bufs.length; ch++) {
        const a = Math.abs(bufs[ch][i]);
        if (a > peak) peak = a;
      }
      this.env = peak > this.env ? peak : this.envRel * this.env + (1 - this.envRel) * peak;
      let target: number;
      if (this.env >= this.thresh) {
        target = 1;
        this.hold = this.holdSamples;
      } else if (this.hold > 0) {
        this.hold--;
        target = 1;
      } else target = this.floor;
      const c = target > this.gain ? this.att : this.rel;
      this.gain = c * this.gain + (1 - c) * target;
      for (let ch = 0; ch < bufs.length; ch++) bufs[ch][i] *= this.gain;
    }
  }
}

/* ------------------------------------------- Lookahead limiter ------------------------------------------- */

/**
 * Brickwall lookahead limiter (peak-hold → release → boxcar smoothing), stereo linked.
 * Guarantees |out| <= ceiling for sample peaks. Introduces `latency` frames of delay.
 */
export class Limiter {
  readonly latency: number;
  private L: number;
  private ceiling: number;
  private rel: number;
  private delay: Float32Array[];
  private dPos = 0;
  // sliding-min deque over g_req
  private dqVal: Float32Array;
  private dqIdx: Float64Array;
  private dqHead = 0;
  private dqTail = 0;
  private n = 0;
  private relGain = 1;
  // boxcar over released gain
  private box: Float32Array;
  private boxPos = 0;
  private boxSum: number;

  constructor(ceilingDb: number, releaseMs: number, sr: number, channels: number, lookaheadMs = 5) {
    this.L = Math.max(2, Math.round((lookaheadMs / 1000) * sr));
    this.latency = this.L - 1;
    this.ceiling = dbToGain(ceilingDb);
    this.rel = timeCoef(releaseMs, sr);
    this.delay = Array.from({ length: channels }, () => new Float32Array(this.L));
    this.dqVal = new Float32Array(this.L + 1);
    this.dqIdx = new Float64Array(this.L + 1);
    this.box = new Float32Array(this.L).fill(1);
    this.boxSum = this.L;
  }

  reset() {
    for (const d of this.delay) d.fill(0);
    this.dPos = 0;
    this.dqHead = this.dqTail = 0;
    this.n = 0;
    this.relGain = 1;
    this.box.fill(1);
    this.boxPos = 0;
    this.boxSum = this.L;
  }

  process(bufs: Float32Array[]) {
    const L = this.L;
    const cap = L + 1;
    const len = bufs[0].length;
    for (let i = 0; i < len; i++) {
      let peak = 0;
      for (let ch = 0; ch < bufs.length; ch++) {
        const a = Math.abs(bufs[ch][i]);
        if (a > peak) peak = a;
      }
      const req = peak > this.ceiling ? this.ceiling / peak : 1;
      // push into monotonic deque (increasing values)
      while (this.dqTail !== this.dqHead) {
        const last = (this.dqTail - 1 + cap) % cap;
        if (this.dqVal[last] >= req) this.dqTail = last;
        else break;
      }
      this.dqVal[this.dqTail] = req;
      this.dqIdx[this.dqTail] = this.n;
      this.dqTail = (this.dqTail + 1) % cap;
      while (this.dqIdx[this.dqHead] <= this.n - L) this.dqHead = (this.dqHead + 1) % cap;
      const held = this.dqVal[this.dqHead];
      this.n++;
      // release
      this.relGain = held < this.relGain ? held : held - (held - this.relGain) * this.rel;
      // boxcar
      this.boxSum += this.relGain - this.box[this.boxPos];
      this.box[this.boxPos] = this.relGain;
      this.boxPos = (this.boxPos + 1) % L;
      const g = Math.min(1, this.boxSum / L);
      // delay line of L-1 samples: write current, read oldest
      const readPos = (this.dPos + 1) % L;
      for (let ch = 0; ch < bufs.length; ch++) {
        const d = this.delay[ch];
        d[this.dPos] = bufs[ch][i];
        bufs[ch][i] = d[readPos] * g;
      }
      this.dPos = readPos;
    }
  }
}

/* ------------------------------------------- Loudness (BS.1770-4) ------------------------------------------- */

function kWeightingCoefs(sr: number): [BiquadCoefs, BiquadCoefs] {
  // Pre-filter (high shelf) — parameters from pyloudnorm / BS.1770 derivation
  const shelf = (() => {
    const G = 3.99984385397;
    const Q = 0.7071752369554193;
    const fc = 1681.974450955533;
    const K = Math.tan((Math.PI * fc) / sr);
    const Vh = Math.pow(10, G / 20);
    const Vb = Math.pow(Vh, 0.499666774155);
    const a0 = 1 + K / Q + K * K;
    return {
      b0: (Vh + (Vb * K) / Q + K * K) / a0,
      b1: (2 * (K * K - Vh)) / a0,
      b2: (Vh - (Vb * K) / Q + K * K) / a0,
      a1: (2 * (K * K - 1)) / a0,
      a2: (1 - K / Q + K * K) / a0,
    };
  })();
  const hp = (() => {
    const Q = 0.5003270373253953;
    const fc = 38.13547087613982;
    const K = Math.tan((Math.PI * fc) / sr);
    const a0 = 1 + K / Q + K * K;
    return { b0: 1, b1: -2, b2: 1, a1: (2 * (K * K - 1)) / a0, a2: (1 - K / Q + K * K) / a0 };
  })();
  return [shelf, hp];
}

/**
 * Streaming loudness meter. Feed audio in any chunk size; read integrated / momentary / short-term.
 */
export class LoudnessMeter {
  private pre: Biquad;
  private hp: Biquad;
  private hop: number;
  private acc: Float64Array;
  private accN = 0;
  /** Mean-square sums per 100 ms hop, per channel-weighted sum. */
  private hops: number[] = [];
  private scratch: Float32Array[] = [];
  samplePeak = 0;

  constructor(private sr: number, private channels: number) {
    const [a, b] = kWeightingCoefs(sr);
    this.pre = new Biquad(a, channels);
    this.hp = new Biquad(b, channels);
    this.hop = Math.round(sr / 10);
    this.acc = new Float64Array(channels);
  }

  push(bufs: Float32Array[]) {
    const n = bufs[0].length;
    if (this.scratch.length !== bufs.length || this.scratch[0].length < n) {
      this.scratch = bufs.map(() => new Float32Array(Math.max(n, 4096)));
    }
    const work = bufs.map((b, i) => {
      const s = this.scratch[i].subarray(0, n);
      s.set(b);
      for (let k = 0; k < n; k++) {
        const a = Math.abs(b[k]);
        if (a > this.samplePeak) this.samplePeak = a;
      }
      return s;
    });
    this.pre.process(work);
    this.hp.process(work);
    let i = 0;
    while (i < n) {
      const take = Math.min(n - i, this.hop - this.accN);
      for (let ch = 0; ch < work.length; ch++) {
        const w = work[ch];
        let s = 0;
        for (let k = i; k < i + take; k++) s += w[k] * w[k];
        this.acc[ch] += s;
      }
      this.accN += take;
      i += take;
      if (this.accN === this.hop) {
        let sum = 0;
        for (let ch = 0; ch < this.channels; ch++) sum += this.acc[ch] / this.hop;
        this.hops.push(sum);
        this.acc.fill(0);
        this.accN = 0;
      }
    }
  }

  private blockLoudness(hopsPerBlock: number): number[] {
    const out: number[] = [];
    for (let i = hopsPerBlock - 1; i < this.hops.length; i++) {
      let s = 0;
      for (let k = i - hopsPerBlock + 1; k <= i; k++) s += this.hops[k];
      out.push(-0.691 + 10 * Math.log10(s / hopsPerBlock + 1e-20));
    }
    return out;
  }

  /** Integrated loudness (LUFS) with absolute (-70) and relative (-10 LU) gating. */
  integrated(): number {
    const blocks: number[] = [];
    const powers: number[] = [];
    for (let i = 3; i < this.hops.length; i++) {
      const p = (this.hops[i] + this.hops[i - 1] + this.hops[i - 2] + this.hops[i - 3]) / 4;
      const l = -0.691 + 10 * Math.log10(p + 1e-20);
      if (l > -70) {
        blocks.push(l);
        powers.push(p);
      }
    }
    if (!powers.length) return -Infinity;
    const mean = powers.reduce((a, b) => a + b, 0) / powers.length;
    const rel = -0.691 + 10 * Math.log10(mean) - 10;
    let s = 0;
    let c = 0;
    for (let i = 0; i < blocks.length; i++) if (blocks[i] > rel) { s += powers[i]; c++; }
    return c ? -0.691 + 10 * Math.log10(s / c) : -Infinity;
  }

  /** Loudness range (LRA) in LU, from 3 s short-term blocks. */
  range(): number {
    const st = this.blockLoudness(30).filter((l) => l > -70);
    if (st.length < 2) return 0;
    const powers = st.map((l) => Math.pow(10, (l + 0.691) / 10));
    const rel = -0.691 + 10 * Math.log10(powers.reduce((a, b) => a + b, 0) / powers.length) - 20;
    const g = st.filter((l) => l > rel).sort((a, b) => a - b);
    if (g.length < 2) return 0;
    const q = (p: number) => g[Math.min(g.length - 1, Math.max(0, Math.round(p * (g.length - 1))))];
    return q(0.95) - q(0.1);
  }

  momentary(): number {
    const b = this.blockLoudness(4);
    return b.length ? b[b.length - 1] : -Infinity;
  }

  shortTerm(): number {
    if (this.hops.length < 30) return -Infinity;
    let s = 0;
    for (let k = this.hops.length - 30; k < this.hops.length; k++) s += this.hops[k];
    return -0.691 + 10 * Math.log10(s / 30 + 1e-20);
  }

  reset() {
    this.pre.reset();
    this.hp.reset();
    this.hops = [];
    this.acc.fill(0);
    this.accN = 0;
    this.samplePeak = 0;
  }
}
