"use client";
import { useEditor } from "@/state/store";
import { cx } from "./ui";

export function Toasts() {
  const toasts = useEditor((s) => s.toasts);
  return (
    <div className="pointer-events-none fixed bottom-10 left-1/2 z-[60] flex -translate-x-1/2 flex-col items-center gap-2">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={cx(
            "pointer-events-auto max-w-[640px] rounded-lg border px-4 py-2 shadow-lg",
            t.kind === "error" && "border-danger/50 bg-[#2a1517] text-[#fecaca]",
            t.kind === "success" && "border-ok/40 bg-[#10241c] text-[#bbf7d0]",
            t.kind === "info" && "border-line bg-panel2",
          )}
        >
          {t.text}
        </div>
      ))}
    </div>
  );
}

export function JobBar() {
  const jobs = useEditor((s) => s.jobs);
  if (!jobs.length) return null;
  return (
    <div className="flex items-center gap-4">
      {jobs.map((j) => (
        <div key={j.id} className="flex items-center gap-2">
          <span className="max-w-[340px] truncate text-muted">{j.label}</span>
          <div className="h-1.5 w-32 overflow-hidden rounded bg-line">
            <div className="h-full bg-accent transition-[width]" style={{ width: `${Math.round(j.fraction * 100)}%` }} />
          </div>
          <span className="w-9 font-mono text-[11px] tabular-nums">{Math.round(j.fraction * 100)}%</span>
          {j.cancel && (
            <button className="text-muted hover:text-danger" onClick={j.cancel}>
              Cancel
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
