"use client";
import { useState } from "react";
import { defaultChannelGroups, type ChannelGroup } from "@/lib/import";
import { resolveImportDialog } from "@/state/actions";
import { useEditor } from "@/state/store";
import { Button, Modal } from "../ui";

/**
 * Shown for multichannel ("poly") WAVs such as RØDECaster multitrack recordings:
 * choose which channels become tracks and pair channels into stereo tracks.
 */
export function ImportDialog() {
  const pending = useEditor((s) => s.pendingImport)!;
  const [groups, setGroups] = useState<Record<string, ChannelGroup[]>>(() =>
    Object.fromEntries(pending.files.map((f) => [f.meta.id, defaultChannelGroups(f, pending.channelPeakDb[f.meta.id])])),
  );

  const update = (fileId: string, fn: (g: ChannelGroup[]) => ChannelGroup[]) => setGroups((s) => ({ ...s, [fileId]: fn(s[fileId]) }));

  const pairWithNext = (fileId: string, i: number) =>
    update(fileId, (g) => {
      const a = g[i];
      const b = g[i + 1];
      if (!a || !b || a.channels.length !== 1 || b.channels.length !== 1) return g;
      const merged: ChannelGroup = { channels: [a.channels[0], b.channels[0]], name: a.name.replace(/ · Ch \d+$/, "") + ` · Ch ${a.channels[0] + 1}-${b.channels[0] + 1}`, include: a.include || b.include };
      return [...g.slice(0, i), merged, ...g.slice(i + 2)];
    });

  const split = (fileId: string, i: number) =>
    update(fileId, (g) => {
      const a = g[i];
      if (a.channels.length !== 2) return g;
      const base = a.name.replace(/ · Ch \d+-\d+$/, "");
      return [
        ...g.slice(0, i),
        { channels: [a.channels[0]], name: `${base} · Ch ${a.channels[0] + 1}`, include: a.include },
        { channels: [a.channels[1]], name: `${base} · Ch ${a.channels[1] + 1}`, include: a.include },
        ...g.slice(i + 1),
      ];
    });

  return (
    <Modal
      title="Multitrack import"
      width={640}
      onClose={() => resolveImportDialog(null)}
      footer={
        <>
          <Button onClick={() => resolveImportDialog(null)}>Cancel</Button>
          <Button variant="primary" onClick={() => resolveImportDialog(groups)}>
            Import {Object.values(groups).flat().filter((g) => g.include).length} tracks
          </Button>
        </>
      }
    >
      <p className="mb-3 text-muted">
        This file has more than two channels. Pick which channels become tracks. Silent channels are already unticked. Usually you want
        <b> either</b> the stereo mix <b>or</b> the individual mics, not both.
      </p>
      {pending.files.map((f) => (
        <div key={f.meta.id} className="mb-4">
          <div className="mb-1 font-medium">{f.file.name}</div>
          <table className="w-full text-xs">
            <thead className="text-muted">
              <tr>
                <th className="w-8 py-1 text-left">Use</th>
                <th className="w-20 text-left">Channels</th>
                <th className="text-left">Track name</th>
                <th className="w-20 text-right">Peak</th>
                <th className="w-28" />
              </tr>
            </thead>
            <tbody>
              {groups[f.meta.id].map((g, i) => {
                const peaks = pending.channelPeakDb[f.meta.id];
                const pk = peaks ? Math.max(...g.channels.map((c) => peaks[c] ?? -120)) : undefined;
                return (
                  <tr key={g.channels.join("-")} className="border-t border-line">
                    <td className="py-1">
                      <input type="checkbox" checked={g.include} onChange={(e) => update(f.meta.id, (gs) => gs.map((x, k) => (k === i ? { ...x, include: e.target.checked } : x)))} />
                    </td>
                    <td className="font-mono">{g.channels.map((c) => c + 1).join(" + ")}</td>
                    <td>
                      <input
                        className="h-6 w-full rounded border border-line bg-panel2 px-1 outline-none focus:border-accent"
                        value={g.name}
                        onChange={(e) => update(f.meta.id, (gs) => gs.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)))}
                      />
                    </td>
                    <td className="text-right font-mono">{pk === undefined ? "" : pk < -100 ? "silent" : `${pk.toFixed(1)} dB`}</td>
                    <td className="text-right">
                      {g.channels.length === 1 && i < groups[f.meta.id].length - 1 && groups[f.meta.id][i + 1].channels.length === 1 && (
                        <button className="text-accent hover:underline" onClick={() => pairWithNext(f.meta.id, i)}>pair as stereo</button>
                      )}
                      {g.channels.length === 2 && (
                        <button className="text-accent hover:underline" onClick={() => split(f.meta.id, i)}>split</button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ))}
    </Modal>
  );
}
