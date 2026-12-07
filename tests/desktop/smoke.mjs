// End-to-end smoke tests for the desktop app, driven by Playwright's Electron support.
//
//   node tests/desktop/smoke.mjs          production build (app://), needs `npm run desktop:build` first
//   node tests/desktop/smoke.mjs --dev    against `next dev` on :3000 with dev hooks: full project flow
//   add --in-app                          also transcribe with in-app (browser) Whisper (downloads ~120 MB each run)
import { _electron as electron } from "playwright-core";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// No trailing separator: on Windows a trailing backslash escapes the closing quote of the argument.
const root = fileURLToPath(new URL("../..", import.meta.url)).replace(/[\\/]+$/, "");
const dev = process.argv.includes("--dev");
const inApp = process.argv.includes("--in-app");
const sample = (n) => join(root, "public", "dev-samples", n);

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
};

const tmp = await mkdtemp(join(tmpdir(), "podcast-editor-test-"));
const app = await electron.launch({
  executablePath: require("electron"),
  args: [root],
  timeout: 60000,
  env: { ...process.env, PODCAST_EDITOR_USER_DATA: join(tmp, "profile"), PODCAST_EDITOR_MODELS_DIR: join(tmpdir(), "podcast-editor-test-models"), ...(dev ? { ELECTRON_START_URL: "http://localhost:3000" } : {}) },
});
const page = await app.firstWindow();
page.on("pageerror", (e) => console.log("  [pageerror]", e.message));

