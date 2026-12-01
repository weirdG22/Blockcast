"use client";
import { useState } from "react";
import { inputsFromDataTransfer } from "@/lib/import";
import { allowAccess, locateDropped, locateOne, searchForMissing } from "@/state/media";
import { useEditor } from "@/state/store";
import { Button, Modal, cx } from "../ui";

const fmtSize = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
const fmtDur = (frames: number, sr: number) => {
  const s = Math.round(frames / sr);
  const h = Math.floor(s / 3600);
  return `${h ? `${h}:` : ""}${String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0")}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * Shown when a project's audio isn't on this machine yet (e.g. opened from a synced folder on another computer).
 * Projects reference audio rather than copying it, so each machine points to its own copy once.
 */
export function LocateDialog() {
  const project = useEditor((s) => s.project);
  const missing = useEditor((s) => s.missingMedia);
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const close = () => useEditor.setState({ dialog: null });
  if (!project) return null;
  const sources = project.sources;
  const missingIds = new Set(missing.map((m) => m.meta.id));
  const needPerm = missing.some((m) => m.needsPermission);
  const run = (fn: () => Promise<void>) => async () => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={missing.length ? "Locate audio files" : "All audio found"}
      width={680}
      onClose={close}
      footer={
        <>
          {missing.length > 0 && <Button variant="ghost" onClick={close}>Open without audio</Button>}
          <div className="flex-1" />
          <Button variant="primary" onClick={close}>{missing.length ? "Done" : "Continue editing"}</Button>
        </>
      }
    >
      <div
        className={cx("rounded-lg", over && "ring-2 ring-accent")}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOver(false);
          void inputsFromDataTransfer(e.dataTransfer).then((inputs) => run(() => locateDropped(inputs))());
        }}
      >
        <p className="mb-3 text-muted">
          {missing.length
            ? `This project uses ${missing.length} recording${missing.length === 1 ? "" : "s"} that ${missing.length === 1 ? "isn't" : "aren't"} on this computer yet. Point to ${missing.length === 1 ? "it" : "them"} once and this computer will remember. Projects never store audio, so they stay small enough to sync.`
            : "Every recording in this project is available on this computer."}
        </p>
        <table className="w-full text-xs">
          <thead className="text-left text-muted">
            <tr>
              <th className="w-6 py-1" />
              <th>Recording</th>
              <th className="w-20 text-right">Length</th>
              <th className="w-20 text-right">Size</th>
              <th className="w-28" />
            </tr>
          </thead>
          <tbody>
            {sources.map((s) => {
              const m = missing.find((x) => x.meta.id === s.id);
              const found = !missingIds.has(s.id);
              return (
                <tr key={s.id} className="border-t border-line align-top">
                  <td className="py-2">{found ? <span className="text-ok">✓</span> : <span className="text-warn">?</span>}</td>
                  <td className="py-2">
                    <div className="font-medium">{s.original?.name ?? s.originalName}</div>
                    {m?.needsPermission && <div className="text-[11px] text-muted">Found before; the browser needs permission again.</div>}
                    {m?.problem && <div className="text-[11px] text-warn">{m.problem}</div>}
                  </td>
                  <td className="py-2 text-right font-mono">{fmtDur(s.frames, s.sampleRate)}</td>
                  <td className="py-2 text-right font-mono">{s.original ? fmtSize(s.original.size) : ""}</td>
                  <td className="py-2 text-right">
                    {!found && (
                      <Button size="sm" disabled={busy} onClick={run(() => locateOne(s))}>
                        Locate…
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {missing.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-line pt-3">
            {needPerm && (
              <Button variant="primary" disabled={busy} onClick={run(allowAccess)}>
                Allow access
              </Button>
            )}
            <Button disabled={busy} onClick={run(() => searchForMissing(remember))}>
              Search a folder…
            </Button>
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              Remember this folder and search it automatically next time
            </label>
            <span className="w-full text-[11px] text-muted">You can also drop the files here.</span>
          </div>
        )}
      </div>
    </Modal>
  );
}
