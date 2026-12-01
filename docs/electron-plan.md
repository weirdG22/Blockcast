# Desktop app plan (Electron)

> **Status (2026-11-30):** Phases 0–4 are implemented. See the README for how to use, build and release. Not done yet: a Windows GPU (Vulkan/CUDA) whisper.cpp build; macOS builds run in CI only (no Mac available locally) and are untested on hardware.

Goal: a desktop editor for **Windows and macOS** that stores projects as **real folders on disk**. A project can move between machines (cloud-sync folder, USB) and nothing depends on browser storage. The web version on Vercel keeps working from the same codebase.

## Why Electron (not Tauri)

The editor depends on Chromium features: WebGPU (in-browser Whisper), AudioWorklet, the File System APIs, and cross-origin isolation for multi-threaded WASM.

- **Tauri** on macOS runs in WKWebView, which is Safari's engine. Every audio feature would need testing twice, and some bugs would appear on only one machine.
- **Electron** ships its own Chromium, so behaviour is identical on Windows, macOS and in Chrome.

The cost is a larger app: about 150 MB installed and more memory.

## Target architecture

```
┌──────────────── Renderer (the existing Next.js app, static export) ────────────────┐
│ UI · store · Renderer/DSP · Player (AudioWorklet)                                  │
│   │ StorageBackend ──► DesktopBackend (IPC)        jobs.worker / transcribe.worker │
│   │ MediaReader    ──► fetch("media://<id>", Range) ◄── also works inside workers  │
└───┼───────────────────────────────────────────────────────────────┬────────────────┘
    │ preload: window.desktop (contextBridge, minimal typed API)    │ MessagePort (export bytes)
┌───▼───────────────────────────────── Main process ────────────────▼────────────────┐
│ app:// protocol (serves /out) · media:// protocol (byte ranges of referenced audio)│
│ project folder I/O (atomic writes, lock file) · dialogs · native menu · updater    │
│ sidecars: ffmpeg (decode/encode) · whisper.cpp (Metal / Vulkan / CUDA)             │
└────────────────────────────────────────────────────────────────────────────────────┘
```

Key decisions:

- **Static export.** The app is entirely client-side, so `next build` with `output: "export"` produces plain files. Electron serves them through a privileged `app://` scheme, not `file://`, so that workers, `fetch`, the AudioWorklet and COOP/COEP headers all work.
- **Media through a protocol, not IPC.** `WavSource` currently reads `Blob.slice()`. It will read through a small `MediaReader` interface (`size`, `read(offset, length)`).
  - On the web: Blob-backed.
  - On desktop: `fetch("media://…", { headers: { Range } })`, answered by the main process with `fs` reads.
  - This works inside Web Workers, which can't call Electron IPC. Multi-GB files are never loaded whole.
- **Exports stream straight to disk.** The jobs worker gets a `MessagePort` connected to the main process and sends encoded chunks, which main writes to the chosen file. This replaces the OPFS export sink.
- **Security defaults:** `contextIsolation: true`, `sandbox: true`, no `nodeIntegration`, a strict CSP, and a preload API that only exposes the handful of operations the app needs.

## Project file format (`.podproj` folder)

Projects move between the PC and the Mac **through a cloud-sync folder** (OneDrive, which the user already uses; iCloud and Dropbox behave similarly). The project is kept **lightweight**: it holds the edit and transcripts only. **Audio is referenced, never copied in.** Each machine points to its own copy of the recordings.

```
Episode 12.podproj/            ← lives in the synced folder; typically a few hundred KB
  project.json                 edits, tracks, markers, fx, master, media identities
                               (+ revision, savedBy, savedAt)
  transcripts.json             word timings, keyed by source + channels
  .lock                        machine name + heartbeat while open (advisory)

<app data>/                    ← local to each machine, never synced
  media-map.json               project/source id → where that audio lives *on this machine*
  search-folders.json          folders to look in automatically (e.g. your RØDECaster exports)
  projects/<project id>/
    peaks/*.bin                waveform overview (rebuilt in seconds if missing)
    autosave/                  crash-recovery journal, written every few seconds
    backups/                   last N saved versions of project.json
```

