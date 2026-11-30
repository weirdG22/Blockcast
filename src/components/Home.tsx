"use client";
import { useEffect, useState } from "react";
import { importFiles, openFilePicker, fmtClock } from "@/state/actions";
import { openProject, refreshProjects, setNewProject, useEditor } from "@/state/store";
import { newProject } from "@/lib/project/defaults";
import { getStorage } from "@/lib/storage/local";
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
  await importFiles(files);
}

export default function Home() {
  const projects = useEditor((s) => s.projects);
  const persistent = useEditor((s) => s.storagePersistent);
  const [usage, setUsage] = useState<{ usage: number; quota: number }>();

  useEffect(() => {
    void getStorage().then((s) => s.estimate()).then(setUsage);
  }, [projects]);

  return (
    <div className="flex h-full flex-col items-center overflow-auto px-6 py-12">
      <div className="w-full max-w-3xl">
        <h1 className="text-2xl font-semibold">Podcast Editor</h1>
        <p className="mt-1 text-muted">
          Drag in WAV files from your RØDECaster (stereo mix or multitrack). Everything stays in your browser.
        </p>

        <div
          className="mt-8 flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-line bg-panel py-14 hover:border-accent"
          onClick={() => openFilePicker()}
        >
          <div className="text-lg">Drop audio files here, or click to browse</div>
          <div className="mt-2 text-muted">
            WAV / BWF / RF64 (markers are imported), plus MP3, M4A, FLAC, OGG. Several files at once = multitrack.
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          <Button onClick={() => setNewProject(newProject("Untitled episode"))}>New empty project</Button>
          {DEV && (
            <>
              <Button onClick={() => void loadDemo(["demo-stereo.wav"]).catch((e) => alert(e.message))}>Dev: stereo demo</Button>
              <Button onClick={() => void loadDemo(["demo-poly.wav"]).catch((e) => alert(e.message))}>Dev: 4-ch poly demo</Button>
              <Button onClick={() => void loadDemo(["demo-host.wav", "demo-guest.wav"]).catch((e) => alert(e.message))}>Dev: 2-file multitrack demo</Button>
              <Button onClick={() => void loadDemo(["demo-speech.wav"]).catch((e) => alert(e.message))}>Dev: speech demo</Button>
            </>
          )}
        </div>

        {!persistent && (
          <div className="mt-4 rounded-lg border border-warn/40 bg-warn/10 px-4 py-3 text-warn">
            This browser does not support persistent file storage. Projects will be lost on reload — use Chrome, Edge or Firefox.
          </div>
        )}

        <h2 className="mt-10 mb-3 text-sm font-semibold uppercase tracking-wider text-muted">Recent projects</h2>
        {projects.length === 0 && <div className="text-muted">No projects yet.</div>}
        <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel">
          {projects.map((p) => (
            <li key={p.id} className="flex items-center gap-4 px-4 py-3 hover:bg-panel2">
              <button className="flex-1 text-left" onClick={() => void openProject(p.id)}>
                <div className="font-medium">{p.name}</div>
                <div className="text-xs text-muted">
                  {fmtClock(p.durationSeconds, false)} · {p.trackCount} track{p.trackCount === 1 ? "" : "s"} · edited{" "}
                  {new Date(p.updatedAt).toLocaleString()}
                </div>
              </button>
              <Button
                size="sm"
                variant="danger"
                onClick={async () => {
                  if (!confirm(`Delete "${p.name}" and its audio from browser storage? This cannot be undone.`)) return;
                  await (await getStorage()).deleteProject(p.id);
                  await refreshProjects();
                }}
              >
                Delete
              </Button>
            </li>
          ))}
        </ul>
        {usage && (
          <div className="mt-3 text-xs text-muted">
            Browser storage used: {(usage.usage / 1e9).toFixed(2)} GB of {(usage.quota / 1e9).toFixed(0)} GB available
          </div>
        )}
      </div>
    </div>
  );
}
