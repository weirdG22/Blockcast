"use client";
import type { JobRequest } from "@/workers/jobs.worker";

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
export type JobPayload = DistributiveOmit<Exclude<JobRequest, { type: "cancel" }>, "id">;

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  onProgress?: (f: number, label?: string) => void;
}

let worker: Worker | undefined;
const pending = new Map<string, Pending>();
let seq = 0;

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL("../workers/jobs.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent) => {
      const msg = e.data as { type: string; id: string; fraction?: number; label?: string; result?: unknown; message?: string };
      const p = pending.get(msg.id);
      if (!p) return;
      if (msg.type === "progress") p.onProgress?.(msg.fraction ?? 0, msg.label);
      else if (msg.type === "done") {
        pending.delete(msg.id);
        p.resolve(msg.result);
      } else if (msg.type === "error") {
        pending.delete(msg.id);
        p.reject(new Error(msg.message));
      }
    };
    worker.onerror = (e) => {
      for (const p of pending.values()) p.reject(new Error(e.message || "Worker crashed"));
      pending.clear();
      worker = undefined;
    };
  }
  return worker;
}

export interface JobHandle<T> {
  id: string;
  promise: Promise<T>;
  cancel: () => void;
}

export function runJob<T>(payload: JobPayload, onProgress?: (f: number, label?: string) => void): JobHandle<T> {
  const id = `job${++seq}`;
  const w = getWorker();
  const promise = new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject, onProgress });
  });
  const transfer = payload.type === "export" && payload.port ? [payload.port] : [];
  w.postMessage({ ...payload, id }, transfer);
  return { id, promise, cancel: () => w.postMessage({ type: "cancel", id }) };
}
