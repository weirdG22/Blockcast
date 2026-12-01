# Podcast Editor

A podcast editor for Windows, macOS and the web. One codebase runs as:

- **Desktop app** (Electron): native file access, ffmpeg and whisper.cpp built in. This is the main way to use it.
- **Web app** on Vercel: the same editor in Chrome or Edge, with no install.

All audio processing happens on your computer. Your recordings are never uploaded or copied: projects are small folders that **reference** your audio, so you can keep them in OneDrive or iCloud and pick up on another machine.

## Features

- **Drag-and-drop import** of WAV / BWF / RF64 (any bit depth, multi-GB files) plus MP3, M4A, FLAC, OGG.
- **Markers from WAV files.** The parser reads `cue ` + `LIST/adtl` labels and iXML. Markers show on a marker lane, move with ripple edits, and can be jumped to with `Tab` / `Shift+Tab`. If a file has no markers, the import message lists the RIFF chunks it found (also shown in the **Info** tab) to help diagnose where a recorder stores them.
- **Multitrack.** Drop several WAVs at once, or a single poly-WAV, and choose which channels become tracks, pairing channels into stereo where needed. **Sync-lock** (on by default) makes every cut and ripple delete apply to all tracks so they stay aligned.
- **Non-destructive editing.** Ripple delete, cut, copy, paste (ripple insert), split, split-delete (leave gap), trim, silence, duck and fades. Each edit is one undo step. Splices get automatic 3 ms fades so they don't click.
- **One-click cleanup** (review before applying):
  - Dead air: long pauses shortened to a length you choose (automatic threshold from the noise floor)
  - Breaths: turned down, silenced or cut
  - Mic and desk bumps, pops and clicks: turned down
  - Filler words ("um", "uh"…) from the transcript: cut
- **Podcast Master** (one click): per-voice input leveling, a voice chain (rumble filter, EQ, compressor), speaker balancing, and master gain plus a brick-wall limiter to hit **−16 LUFS** (or −19 mono, −14, −23…). Measured with an ITU-R BS.1770-4 loudness meter.
- **Transcription**: whisper.cpp in the desktop app (GPU on Apple Silicon), or Whisper in the browser (WebGPU). Gives word timings, speaker labels per track, search, click-to-seek, deleting words to cut the audio, and `.txt` / `.srt` / `.vtt` export. Transcripts are anchored to the source audio, so they stay correct after edits.
- **Live effects per track** (input gain, high-pass, gate/expander, 3-band EQ, compressor) and on the master. Playback and export use the same renderer, so what you hear is what you export.
- **Export** to MP3 (with **ID3 chapters from your markers**, plus title/artist/album) or WAV 16/24/32-float (markers kept as cue points). Exports stream to disk, so episode length isn't limited by memory. The desktop app encodes MP3 with native ffmpeg/LAME. Markers can also be exported as YouTube/Spotify chapter text, Audacity labels or CSV, and Audacity label files can be imported.
- **Audacity-style keyboard shortcuts**, all rebindable (press `?`). The desktop app can use every combo, including the ones browsers reserve.
- Waveform overview/minimap, Ctrl+wheel zoom at the mouse, snapping to markers and clip edges (hold `Alt` to disable), peak meters, an edit history panel, a View menu with a legend, and hover tooltips on edits.

## Projects, audio and syncing between computers

A project is a `.podproj` folder of a few hundred KB:

```
Episode 12.podproj/
  project.json        edits, tracks, markers, effects; identities of the recordings it uses
  transcripts.json
  .lock               "open on <computer>" while you're editing
```

**Audio is never copied into a project.** Each source records the original file's name, size, length and a content fingerprint. Each computer remembers where *it* found each recording (stored locally, never synced).

- **Opening a project on another computer.** The app looks for each recording in the place this computer last found it, then in folders you've searched before. Anything still missing opens **Locate audio files**: point to each file, or search a whole folder at once (for example your RØDECaster export folder). After the first time, new projects from the same folders open without asking.
- **Matching files.** A file is accepted if it has the same length and sample rate. If the content differs (for example a re-export), you're warned first. Renamed files are matched by fingerprint.
- **Safe in OneDrive / iCloud / Dropbox:**
  - **Saving.** Every edit is saved locally right away. `project.json` itself is written about 10 s after you stop editing, on `Ctrl+S`, and on close, so the sync service isn't flooded with uploads. Saves are atomic (temp file + rename).
  - **Conflicts.** Each save records a revision number and the computer that saved it. If the other computer saved in the meantime, you choose: load theirs, keep yours as a copy, or overwrite. Changes that arrive while the project is open are picked up automatically when you have no unsaved edits.
  - **Conflict copies and locks.** Sync conflict copies (`project-PCNAME.json`, `(conflicted copy)`, `project 2.json`) are detected on open. Opening a project that's active on the other computer offers read-only or "edit here anyway".
  - **Crash recovery.** Unsaved edits are recovered after a crash or force-quit.

In the web app, project folders work in Chrome and Edge (File System Access API). Other browsers keep projects inside the browser.

## Key shortcuts (defaults)

