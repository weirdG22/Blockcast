# Podcast Editor

A browser-based podcast editor built with Next.js. All audio processing runs locally in the browser, so it deploys to Vercel as a static site with no server costs, and your recordings never leave your machine.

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
- **Transcription in the browser** with Whisper (WebGPU when available). Gives word timings, speaker labels per track, search, click-to-seek, deleting words to cut the audio, and `.txt` / `.srt` / `.vtt` export. Transcripts are anchored to the source audio, so they stay correct after edits.
- **Live effects per track** (input gain, high-pass, gate/expander, 3-band EQ, compressor) and on the master. Playback and export use the same renderer, so what you hear is what you export.
- **Export** to MP3 (with **ID3 chapters from your markers**, plus title/artist/album) or WAV 16/24/32-float (markers kept as cue points). Exports stream to disk, so episode length isn't limited by memory. Markers can also be exported as YouTube/Spotify chapter text, Audacity labels or CSV, and Audacity label files can be imported.
- **Audacity-style keyboard shortcuts**, all rebindable (press `?`).
- Waveform overview/minimap, Ctrl+wheel zoom at the mouse, snapping to markers and clip edges (hold `Alt` to disable), peak meters, edit history panel, and autosave to browser storage.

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
| Clean up · Podcast Master · Export | `Ctrl+Shift+C` · `Ctrl+Shift+M` · `Ctrl+Shift+E` |

Browsers reserve a few combos (for example `Ctrl+T`, `Ctrl+W`, `Ctrl+N`), so those have alternatives. Installing the site as an app (browser menu → Install) frees up more of them.

## Development

```bash
npm install
npm run gen:samples   # writes synthetic test WAVs (with cue markers) to public/dev-samples/
npm run dev           # http://localhost:3000; dev builds show "Dev: … demo" buttons
npm test              # unit tests: WAV parsing/markers, ripple edits, LUFS meter, limiter
npm run typecheck
```

Use Chrome or Edge for the best experience (WebGPU for transcription, and full OPFS support).

## Deploying to Vercel

Import the repo in Vercel; no settings or environment variables are needed. `next.config.ts` sends `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy: credentialless` headers so the Whisper model can use multi-threaded WASM.

## Architecture

```
src/lib/audio/      wav.ts (RIFF/RF64/BWF parse + write, markers), source.ts (lazy random-access reader),
                    dsp.ts (biquad, gate, compressor, lookahead limiter, BS.1770 meter), render.ts (timeline → audio),
                    player.ts + public/worklets/stream-player.js (streaming playback), export.ts, id3.ts, peaks.ts
src/lib/project/    types.ts (data model), ops.ts (pure edit operations: ripple delete, paste, gain regions…)
src/lib/analysis/   features.ts (one pass → 10 ms features), detect.ts (dead air/breath/bump detectors), loudness.ts
src/lib/storage/    StorageBackend interface + LocalStorageBackend (OPFS for audio, IndexedDB for projects)
src/lib/transcription/  provider interface, in-browser Whisper provider, timeline word mapping
src/workers/        jobs.worker.ts (peaks, analysis, mastering, export), transcribe.worker.ts (Whisper)
src/state/          zustand store (project, undo history, view) + actions (everything the UI/keyboard can do)
src/components/     UI: timeline (canvas waveforms), panels, dialogs
```

**Non-destructive model.** Sources are never modified. A track is a list of clips (`sourceId`, `srcStart`, `length`, `start`). Gain changes (ducks, mutes, fades) are anchored to *source* positions, so they survive any later cut. Undo is a snapshot stack of the small project JSON.

**Long files.** Source audio is never fully decoded. WAV data is read on demand with `Blob.slice()` from the Origin Private File System. Waveforms use precomputed multi-resolution peaks, and playback and export render the timeline in chunks. Multi-hour multitrack sessions therefore work within normal browser memory.

## Roadmap / extension points

- **Cloud storage.** Implement `StorageBackend` (`src/lib/storage/types.ts`), for example with Vercel Blob plus a database, and swap it in at `getStorage()`.
- **Paid transcription** (Deepgram, AssemblyAI, OpenAI). Add a provider in `src/lib/transcription/providers.ts`, typically POSTing audio to a Next.js API route that holds the key. Cloud models are also better at keeping filler words, which Whisper tends to drop.
- Ideas: noise reduction, room-tone fill for cuts, playback speed, intro/outro music beds with auto-ducking, spectrogram view.