try {
  await page.waitForSelector("text=Recent projects", { timeout: 30000 });
  check("window loads the app", true, page.url());

  const info = await page.evaluate(() => ({ has: !!window.desktop, platform: window.desktop?.platform, isolated: crossOriginIsolated }));
  check("desktop bridge is exposed", info.has, info.platform);
  check("page is cross-origin isolated", info.isolated);

  // media:// with Range, from the page and from a worker
  const media = await page.evaluate(async (p) => {
    const reg = await window.desktop.media.register(p);
    const head = await (await fetch(reg.url, { headers: { Range: "bytes=0-11" } })).arrayBuffer();
    const tag = String.fromCharCode(...new Uint8Array(head, 0, 4)) + String.fromCharCode(...new Uint8Array(head, 8, 4));
    const tail = await fetch(reg.url, { headers: { Range: `bytes=${reg.size - 4}-${reg.size - 1}` } });
    const src = `fetch(${JSON.stringify(reg.url)}, { headers: { Range: "bytes=8-11" } }).then(r => r.arrayBuffer()).then(b => postMessage(String.fromCharCode(...new Uint8Array(b))), e => postMessage("ERR " + e))`;
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    const fromWorker = await new Promise((r) => (w.onmessage = (e) => r(e.data)));
    return { size: reg.size, tag, tailStatus: tail.status, tailLen: (await tail.arrayBuffer()).byteLength, fromWorker };
  }, sample("demo-speech.wav"));
  check("media:// serves byte ranges", media.tag === "RIFFWAVE" && media.tailStatus === 206 && media.tailLen === 4, JSON.stringify(media));
  check("media:// is readable from workers", media.fromWorker === "WAVE", media.fromWorker);

  // Atomic file I/O
  const fsres = await page.evaluate(async (dir) => {
    const d = window.desktop;
    const f = d.fs.join(dir, "a.json");
    await d.fs.writeText(f, '{"v":1}');
    await d.fs.writeText(f, '{"v":2}');
    const read = await d.fs.readText(f);
    const list = await d.fs.list(dir);
    await d.fs.remove(f);
    return { text: read?.text, list, after: await d.fs.stat(f) };
  }, tmp);
  check("atomic writes replace files and leave no temp files", fsres.text === '{"v":2}' && fsres.list.length === 1 && !fsres.after, JSON.stringify(fsres.list));

  const scan = await page.evaluate((dir) => window.desktop.media.scan(dir), join(root, "public", "dev-samples"));
  check("folder scan finds audio", scan.length >= 4, `${scan.length} files`);

  if (dev) {
    const hasHooks = await page.evaluate(() => !!window.__dev);
    check("dev hooks available", hasHooks);

    // Import by path: no copy, waveform built from the media protocol.
    await page.evaluate((paths) => window.__dev.importPaths(paths), [sample("demo-host.wav"), sample("demo-guest.wav")]);
    await page.waitForFunction(() => document.querySelectorAll("canvas").length >= 4, null, { timeout: 30000 });
    const st1 = await page.evaluate(() => window.__dev.state());
    check("imported two tracks by path", st1.missing === 0 && st1.doc?.kind === "browser", JSON.stringify(st1.doc?.kind));

    // Save as a project folder in a "synced" directory.
    const synced = join(tmp, "OneDrive");
    await (await import("node:fs/promises")).mkdir(synced, { recursive: true });
    await page.evaluate((p) => window.__dev.saveDesktop(p), synced);
    const folders = await readdir(synced);
    const folder = join(synced, folders[0]);
    const files = await readdir(folder);
    const total = (await Promise.all(files.map(async (f) => (await stat(join(folder, f))).size))).reduce((a, b) => a + b, 0);
    check("project folder holds no audio", folders[0].endsWith(".podproj") && files.every((f) => !/\.wav$/i.test(f)) && total < 200_000, `${files.join(", ")} · ${total} bytes`);
    check("lock file written while open", files.includes(".lock"));

    // Remote change arriving through sync is picked up.
    const pj = join(folder, "project.json");
    const data = JSON.parse(await readFile(pj, "utf8"));
    data.project.revision += 1;
    data.project.name = "Renamed on MacBook";
    data.project.savedBy = { id: "mac", name: "MacBook" };
    data.project.updatedAt = Date.now();
    await writeFile(pj, JSON.stringify(data));
    await page.waitForFunction(() => document.body.innerText.includes("Renamed on MacBook"), null, { timeout: 15000 }).then(
      () => check("remote save detected by the file watcher", true),
      () => check("remote save detected by the file watcher", false),
    );

    // Export straight to disk through the MessagePort sink.
    const out = join(tmp, "episode.wav");
    await page.evaluate((p) => window.__dev.exportTo(p, "wav"), out);
    const head = (await readFile(out)).subarray(0, 12).toString("latin1");
    const outSize = (await stat(out)).size;
    check("export streams to the chosen file", head.startsWith("RIFF") && head.endsWith("WAVE") && outSize > 1_000_000, `${(outSize / 1e6).toFixed(1)} MB`);

    // MP3 through native ffmpeg: markers become ID3 chapters.
    const mp3 = join(tmp, "episode.mp3");
    const t0 = Date.now();
    await page.evaluate((p) => window.__dev.exportTo(p, "mp3"), mp3);
    const mp3Bytes = await readFile(mp3);
    const chapters = (mp3Bytes.subarray(0, 20000).toString("latin1").match(/CHAP/g) ?? []).length;
    const markerCount = await page.evaluate(() => document.querySelectorAll('[title*="drag to move"]').length);
    check("MP3 export via ffmpeg has ID3 chapters for every marker", mp3Bytes.subarray(0, 3).toString() === "ID3" && chapters === markerCount && markerCount > 0, `${chapters} chapters, ${markerCount} markers, ${(mp3Bytes.length / 1e6).toFixed(1)} MB in ${Date.now() - t0} ms`);
    check("no temporary render file left behind", !(await readdir(tmp)).some((n) => n.includes(".render.wav")));

    // Close (releases the lock) and reopen: audio is found again via this machine's media map.
    await page.evaluate(() => window.__dev.close());
    check("lock released on close", !(await readdir(folder)).includes(".lock"));
    await page.evaluate((p) => window.__dev.openDesktop(p), folder);
    await page.waitForFunction(() => window.__dev.state().doc?.kind === "desktop", null, { timeout: 15000 });
    const st2 = await page.evaluate(() => window.__dev.state());
    check("reopened project finds its audio", st2.missing === 0, JSON.stringify(st2));

    // Import an MP3: decoded once by ffmpeg into this computer's cache (not into the project or browser storage).
    const ffmpeg = require("ffmpeg-static");
    const srcMp3 = join(tmp, "interview.mp3");
    await new Promise((res, rej) => require("node:child_process").execFile(ffmpeg, ["-y", "-i", sample("demo-speech.wav"), "-c:a", "libmp3lame", "-b:a", "96k", srcMp3], (e) => (e ? rej(e) : res())));
    await page.evaluate(() => window.__dev.close());
    await page.evaluate((p) => window.__dev.importPaths([p]), srcMp3);
    await page.waitForFunction(() => window.__dev.state().doc && document.querySelectorAll("canvas").length >= 3, null, { timeout: 30000 });
    const conv = await readdir(join(tmp, "profile", "converted")).catch(() => []);
    const st3 = await page.evaluate(() => window.__dev.state());
    check("MP3 import decoded by ffmpeg into the local cache", conv.some((n) => n.endsWith(".wav")) && st3.missing === 0, conv.join(", "));

    // Native transcription with whisper.cpp (tiny model: downloads ~75 MB once into a shared test folder).
    const t1 = Date.now();
    const texts = await page.evaluate(() => window.__dev.transcribe("native-whisper", "tiny.en"));
    const text = (texts[0] ?? "").toLowerCase();
    check("native whisper.cpp transcribes speech", text.includes("welcome back") && text.includes("ripple"), `${Date.now() - t1} ms: "${text.slice(0, 90)}…"`);

    // Drag-and-drop / file-input imports arrive as a File that also has a path: they must still be read
    // from disk, or native tools (whisper.cpp) can't see them.
    await page.evaluate(() => window.__dev.close());
    await page.waitForFunction(() => !window.__dev.state().doc);
    await page.setInputFiles('input[type="file"][multiple]', sample("demo-speech.wav"));
    await page.waitForFunction(() => window.__dev.state().doc && document.body.innerText.includes("demo-speech") && document.body.innerText.includes("1 track") && document.querySelectorAll("canvas").length >= 3, null, { timeout: 30000 });
    const dropMedia = (await page.evaluate(() => window.__dev.state())).media;
    check("dropped file is read from disk, not memory", dropMedia.length === 1 && dropMedia[0] === "url", JSON.stringify(dropMedia));
    const dropTexts = await page.evaluate(() => window.__dev.transcribe("native-whisper", "tiny.en"));
    const dropText = (dropTexts[0] ?? "").toLowerCase();
    const usedFallback = await page.evaluate(() => document.body.innerText.includes("isn't a file on disk"));
    check("dropped file transcribes with native whisper (read from disk)", dropText.includes("welcome back") && !usedFallback, dropText ? `"${dropText.slice(0, 60)}…"` : (await page.evaluate(() => document.body.innerText.split(/\n/).filter((l) => /fail|error|whisper|transcri|skipped/i.test(l)).join(" | ")) + ` · ${JSON.stringify(dropTexts)}`));

    // In-app Whisper on a file whose length isn't a multiple of 3 samples (48 → 16 kHz drops the
    // remainder): this used to loop forever after the last window and crash the app.
    if (inApp) {
      const odd = join(tmp, "odd-length.wav");
      await new Promise((res, rej) => require("node:child_process").execFile(ffmpeg, ["-y", "-i", sample("demo-speech.wav"), "-af", "apad=pad_len=1", "-c:a", "pcm_s16le", odd], (e) => (e ? rej(e) : res())));
      await page.evaluate(() => window.__dev.close());
      await page.waitForFunction(() => !window.__dev.state().doc);
      await page.evaluate((p) => window.__dev.importPaths([p]), odd);
      await page.waitForFunction(() => document.body.innerText.includes("odd-length") && document.body.innerText.includes("1 track"), null, { timeout: 30000 });
      const t2 = Date.now();
      const inAppTexts = await page.evaluate(() => window.__dev.transcribe("local-whisper", "onnx-community/whisper-tiny_timestamped"));
      const inAppText = (inAppTexts[0] ?? "").toLowerCase();
      check("in-app whisper finishes an odd-length file", inAppText.includes("welcome back") && inAppText.includes("next time"), `${Date.now() - t2} ms: "…${inAppText.slice(-40)}"`);
    }
  }
} catch (e) {
  console.error(e);
  failures++;
} finally {
  await app.close().catch(() => {});
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}
console.log(failures ? `\n${failures} check(s) failed` : "\nAll desktop checks passed");
process.exit(failures ? 1 : 0);
