"use client";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { getEngine } from "@/lib/engine";
import { peakRange } from "@/lib/audio/peaks";
import { clipEnd, projectLength } from "@/lib/project/ops";
import { setView, useEditor } from "@/state/store";

const H = 34;

/** Whole-episode minimap: shows the full waveform, markers and the visible window; click/drag to navigate. */
export function Overview() {
  const ref = useRef<HTMLCanvasElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const project = useEditor((s) => s.project)!;
  const view = useEditor((s) => s.view);
  const engine = getEngine();
  const ver = useRef(0);
  const peaksVersion = useSyncExternalStore((cb) => engine.onPeaks(() => { ver.current++; cb(); }), () => ver.current, () => 0);
  const bg = useRef<ImageData | null>(null);
  const widthRef = useRef(0);

  // Draw waveform background when project/peaks change.
  useEffect(() => {
    const c = ref.current;
    const w = wrap.current?.clientWidth ?? 0;
    if (!c || !w) return;
    widthRef.current = w;
    c.width = w;
    c.height = H;
    const g = c.getContext("2d", { willReadFrequently: true })!;
    g.fillStyle = "#0c0e12";
    g.fillRect(0, 0, w, H);
    const len = Math.max(1, projectLength(project));
    const spp = len / w;
    const mid = H / 2;
    for (const t of project.tracks) {
      if (t.mute) continue;
      g.fillStyle = t.color + "aa";
      for (const c0 of t.clips) {
        const meta = project.sources.find((x) => x.id === c0.sourceId);
        const peaks = meta && engine.peaksFor(meta);
        if (!peaks) continue;
        const x0 = Math.floor(c0.start / spp);
        const x1 = Math.ceil(clipEnd(c0) / spp);
        for (let x = x0; x < x1; x++) {
          const a = Math.max(x * spp, c0.start);
          const b = Math.min((x + 1) * spp, clipEnd(c0));
          if (b <= a) continue;
          const [mn, mx] = peakRange(peaks, c0.channels, c0.srcStart + (a - c0.start), c0.srcStart + (b - c0.start));
          g.fillRect(x, mid - mx * (mid - 2), 1, Math.max(1, (mx - mn) * (mid - 2)));
        }
      }
    }
    for (const m of project.markers) {
      g.fillStyle = m.color;
      g.fillRect(Math.round(m.time / spp), 0, 1, H);
    }
    bg.current = g.getImageData(0, 0, w, H);
  }, [project, peaksVersion, engine, view.width]);

  // Draw viewport rectangle.
  useEffect(() => {
    const c = ref.current;
    if (!c || !bg.current) return;
    const g = c.getContext("2d", { willReadFrequently: true })!;
    g.putImageData(bg.current, 0, 0);
    const w = widthRef.current;
    const len = Math.max(1, projectLength(project));
    const x0 = (view.scroll / len) * w;
    const x1 = ((view.scroll + view.width * view.spp) / len) * w;
    g.fillStyle = "rgba(79,156,247,0.15)";
    g.fillRect(x0, 0, Math.max(2, x1 - x0), H);
    g.strokeStyle = "rgba(79,156,247,0.9)";
    g.strokeRect(x0 + 0.5, 0.5, Math.max(2, x1 - x0) - 1, H - 1);
  });

  const navigate = (clientX: number) => {
    const el = wrap.current!;
    const r = el.getBoundingClientRect();
    const len = Math.max(1, projectLength(project));
    const t = ((clientX - r.left) / r.width) * len;
    const v = useEditor.getState().view;
    setView({ scroll: t - (v.width * v.spp) / 2 });
  };

  return (
    <div
      ref={wrap}
      className="shrink-0 cursor-pointer border-b border-line"
      style={{ height: H }}
      onPointerDown={(e) => {
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        navigate(e.clientX);
        const move = (ev: PointerEvent) => navigate(ev.clientX);
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      }}
      title="Overview — click or drag to navigate"
    >
      <canvas ref={ref} className="block h-full w-full" />
    </div>
  );
}
