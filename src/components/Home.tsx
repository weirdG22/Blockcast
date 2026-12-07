"use client";
import { useEffect, useState } from "react";
import { APP_NAME } from "@/lib/brand";
import { canUseFolders, desktop, type UpdateStatus } from "@/lib/desktop";
import { inputsFromFiles } from "@/lib/import";
import { newProject } from "@/lib/project/defaults";
import { getCache } from "@/lib/storage/local";
import { fmtClock, importFiles, openFilePicker } from "@/state/actions";
import { forgetRecent, newDocument, openProjectFolder, openRecent, type RecentEntry } from "@/state/document";
import { useEditor } from "@/state/store";
import { LogoMark, Wordmark } from "./Logo";
import { Button, cx } from "./ui";

const DEV = process.env.NODE_ENV === "development";

async function loadDemo(names: string[]) {
  const files = await Promise.all(
    names.map(async (n) => {
      const res = await fetch(`/dev-samples/${n}`);
      if (!res.ok) throw new Error(`Missing /dev-samples/${n} — run "npm run gen:samples"`);
      return new File([await res.blob()], n, { type: "audio/wav" });
    }),
  );
  await importFiles(inputsFromFiles(files));
}

/** Decorative grid cells: [column from centre, row, size in cells, color, peak opacity, twinkle delay]. Kept clear of the content column. */
const CELLS: [number, number, number, string, number, number][] = [
  [-12, 1, 1, "#fb7185", 0.5, 0],
  [-11, 2, 2, "#a78bfa", 0.4, 1.2],
  [-14, 4, 1, "#fcd34d", 0.45, 2.4],
  [-10, 5, 1, "#7dd3fc", 0.45, 3.1],
  [-15, 0, 1, "#fdba74", 0.4, 4.2],
  [-13, 7, 1, "#f0abfc", 0.35, 5.0],
  [10, 0, 1, "#fcd34d", 0.5, 0.6],
  [11, 2, 1, "#fda4af", 0.45, 1.8],
  [10, 4, 2, "#7dd3fc", 0.35, 2.9],
  [13, 1, 1, "#a78bfa", 0.45, 3.6],
  [14, 5, 1, "#f0abfc", 0.4, 4.6],
  [14, 6, 1, "#f0abfc", 0.4, 4.6],
  [15, 6, 1, "#f0abfc", 0.4, 4.6],
  [12, 7, 1, "#fdba74", 0.35, 5.4],
];

/** Small block colors for the recent-projects list, picked by project id so each keeps its color. */
const ROW_COLORS = ["#fb7185", "#fdba74", "#fcd34d", "#7dd3fc", "#a78bfa", "#f0abfc"];
function rowColor(id: string) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return ROW_COLORS[Math.abs(h) % ROW_COLORS.length];
}

function updateText(s: UpdateStatus) {
  switch (s.state) {
    case "checking":
      return "Checking for updates…";
    case "none":
      return "You're up to date.";
    case "available":
      return `Version ${s.version} is available.`;
    case "downloading":
      return `Downloading ${s.version ? `version ${s.version}` : "the update"}…${s.percent !== undefined ? ` ${Math.round(s.percent)}%` : ""}`;
    case "ready":
      return `Version ${s.version} is ready.`;
    case "error":
      return "Couldn't check for updates. Check your connection and try again.";
    case "unavailable":
      return "Update checks only run in installed release builds.";
  }
}