- **No machine paths in the project.** `project.json` stores each source's *identity*: original file name, size, sample rate, channels, frame count, and a fingerprint (hash of the first and last MiB of the audio data, not the header, so retagging a file doesn't break it). Where the file lives is per-machine and kept in local `media-map.json`, so `C:\…` and `/Users/…` never collide.
- **Atomic saves:** write `project.json.tmp`, then rename. The sync client never uploads a half-written file.
- **Optional "Collect audio into project…"** command for archiving a finished episode or handing it to someone else. It's never the default.

## Locating audio on each machine

On open, every source is resolved in this order. The first match wins and is remembered in `media-map.json`.

1. **This machine's remembered path.** The file is there, with matching size and fingerprint.
2. **Next to the project.** A file with the same name in the project's parent folder or a sibling `Recordings/` folder. This is free if you also keep recordings in the synced folder.
3. **Remembered search folders.** Every folder you've located audio in before is scanned (name and size first, then fingerprint), so after the first time on a machine, new projects usually resolve automatically.

Anything still unresolved opens the **"Locate audio files"** dialog:

```
This project uses 3 audio files that aren't on this machine yet.

  ✓ 5-raw (stereo mix).wav      1:02:14 · 1.0 GB   found in D:\Rodecaster\Show 5
  ? Host mic.wav                1:02:14 · 512 MB   [Locate…]
  ? Guest mic.wav               1:02:14 · 512 MB   [Locate…]

  [Search a folder…]   ☑ Remember this folder for next time
  [Open without audio (read-only)]                 [Done]
```

- **Locate…** opens a file picker filtered to audio. **Search a folder…** scans recursively and fills in every match at once, which helps because RØDECaster multitrack exports sit together.
- **Verification:** a picked file must match frame count and sample rate. The fingerprint is checked too:
  - Mismatch but same length (for example a re-exported file): warn and allow "Use anyway".
  - Different length: refuse, since the edits would land in the wrong places.
- **Open without audio:** markers, transcript and edit list are still viewable, and playback and export are disabled until the audio is located.
- The same dialog appears mid-session if a file disappears (drive unplugged, file moved).

## Cloud-sync safety

Only small text files sync, but sync is still not instant or atomic, so the app guards against "the other machine's changes haven't arrived yet".

- **Save less often to the synced folder.** Every edit goes to the local autosave journal right away. `project.json` is written when editing pauses (about 10 s idle), on explicit save, and on close. This avoids hundreds of uploads per session and keeps the conflict window small.
- **Revision check instead of trusting the lock.** `project.json` carries a `revision` counter plus `savedBy` (machine name). Before every save, the app re-reads the file on disk. If someone else saved a newer revision, it stops and asks: "Load their version", "Keep mine as a copy", or "Overwrite".
- **Watch for remote changes.** A file watcher on `project.json` notices when the sync client drops in a newer version while the project is open, and offers to reload.
- **Lock file is advisory.** It warns "Open on MacBook (last active 2 min ago)" and offers read-only or take over. Sync delay means two machines can briefly both think they own it, which is why the revision check is the real guard.
- **Conflict copies.** OneDrive's `project-<PCNAME>.json`, Dropbox's `(conflicted copy)` and iCloud's `project 2.json` patterns are detected on open and offered as "Open the other version".
- **If you do keep recordings in a synced folder,** files may be cloud-only placeholders (OneDrive Files On-Demand, iCloud "optimise storage") or still uploading. A size or fingerprint mismatch then shows "Waiting for OneDrive to finish syncing <file>" rather than "wrong file", and placeholders are read through once in the background so playback doesn't stall.
- **Exports go outside the project folder by default** (for example `Documents/Podcast Exports/`), so finished MP3s/WAVs don't upload unless you choose that.

