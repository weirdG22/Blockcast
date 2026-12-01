import { describe, expect, it } from "vitest";
import { buildMarkerChunks, buildWavHeader, encodePcm, parseWav } from "@/lib/audio/wav";
import { fingerprint } from "@/lib/media/fingerprint";
import { readerFromBlob } from "@/lib/media/reader";
import { verifyWav } from "@/lib/media/resolve";
import { newProject } from "@/lib/project/defaults";
import {
  foreignActiveLock, isConflictCopy, MemoryFolderFs, migrateProject, readProjectFolder, writeLock, writeProject, writeTranscripts,
  LOCK_STALE_MS, folderNameFor,
} from "@/lib/project/folder";
import type { Project, SourceMeta } from "@/lib/project/types";

const PC = { id: "pc", name: "Studio PC" };
const MAC = { id: "mac", name: "MacBook" };

describe("project folders", () => {
  it("increments the revision and records who saved", async () => {
    const fs = new MemoryFolderFs();
    const p = newProject("Ep 1");
    const r1 = await writeProject(fs, p, { baseRevision: undefined, machine: PC });
    expect(r1.ok && r1.project.revision).toBe(1);
    const r2 = await writeProject(fs, r1.ok ? r1.project : p, { baseRevision: 1, machine: PC });
    expect(r2.ok && r2.project.revision).toBe(2);
    expect(r2.ok && r2.project.savedBy?.name).toBe("Studio PC");
    const loaded = await readProjectFolder(fs);
    expect(loaded.project.revision).toBe(2);
  });

  it("refuses to overwrite a newer save from another machine unless forced", async () => {
    const fs = new MemoryFolderFs();
    const p = newProject("Ep 2");
    await writeProject(fs, p, { baseRevision: undefined, machine: PC }); // rev 1
    // The Mac opens rev 1 and saves rev 2.
    const onMac = await readProjectFolder(fs);
    await writeProject(fs, { ...onMac.project, name: "Edited on Mac" }, { baseRevision: 1, machine: MAC });
    // The PC still thinks it's on rev 1.
    const conflict = await writeProject(fs, { ...p, name: "Edited on PC" }, { baseRevision: 1, machine: PC });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.theirs.name).toBe("Edited on Mac");
      expect(conflict.theirs.savedBy?.name).toBe("MacBook");
    }
    const forced = await writeProject(fs, { ...p, name: "Edited on PC" }, { baseRevision: 1, machine: PC, force: true });
    expect(forced.ok && forced.project.revision).toBe(3);
  });

  it("detects sync-client conflict copies", async () => {
    expect(isConflictCopy("project-DESKTOP-AB12.json")).toBe(true);
    expect(isConflictCopy("project (Walter's conflicted copy 2026-11-30).json")).toBe(true);
    expect(isConflictCopy("project 2.json")).toBe(true);
    expect(isConflictCopy("project.json")).toBe(false);
    expect(isConflictCopy("transcripts.json")).toBe(false);
    const fs = new MemoryFolderFs();
    const p = newProject("Ep 3");
    await writeProject(fs, p, { baseRevision: undefined, machine: PC });
    await fs.writeText("project-MACBOOK.json", (await fs.readText("project.json"))!.text);
    const loaded = await readProjectFolder(fs);
    expect(loaded.conflicts.map((c) => c.name)).toEqual(["project-MACBOOK.json"]);
  });

  it("round-trips transcripts without storing the project id", async () => {
    const fs = new MemoryFolderFs();
    const p = newProject("Ep 4");
    await writeProject(fs, p, { baseRevision: undefined, machine: PC });
    await writeTranscripts(fs, [{ key: "s:0", projectId: p.id, sourceId: "s", channels: [0], words: [{ text: "hi", start: 0, end: 10 }], provider: "x", model: "y", createdAt: 1 }]);
    expect(fs.files.get("transcripts.json")!.text).not.toContain(p.id);
    const loaded = await readProjectFolder(fs);
    expect(loaded.transcripts[0].projectId).toBe(p.id);
    expect(loaded.transcripts[0].words[0].text).toBe("hi");
  });

  it("treats locks from other machines as active only while their heartbeat is fresh", async () => {
    const fs = new MemoryFolderFs();
    await writeLock(fs, MAC);
    const lock = JSON.parse(fs.files.get(".lock")!.text);
    expect(foreignActiveLock(lock, PC)?.machineName).toBe("MacBook");
    expect(foreignActiveLock(lock, MAC)).toBeUndefined();
    expect(foreignActiveLock(lock, PC, lock.heartbeat + LOCK_STALE_MS + 1)).toBeUndefined();
  });

  it("migrates version-1 projects and makes safe folder names", () => {
    const old = { ...newProject("x"), version: 1, revision: undefined } as unknown as Project;
    const m = migrateProject(old);
    expect(m.version).toBe(2);
    expect(m.revision).toBe(0);
    expect(folderNameFor('Ep 5: "Q&A" / live?')).toBe("Ep 5_ _Q&A_ _ live_.podproj");
  });
});

function wav(samples: Float32Array, markers: { position: number; label: string }[] = []) {
  const mk = buildMarkerChunks(markers);
  const header = buildWavHeader({ sampleRate: 8000, channels: 1, bitsPerSample: 24, format: "pcm", frames: samples.length }, mk.byteLength);
  const data = encodePcm([samples], 24, "pcm"); // 24-bit: no dither, so identical input gives identical bytes
  return new Blob([header, data, ...(data.byteLength & 1 ? [new Uint8Array(1)] : []), mk]);
}

describe("media identity", () => {
  const tone = (f: number) => Float32Array.from({ length: 8000 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * f * i) / 8000));

  it("fingerprints the audio data, not the header", async () => {
    const a = wav(tone(300));
    const b = wav(tone(300), [{ position: 100, label: "added later in another app" }]);
    const ia = await parseWav(a);
    const ib = await parseWav(b);
    const fa = await fingerprint(readerFromBlob(a), { offset: ia.dataOffset, length: ia.dataBytes });
    const fb = await fingerprint(readerFromBlob(b), { offset: ib.dataOffset, length: ib.dataBytes });
    expect(fa).toBe(fb);
    const c = wav(tone(301));
    const ic = await parseWav(c);
    expect(await fingerprint(readerFromBlob(c), { offset: ic.dataOffset, length: ic.dataBytes })).not.toBe(fa);
  });

  it("verifies candidate files: match, similar (same length), different (length)", async () => {
    const original = wav(tone(300));
    const info = await parseWav(original);
    const meta: SourceMeta = {
      id: "s", name: "s", originalName: "host.wav", sampleRate: 8000, channels: 1, frames: info.frames, format: "pcm", bitsPerSample: 24,
      blockAlign: info.blockAlign, dataOffset: info.dataOffset, chunks: [], converted: false,
      original: { name: "host.wav", size: original.size, fingerprint: await fingerprint(readerFromBlob(original), { offset: info.dataOffset, length: info.dataBytes }), direct: true },
    };
    meta.dataFingerprint = meta.original!.fingerprint;
    expect((await verifyWav(meta, readerFromBlob(original))).status).toBe("match");
    expect((await verifyWav(meta, readerFromBlob(wav(tone(300), [{ position: 5, label: "m" }])))).status).toBe("match");
    expect((await verifyWav(meta, readerFromBlob(wav(tone(500))))).status).toBe("similar");
    expect((await verifyWav(meta, readerFromBlob(wav(new Float32Array(4000))))).status).toBe("different");
  });
});