/** App version, plus a "Check for updates" button in the desktop app. */
function VersionFooter() {
  const version = desktop?.version ?? process.env.NEXT_PUBLIC_APP_VERSION;
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [asked, setAsked] = useState(false);
  useEffect(() => desktop?.updates.onStatus(setStatus), []);
  // Background checks stay quiet unless they found something; results of a click always show.
  const shown = status && (asked || status.state === "available" || status.state === "downloading" || status.state === "ready") ? status : null;
  const busy = status?.state === "checking" || status?.state === "downloading";

  return (
    <footer className="mt-14 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs text-muted">
      <span className="flex items-center gap-1.5">
        <LogoMark size={14} />
        {APP_NAME}
        {version && <span className="tabular-nums">{version}</span>}
        {!desktop && <span>· web</span>}
      </span>
      {desktop && (
        <>
          <span aria-hidden>·</span>
          {shown && (shown.state === "available" || shown.state === "ready") ? (
            <button className="font-semibold text-rose-300 hover:text-rose-200" onClick={() => desktop!.updates.install()}>
              {shown.state === "ready" ? "Restart to update" : "Download"}
            </button>
          ) : (
            <button
              className="hover:text-text disabled:opacity-50"
              disabled={busy}
              onClick={() => {
                setAsked(true);
                desktop!.updates.check();
              }}
            >
              Check for updates
            </button>
          )}
          {shown && <span className={shown.state === "error" ? "text-warn" : undefined}>{updateText(shown)}</span>}
        </>
      )}
    </footer>
  );
}

function whereLabel(r: RecentEntry) {
  if (r.location.kind === "browser") return "This browser";
  if (r.location.kind === "folder") return r.location.label;
  return r.location.path;
}