## Phases

### Phase 0: groundwork in the web app (useful immediately)
1. `MediaReader` abstraction under `WavSource`, so the current behaviour stays Blob-based.
2. Project-folder format plus a `FolderBackend` using the **File System Access API** (Chrome/Edge): Open/Save project folder and a recent-projects list (handles persisted in IndexedDB). Local-only data (peaks, autosave journal, and the media map as `FileSystemFileHandle`s) stays in IndexedDB. The revision check and conflict-copy detection from "Cloud-sync safety" are built here, so they're shared with desktop.
3. Media identities (fingerprints) on import, plus the **"Locate audio files"** dialog and auto-resolve from search folders (see "Locating audio on each machine"). This also protects existing browser-storage projects whose audio was cleared.
4. Migration: "Save to folder…" for projects currently in browser storage (writes project.json and transcripts; audio stays where it is and is re-located once).

### Phase 1: Electron shell MVP (unsigned builds for both machines)
1. `electron/` (main, preload) built with esbuild; `npm run dev:desktop` runs Next dev plus Electron.
2. `app://` and `media://` protocols, COOP/COEP headers, `DesktopBackend` (the same folder format as Phase 0, written with Node `fs`), a file watcher for remote changes, lock heartbeat, and the media map in local app data (absolute paths, so no repeated permission prompts as in the browser).
3. Native menu (File / Edit / View / Transport / Tools) wired to the existing actions. Every Audacity shortcut is available, including the combos browsers reserve (`Ctrl/Cmd+T`, `W`, `N`). On macOS, `Cmd` maps to `Ctrl`.
4. Open/save dialogs, recent projects, double-clicking `.podproj` to open, and a crash-safe autosave.

### Phase 2: native audio I/O
1. Bundle **ffmpeg** per platform (`ffmpeg-static`). Non-WAV imports (MP3, M4A…) are decoded once to a WAV in the local app-data cache rather than the project, keyed by fingerprint, so the project stays light and any machine can rebuild the cache from the original file. Export MP3/AAC with ffmpeg, which is several times faster than lamejs in JS.
2. Export streams to disk through a `MessagePort`.

### Phase 3: native transcription
1. A **whisper.cpp** sidecar as a new `TranscriptionProvider`: Metal on Apple Silicon, Vulkan/CUDA on Windows, falling back to the in-app WebGPU Whisper.
2. Model manager (download, cache in the app data folder, pick size), and prompting that keeps filler words.

### Phase 4: packaging and updates
1. **electron-builder**: Windows NSIS installer (x64); macOS DMG, universal (Apple Silicon and Intel).
2. GitHub Actions matrix build on each tag; **auto-update** via `electron-updater` with GitHub Releases.
3. Signing (optional, see open questions):
   - macOS: Developer ID plus notarization (Apple Developer Program, $99/yr). Without it, the first launch needs right-click → Open.
   - Windows: Azure Trusted Signing or a certificate. Without it, SmartScreen shows "More info → Run anyway" until the app builds reputation.

## What stays the same

All audio, editing, analysis, DSP and UI code, the keymap and the tests. The renderer only learns about two new seams: `StorageBackend` and `MediaReader`. The Vercel build keeps working: browser storage, or real folders in Chrome/Edge after Phase 0.

## Decisions

- **Platforms:** Windows and macOS (Apple Silicon laptop).
- **Moving projects:** cloud-sync folder (see "Cloud-sync safety").
- **Audio:** referenced, never copied in. Each machine locates its own copy, prompted once per file and then remembered (see "Locating audio on each machine").

## Open questions

1. **Code signing:** pay for Apple and Windows signing for clean installs and silent auto-update, or accept first-launch warnings for a personal tool?
2. **Where does the repo live** (GitHub?), and should it be public or private? This affects auto-update hosting.
3. **Keep the web version** deployed alongside the desktop app? It costs almost nothing to keep.
