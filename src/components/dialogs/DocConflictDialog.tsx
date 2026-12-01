"use client";
import { resolveDialog } from "@/state/document";
import { useEditor } from "@/state/store";
import { Button, Modal } from "../ui";

const when = (t?: number) => (t ? new Date(t).toLocaleString() : "an unknown time");

/** Decisions the user has to make about sync: locks, conflict copies, and changes saved on another machine. */
export function DocConflictDialog() {
  const d = useEditor((s) => s.docDialog);
  if (!d) return null;

  if (d.kind === "lock") {
    const mins = Math.max(1, Math.round((Date.now() - d.lock.heartbeat) / 60000));
    return (
      <Modal
        title="Project is open on another computer"
        width={520}
        onClose={() => void resolveDialog("readonly")}
        footer={
          <>
            <Button onClick={() => void resolveDialog("readonly")}>Open read-only</Button>
            <Button variant="primary" onClick={() => void resolveDialog("takeover")}>Edit here anyway</Button>
          </>
        }
      >
        <p>
          <b>{d.lock.machineName}</b> had this project open {mins} minute{mins === 1 ? "" : "s"} ago.
        </p>
        <p className="mt-2 text-muted">
          If both computers edit at once, the sync service will create conflicting copies. If you&apos;ve closed it there (or that computer is off),
          it&apos;s safe to edit here. Your changes will still never silently overwrite theirs.
        </p>
      </Modal>
    );
  }

  if (d.kind === "conflictCopies") {
    return (
      <Modal
        title="Conflicting copies found"
        width={560}
        onClose={() => useEditor.setState({ docDialog: null })}
        footer={
          <>
            <Button variant="ghost" onClick={() => useEditor.setState({ docDialog: null })}>Decide later</Button>
            <Button variant="danger" onClick={() => void resolveDialog("dismiss")}>Delete the copies</Button>
          </>
        }
      >
        <p className="mb-3 text-muted">
          Your sync service saved {d.copies.length === 1 ? "another version" : `${d.copies.length} other versions`} of this project next to it. That
          usually happens when it was edited on two computers at once. You&apos;re looking at the main version; open a copy instead if it has the changes you want.
        </p>
        <ul className="divide-y divide-line rounded-lg border border-line">
          {d.copies.map((c, i) => (
            <li key={c.name} className="flex items-center gap-3 px-3 py-2 text-xs">
              <div className="flex-1">
                <div className="font-mono">{c.name}</div>
                <div className="text-muted">
                  Saved {when(c.project.updatedAt)}
                  {c.project.savedBy ? ` on ${c.project.savedBy.name}` : ""}
                </div>
              </div>
              <Button size="sm" onClick={() => void resolveDialog("theirs", i)}>Use this version</Button>
            </li>
          ))}
        </ul>
      </Modal>
    );
  }

  if (d.kind === "saveConflict" || d.kind === "remoteChange") {
    const who = d.theirs.savedBy?.name ?? "another computer";
    return (
      <Modal
        title={d.kind === "saveConflict" ? "The project was changed elsewhere" : "New changes arrived from sync"}
        width={560}
        onClose={() => useEditor.setState({ docDialog: null })}
        footer={
          <>
            <Button onClick={() => void resolveDialog("copy")}>Keep mine as a copy…</Button>
            <Button onClick={() => void resolveDialog("theirs")}>Load their version</Button>
            <Button variant="danger" onClick={() => void resolveDialog("mine")}>Overwrite with mine</Button>
          </>
        }
      >
        <p>
          <b>{who}</b> saved this project at {when(d.theirs.updatedAt)}, while you have unsaved changes here.
        </p>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-muted">
          <li><b>Keep mine as a copy</b> saves your version as a separate project, so nothing is lost.</li>
          <li><b>Load their version</b> discards your unsaved changes here.</li>
          <li><b>Overwrite with mine</b> replaces their changes with yours.</li>
        </ul>
      </Modal>
    );
  }

  // recover
  return (
    <Modal
      title="Recover unsaved changes?"
      width={540}
      onClose={() => void resolveDialog("theirs")}
      footer={
        <>
          <Button onClick={() => void resolveDialog("theirs")}>Discard mine</Button>
          <Button variant="primary" onClick={() => void resolveDialog("mine")}>Recover mine</Button>
        </>
      }
    >
      <p>
        This computer has edits from {when(d.journal.at)} that were never saved to the project folder. Since then, the project was saved on{" "}
        <b>{d.theirs.savedBy?.name ?? "another computer"}</b>.
      </p>
      <p className="mt-2 text-muted">
        Recovering keeps your edits and replaces theirs on the next save. To keep both, recover and then use Save As to save your edits as a copy.
      </p>
    </Modal>
  );
}