export default function Home() {
  const recents = useEditor((s) => s.recents);
  const persistent = useEditor((s) => s.storagePersistent);
  const [usage, setUsage] = useState<{ usage: number; quota: number }>();

  useEffect(() => {
    void getCache().then((c) => c.estimate()).then(setUsage);
  }, [recents]);

  return (
    <div className="relative h-full overflow-auto font-body">
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-[560px] overflow-hidden">
        <div className="brand-grid absolute inset-0" />
        {CELLS.map(([x, y, size, color, peak, delay], i) => (
          <div
            key={i}
            className="brand-cell"
            style={{ "--x": x, "--y": y, "--s": size, "--peak": peak, "--delay": `${delay}s`, background: color } as React.CSSProperties}
          />
        ))}
      </div>

      <div className="relative mx-auto w-full max-w-3xl px-6 pt-14 pb-12">
        <div className="brand-rise flex items-center gap-4">
          <LogoMark size={56} />
          <h1 className="font-display text-[34px] leading-none font-extrabold">
            <Wordmark />
          </h1>
        </div>
        <p className="brand-rise mt-5 font-display text-xl font-bold [animation-delay:80ms]">
          Cut the ums.{" "}
          <span className="bg-linear-to-r from-rose-400 via-red-400 to-orange-400 bg-clip-text text-transparent">Keep the conversation.</span>
        </p>
        <p className="brand-rise mt-2 max-w-2xl leading-relaxed text-muted [animation-delay:120ms]">
          Drop in WAV files from your RØDECaster (stereo mix or multitrack). Projects are small folders you can keep in OneDrive or iCloud.
          Your recordings stay where they are.
        </p>

        <div className="brand-rise mt-6 flex flex-wrap gap-2 [animation-delay:160ms]">
          {canUseFolders && <Button variant="primary" className="h-9 rounded-lg px-4" onClick={() => void openProjectFolder()}>Open project…</Button>}
          <Button variant={canUseFolders ? "default" : "primary"} className="h-9 rounded-lg px-4" onClick={() => void openFilePicker()}>Import audio…</Button>
          <Button className="h-9 rounded-lg px-4" onClick={() => void newDocument(newProject("Untitled episode"))}>New empty project</Button>
        </div>

        <div
          className="brand-rise group mt-4 flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed border-line bg-panel/70 px-6 py-12 text-center backdrop-blur-md transition-colors [animation-delay:200ms] hover:border-rose-400/60"
          onClick={() => void openFilePicker()}
        >
          <div aria-hidden className="mb-4 grid grid-cols-3 gap-1 transition-transform group-hover:translate-y-0.5">
            <span className="size-3 rounded-[3px] bg-rose-400/80" />
            <span className="size-3 rounded-[3px] bg-orange-300/80" />
            <span className="size-3 rounded-[3px] bg-amber-300/80" />
            <span />
            <span className="size-3 rounded-[3px] bg-orange-300/80" />
          </div>
          <div className="font-display text-lg font-bold">Drop audio files here to start a new project</div>
          <div className="mt-2 text-muted">
            WAV / BWF / RF64 (markers are imported), plus MP3, M4A, FLAC, OGG. Several files at once = multitrack.
          </div>
        </div>

        {DEV && (
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" onClick={() => void loadDemo(["demo-stereo.wav"]).catch((e) => alert(e.message))}>Dev: stereo demo</Button>
            <Button size="sm" onClick={() => void loadDemo(["demo-poly.wav"]).catch((e) => alert(e.message))}>Dev: 4-ch poly demo</Button>
            <Button size="sm" onClick={() => void loadDemo(["demo-host.wav", "demo-guest.wav"]).catch((e) => alert(e.message))}>Dev: 2-file multitrack demo</Button>
            <Button size="sm" onClick={() => void loadDemo(["demo-speech.wav"]).catch((e) => alert(e.message))}>Dev: speech demo</Button>
          </div>
        )}

        {!canUseFolders && (
          <div className="mt-4 rounded-xl border border-line bg-panel2/80 px-4 py-3 text-muted backdrop-blur-md">
            This browser can&apos;t save project folders, so projects are kept inside the browser. Use Chrome or Edge, or the desktop app, to save
            projects as folders you can sync between computers.
          </div>
        )}
        {!persistent && (
          <div className="mt-4 rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-warn">
            This browser doesn&apos;t support persistent file storage. Imported audio must be located again after a reload.
          </div>
        )}

        <h2 className="mt-10 mb-3 font-display text-base font-bold">Recent projects</h2>
        {recents.length === 0 && <div className="text-muted">No projects yet.</div>}
        <ul className={cx("divide-y divide-line overflow-hidden rounded-2xl bg-panel/70 backdrop-blur-md", recents.length > 0 && "border border-line")}>
          {recents.map((r) => (
            <li key={r.id} className="flex items-center gap-4 px-4 py-3 hover:bg-panel2">
              <span aria-hidden className="size-2.5 shrink-0 rounded-[3px]" style={{ background: rowColor(r.id) }} />
              <button className="min-w-0 flex-1 text-left" onClick={() => void openRecent(r)}>
                <div className="font-medium">{r.name}</div>
                <div className="truncate text-xs text-muted">
                  {fmtClock(r.durationSeconds, false)} · {r.trackCount} track{r.trackCount === 1 ? "" : "s"} · edited {new Date(r.updatedAt).toLocaleString()}
                </div>
              </button>
              <span
                className="max-w-56 shrink-0 truncate rounded bg-panel2 px-2 py-0.5 text-[11px] text-muted"
                title={r.location.kind === "browser" ? "Stored inside this browser" : `Project folder: ${whereLabel(r)}`}
              >
                {r.location.kind === "browser" ? "This browser" : `📁 ${whereLabel(r)}`}
              </span>
              {r.location.kind === "browser" ? (
                <Button
                  size="sm"
                  variant="danger"
                  onClick={async () => {
                    if (!confirm(`Delete "${r.name}" from this browser? Your audio files are not affected. This cannot be undone.`)) return;
                    await forgetRecent(r, true);
                  }}
                >
                  Delete
                </Button>
              ) : (
                <Button size="sm" variant="ghost" title="Remove from this list (the folder is not deleted)" onClick={() => void forgetRecent(r, false)}>
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
        {usage && !desktop && (
          <div className="mt-3 text-xs text-muted">
            Browser storage used: {(usage.usage / 1e9).toFixed(2)} GB of {(usage.quota / 1e9).toFixed(0)} GB available (waveforms and caches)
          </div>
        )}
        <VersionFooter />
      </div>
    </div>
  );
}
