import { APP_NAME, BRAND } from "@/lib/brand";

/** Block-waveform mark: a symmetric waveform stacked from square cells. */
const CELLS: [number, number, string, number?][] = [
  [7, 28, "#f43f5e"],
  [17, 18, "#f43f5e"], [17, 28, "#ef4444"], [17, 38, "#f43f5e"],
  [27, 8, "#ef4444"], [27, 18, "#f97316"], [27, 28, "#f97316"], [27, 38, "#f97316"], [27, 48, "#ef4444"],
  [37, 18, "#fb923c"], [37, 28, "#fbbf24"], [37, 38, "#fb923c"],
  [47, 28, "#fbbf24"], [47, 8, "#38bdf8", 0.55],
];

export function LogoMark({ size = 32, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" className={className} aria-hidden="true">
      {CELLS.map(([x, y, fill, opacity], i) => (
        <rect key={i} x={x} y={y} width="8" height="8" rx="1.5" fill={fill} opacity={opacity} />
      ))}
    </svg>
  );
}

export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={className} aria-label={APP_NAME}>
      {BRAND.first}
      <span className="bg-linear-to-r from-rose-400 via-red-400 to-orange-400 bg-clip-text text-transparent">{BRAND.second}</span>
    </span>
  );
}
