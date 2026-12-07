"use client";
import { useEffect, useState } from "react";
import { canUseFolders, desktop } from "@/lib/desktop";
import { inputsFromFiles } from "@/lib/import";
import { newProject } from "@/lib/project/defaults";
import { getCache } from "@/lib/storage/local";
import { fmtClock, importFiles, openFilePicker } from "@/state/actions";
import { forgetRecent, newDocument, openProjectFolder, openRecent, type RecentEntry } from "@/state/document";
import { useEditor } from "@/state/store";
import { Button } from "./ui";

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
    <div className="flex h-full flex-col items-center overflow-auto px-6 py-12">
      <div className="w-full max-w-3xl">
        <h1 className="text-2xl font-semibold">Podcast Editor</h1>
        <p className="mt-1 text-muted">
          Drop in WAV files from your RØDECaster (stereo mix or multitrack). Projects are small folders you can keep in OneDrive or iCloud.
          Your recordings stay where they are.
        </p>

        <div className="mt-6 flex flex-wrap gap-2">
          {canUseFolders && <Button variant="primary" onClick={() => void openProjectFolder()}>Open project…</Button>}
          <Button onClick={() => void openFilePicker()}>Import audio…</Button>
          <Button onClick={() => void newDocument(newProject("Untitled episode"))}>New empty project</Button>
        </div>

        <div
          className="mt-4 flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-line bg-panel px-6 py-12 text-center hover:border-accent"
          onClick={() => void openFilePicker()}
        >
          <div className="text-lg">Drop audio files here to start a new project</div>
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
          <div className="mt-4 rounded-lg border border-line bg-panel2 px-4 py-3 text-muted">
            This browser can&apos;t save project folders, so projects are kept inside the browser. Use Chrome or Edge, or the desktop app, to save
            projects as folders you can sync between computers.
          </div>
        )}
        {!persistent && (
          <div className="mt-4 rounded-lg border border-warn/40 bg-warn/10 px-4 py-3 text-warn">
            This browser doesn&apos;t support persistent file storage. Imported audio must be located again after a reload.
          </div>
        )}

        <h2 className="mt-10 mb-3 text-sm font-semibold uppercase tracking-wider text-muted">Recent projects</h2>
        {recents.length === 0 && <div className="text-muted">No projects yet.</div>}
        <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">
          {recents.map((r) => (
            <li key={r.id} className="flex items-center gap-4 px-4 py-3 hover:bg-panel2">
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
      </div>
    </div>
  );
}