| Action | Keys |
|---|---|
| Play / stop | `Space` (`X` = stop and set cursor, `Shift+Space` = loop) |
| Ripple delete | `Delete`, `Backspace`, `Ctrl+K` |
| Cut / copy / paste | `Ctrl+X` / `Ctrl+C` / `Ctrl+V` |
| Split · trim · silence | `Ctrl+I` · `Ctrl+T` / `Ctrl+Alt+T` · `Ctrl+L` |
| Undo / redo | `Ctrl+Z` / `Ctrl+Y` |
| Add marker | `M` or `Ctrl+B` (`Ctrl+M` at the playback position) |
| Next / previous marker | `Tab` / `Shift+Tab` (or `Alt+→` / `Alt+←`) |
| Seek ±1 s / ±15 s | `,` `.` / `Shift+,` `Shift+.` |
| Zoom in / out / fit / selection | `Ctrl+1` / `Ctrl+3` / `Ctrl+F` / `Ctrl+E` |
| Save · Open project · Import | `Ctrl+S` · `Ctrl+Shift+O` (desktop) · `Ctrl+O` |
| Clean up · Podcast Master · Export | `Ctrl+Alt+C` · `Ctrl+Shift+M` · `Ctrl+Shift+E` |

On macOS, `Cmd` works wherever `Ctrl` is listed.

## Installing the desktop app

Download the installer for your system from the repository's **Releases** page.

The builds use no paid certificates, so the first launch needs one extra step:
- **Windows:** SmartScreen says "Windows protected your PC". Click **More info → Run anyway**.
- **macOS:** open the app once (it will be blocked), then go to **System Settings → Privacy & Security** and click **Open Anyway** next to "Podcast Editor". On older macOS versions, right-click the app → **Open** works too.

**Updates:** Windows downloads new versions in the background and offers **Restart to update**. On macOS (unsigned apps can't self-update), the app tells you when a new version is out and opens the download page.

## Development

```bash
npm install
npm run gen:samples     # synthetic test WAVs with cue markers → public/dev-samples/
npm run dev             # web app at http://localhost:3000 (dev builds show "Dev: … demo" buttons)
npm run desktop:dev     # the desktop app against the dev server (hot reload)
npm test                # unit tests: WAV/markers, ripple edits, LUFS, limiter, project folders, fingerprints
npm run typecheck
node tests/desktop/smoke.mjs --dev   # end-to-end desktop checks (needs the dev server running)
```

Native tools for the desktop app: `node scripts/fetch-tools.mjs` fetches whisper.cpp for Windows, or builds it with Metal on macOS (needs Xcode command line tools and CMake), into `vendor/bin/`. ffmpeg comes from the `ffmpeg-static` package.

## Releasing

1. Create a GitHub repository and push this one to it. CI runs typecheck, tests and both builds on every push.
2. Run `npm version patch` (or `minor`), then `git push --follow-tags`. The **Desktop release** workflow builds the Windows installer and the Apple Silicon DMG/ZIP and publishes them as a GitHub Release. Installed apps check that repository for updates.
3. To build installers locally instead, run `npm run desktop:dist` (output in `release/`).

Auto-update reads releases anonymously, so the repository must be **public**. For a private repository, updates need a token; keep it private and download new versions manually from Releases, or publish releases to a separate public repository.

## Deploying the web app to Vercel

Import the repository in Vercel; no settings or environment variables are needed. `next.config.ts` sends `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy: credentialless` headers so Whisper can use multi-threaded WASM.

## Architecture

```
electron/           main.ts (app:// static files, media:// byte-range audio, atomic fs, dialogs, menu, export sink),
                    preload.ts (window.desktop bridge), tools.ts (ffmpeg), whisper.ts (whisper.cpp), updater.ts
src/lib/audio/      wav.ts (RIFF/RF64/BWF parse + write, markers), source.ts (random-access reader), dsp.ts,
                    render.ts (timeline → audio), player.ts + public/worklets (streaming playback), export.ts, id3.ts, peaks.ts
src/lib/media/      reader.ts (MediaHandle: Blob or media:// URL), fingerprint.ts, resolve.ts (find/verify audio), convert.ts
src/lib/project/    types.ts, ops.ts (pure edit operations), folder.ts (.podproj format: revisions, conflicts, locks)
src/lib/storage/    local.ts: per-machine cache (media map, search folders, recents, journal, peaks, decoded audio)
src/lib/analysis/   features.ts, detect.ts (dead air / breath / bump detectors), loudness.ts (Podcast Master)
src/lib/transcription/  providers (native whisper.cpp, in-browser Whisper, cloud placeholder), timeline mapping
src/workers/        jobs.worker.ts (peaks, analysis, mastering, export), transcribe.worker.ts
src/state/          store.ts (project, undo, view), document.ts (open/save/sync safety), media.ts (locate audio), actions.ts
src/components/     UI: timeline (canvas waveforms), panels, dialogs
```

**Non-destructive model.** Sources are never modified. A track is a list of clips (`sourceId`, `srcStart`, `length`, `start`). Gain changes (ducks, mutes, fades) are anchored to *source* positions, so they survive any later cut. Undo is a snapshot stack of the small project JSON.

**Long files.** Audio is never fully decoded. WAV data is read on demand: in the browser with `Blob.slice()`, in the desktop app with HTTP range requests to `media://`, including from background workers. Waveforms use precomputed peaks keyed by content fingerprint. Playback and export render the timeline in chunks, so multi-hour multitrack sessions fit in normal memory.

## Licences of bundled tools

The desktop app bundles **ffmpeg** (via `ffmpeg-static`, GPL build including LAME) and **whisper.cpp** (MIT) as separate executables. Whisper models are downloaded from Hugging Face on first use.

## Roadmap / extension points

- **Paid transcription** (Deepgram, AssemblyAI, OpenAI): add a provider in `src/lib/transcription/providers.ts`.
- **Cloud storage**: the folder format already syncs through any file-sync service; a hosted backend could implement the same `FolderFs` interface.
- Ideas: noise reduction, room-tone fill for cuts, playback speed, intro/outro music beds with auto-ducking, a spectrogram view, a Windows GPU (Vulkan/CUDA) whisper.cpp build.
