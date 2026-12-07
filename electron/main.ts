/**
 * Electron main process for Blockcast.
 *
 *  - Serves the statically exported Next.js app from `app://local/` (a privileged, secure scheme, so workers,
 *    fetch, AudioWorklet and cross-origin isolation behave exactly like in Chrome).
 *  - Serves audio files from `media://file/<token>` with HTTP Range support, so the renderer *and its workers*
 *    can stream multi-GB recordings without loading them. Only paths the renderer explicitly registered
 *    (picked, dropped, or found by a folder scan) are readable.
 *  - Exposes atomic file I/O, folder watching, dialogs and export-to-disk to the preload bridge.
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, shell, type MenuItemConstructorOptions, type MessagePortMain } from "electron";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, watch, type FSWatcher, type WriteStream } from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { registerTools } from "./tools";
import { checkForUpdates, setupUpdater } from "./updater";

const DEV_URL = process.env.ELECTRON_START_URL;
const APP_ORIGIN = "app://local";
const OUT_DIR = path.join(__dirname, "..", "out");
const AUDIO_EXT = /\.(wav|wave|bwf|rf64|mp3|m4a|aac|flac|ogg|opus|webm|aif|aiff)$/i;

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } },
  { scheme: "media", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

// Isolation headers for the app (multi-threaded WASM for the in-app Whisper model).
const ISOLATION = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "credentialless" };

// The profile folder keeps its original name ("podcast-audio-editor") across the rename to Blockcast, so recent
// projects, settings and downloaded Whisper models carry over. A separate profile is used for automated tests.
// (Both must be set before the app is ready.)
app.setPath("userData", process.env.PODCAST_EDITOR_USER_DATA ?? path.join(app.getPath("appData"), "podcast-audio-editor"));
// Display name for menus ("About/Hide/Quit Blockcast") and the About box; set after pinning userData, which it would
// otherwise rename.
app.setName("Blockcast");

let win: BrowserWindow | null = null;
let allowClose = false;
const pendingOpenPaths: string[] = [];

/* ------------------------------------------------------------------------------------------------ */
/* app:// — static files                                                                              */
/* ------------------------------------------------------------------------------------------------ */

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".wasm": "application/wasm", ".svg": "image/svg+xml",
  ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".woff2": "font/woff2", ".wav": "audio/wav",
};

async function serveApp(req: Request): Promise<Response> {
  const url = new URL(req.url);
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith("/")) rel += "index.html";
  let file = path.normalize(path.join(OUT_DIR, rel));
  if (!file.startsWith(OUT_DIR)) return new Response("Forbidden", { status: 403 });
  try {
    const st = await fsp.stat(file);
    if (st.isDirectory()) file = path.join(file, "index.html");
  } catch {
    // Next export writes /foo as foo.html
    if (!path.extname(file)) file += ".html";
  }
  try {
    const body = await fsp.readFile(file);
    return new Response(body, { headers: { "Content-Type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream", ...ISOLATION } });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}

/* ------------------------------------------------------------------------------------------------ */
/* media:// — registered audio files with Range support                                              */
/* ------------------------------------------------------------------------------------------------ */

const mediaTokens = new Map<string, string>(); // token → absolute path

function tokenFor(p: string) {
  const token = createHash("sha256").update(path.resolve(p)).digest("hex").slice(0, 32);
  mediaTokens.set(token, path.resolve(p));
  return token;
}

async function serveMedia(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const token = url.pathname.replace(/^\/+/, "");
  const file = mediaTokens.get(token);
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Range", "Access-Control-Expose-Headers": "Content-Range, Content-Length", "Cross-Origin-Resource-Policy": "cross-origin" };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (!file) return new Response("Unknown media", { status: 404, headers: cors });
  let size: number;
  try {
    size = (await fsp.stat(file)).size;
  } catch {
    return new Response("File not found", { status: 404, headers: cors });
  }
  const range = req.headers.get("range");
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      if (m[1]) start = Number(m[1]);
      if (m[2]) end = Math.min(size - 1, Number(m[2]));
      if (!m[1] && m[2]) {
        start = Math.max(0, size - Number(m[2]));
        end = size - 1;
      }
      status = 206;
    }
  }
  if (start > end || start >= size) {
    return new Response(null, { status: 416, headers: { ...cors, "Content-Range": `bytes */${size}` } });
  }
  const stream = Readable.toWeb(createReadStream(file, { start, end })) as unknown as ReadableStream;
  return new Response(stream, {
    status,
    headers: {
      ...cors,
      "Content-Type": "application/octet-stream",
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
      ...(status === 206 ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    },
  });
}

/* ------------------------------------------------------------------------------------------------ */
/* IPC                                                                                                */
/* ------------------------------------------------------------------------------------------------ */

async function atomicWrite(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, text, "utf8");
  try {
    await fsp.rename(tmp, file);
  } catch (e) {
    // Windows can refuse to replace a file another process (e.g. a sync client) holds open: retry briefly.
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 150 * (i + 1)));
      try {
        await fsp.rename(tmp, file);
        return;
      } catch {
        /* retry */
      }
    }
    await fsp.rm(tmp, { force: true });
    throw e;
  }
}

async function scanAudio(dir: string, maxDepth: number) {
  const out: { path: string; name: string; size: number; lastModified: number }[] = [];
  const walk = async (d: string, depth: number) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fsp.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length > 20000) return;
      if (e.name.startsWith(".")) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth && !e.name.endsWith(".podproj")) await walk(full, depth + 1);
      } else if (AUDIO_EXT.test(e.name)) {
        try {
          const st = await fsp.stat(full);
          out.push({ path: full, name: e.name, size: st.size, lastModified: st.mtimeMs });
        } catch {
          /* vanished */
        }
      }
    }
  };
  await walk(dir, 0);
  return out;
}

const watchers = new Map<number, FSWatcher>();
let watchSeq = 0;

function registerIpc() {
  // Edit-menu commands aimed at a focused text field (the menu owns ⌘Z/⌘X/⌘C/⌘V/⌘A on macOS).
  const TEXT_COMMANDS = new Set(["undo", "redo", "cut", "copy", "paste", "selectAll"]);
  ipcMain.on("menu:edit-text", (e, cmd: string) => {
    if (TEXT_COMMANDS.has(cmd)) (e.sender as unknown as Record<string, () => void>)[cmd]();
  });
  ipcMain.on("app:info", (e) => {
    e.returnValue = { platform: process.platform, hostname: os.hostname(), version: app.getVersion(), dev: !!DEV_URL };
  });

  // Dialogs
  ipcMain.handle("dialog:openProjectFolder", async () => {
    const r = await dialog.showOpenDialog(win!, { title: "Open project", properties: ["openDirectory"], buttonLabel: "Open project" });
    return r.canceled ? undefined : r.filePaths[0];
  });
  ipcMain.handle("dialog:chooseFolder", async (_e, title: string) => {
    const r = await dialog.showOpenDialog(win!, { title, properties: ["openDirectory", "createDirectory"] });
    return r.canceled ? undefined : r.filePaths[0];
  });
  ipcMain.handle("dialog:openAudioFiles", async (_e, opts: { title?: string; multi?: boolean }) => {
    const r = await dialog.showOpenDialog(win!, {
      title: opts?.title ?? "Import audio",
      properties: ["openFile", ...(opts?.multi === false ? [] : (["multiSelections"] as const))],
      filters: [{ name: "Audio", extensions: ["wav", "wave", "bwf", "rf64", "mp3", "m4a", "aac", "flac", "ogg", "opus", "aif", "aiff"] }],
    });
    for (const p of r.filePaths) tokenFor(p);
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle("dialog:saveFile", async (_e, opts: { title?: string; defaultName: string; filters?: Electron.FileFilter[] }) => {
    const r = await dialog.showSaveDialog(win!, {
      title: opts.title,
      defaultPath: path.join(app.getPath("documents"), opts.defaultName),
      filters: opts.filters,
    });
    return r.canceled ? undefined : r.filePath;
  });

  // Files
  ipcMain.handle("fs:readText", async (_e, p: string) => {
    try {
      const [text, st] = await Promise.all([fsp.readFile(p, "utf8"), fsp.stat(p)]);
      return { text, lastModified: st.mtimeMs };
    } catch {
      return undefined;
    }
  });
  ipcMain.handle("fs:writeText", (_e, p: string, text: string) => atomicWrite(p, text));
  ipcMain.handle("fs:list", async (_e, dir: string) => {
    try {
      return (await fsp.readdir(dir, { withFileTypes: true })).filter((d) => d.isFile()).map((d) => d.name);
    } catch {
      return [];
    }
  });
  ipcMain.handle("fs:stat", async (_e, p: string) => {
    try {
      const st = await fsp.stat(p);
      return { size: st.size, lastModified: st.mtimeMs, isDirectory: st.isDirectory() };
    } catch {
      return undefined;
    }
  });
  ipcMain.handle("fs:remove", (_e, p: string) => fsp.rm(p, { force: true }));
  ipcMain.handle("fs:mkdir", (_e, p: string) => fsp.mkdir(p, { recursive: true }));
  ipcMain.handle("fs:reveal", (_e, p: string) => shell.showItemInFolder(p));
  ipcMain.handle("fs:watch", (e, file: string) => {
    // Sync clients replace files rather than writing in place, so watch the directory.
    const id = ++watchSeq;
    const dir = path.dirname(file);
    const base = path.basename(file);
    let timer: NodeJS.Timeout | undefined;
    try {
      const w = watch(dir, (_evt, name) => {
        if (name && name.toString() !== base) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (!e.sender.isDestroyed()) e.sender.send("fs:changed", id);
        }, 300);
      });
      watchers.set(id, w);
    } catch {
      /* directory gone */
    }
    return id;
  });
  ipcMain.on("fs:unwatch", (_e, id: number) => {
    watchers.get(id)?.close();
    watchers.delete(id);
  });

  // Media
  ipcMain.handle("media:register", async (_e, p: string) => {
    try {
      const st = await fsp.stat(p);
      if (!st.isFile()) return undefined;
      return { url: `media://file/${tokenFor(p)}`, size: st.size };
    } catch {
      return undefined;
    }
  });
  ipcMain.handle("media:scan", (_e, dir: string, opts?: { maxDepth?: number }) => scanAudio(dir, opts?.maxDepth ?? 4));

  // Export: the renderer transfers a MessagePort; the jobs worker streams encoded bytes into it.
  ipcMain.on("export:open", (e, filePath: string) => {
    const port: MessagePortMain | undefined = e.ports[0];
    if (!port) return;
    let out: WriteStream | undefined;
    const tmp = `${filePath}.partial`;
    try {
      out = createWriteStream(tmp);
    } catch (err) {
      port.postMessage({ type: "error", message: String(err) });
      return;
    }
    out.on("error", (err) => port.postMessage({ type: "error", message: err.message }));
    port.on("message", (msg) => {
      const m = msg.data as { type: string; data?: Uint8Array };
      if (m.type === "data" && m.data) out!.write(Buffer.from(m.data.buffer, m.data.byteOffset, m.data.byteLength));
      else if (m.type === "end") {
        out!.end(async () => {
          try {
            await fsp.rm(filePath, { force: true });
            await fsp.rename(tmp, filePath);
            port.postMessage({ type: "done" });
          } catch (err) {
            port.postMessage({ type: "error", message: String(err) });
          }
          port.close();
        });
      } else if (m.type === "abort") {
        out!.destroy();
        void fsp.rm(tmp, { force: true });
        port.close();
      }
    });
    port.start();
  });

  // Window state
  ipcMain.on("app:dirty", (_e, dirty: boolean) => {
    if (win) win.setDocumentEdited(dirty);
  });
  ipcMain.on("app:close-ready", () => {
    allowClose = true;
    win?.close();
  });
}

/* ------------------------------------------------------------------------------------------------ */
/* Menu                                                                                               */
/* ------------------------------------------------------------------------------------------------ */

/**
 * Menu items show shortcuts but don't capture them (registerAccelerator: false): the renderer's keymap
 * handles keys, so text fields keep normal copy/paste and user rebinding keeps working.
 */
function buildMenu() {
  const isMac = process.platform === "darwin";
  // Tell the page whether a shortcut key (rather than a click) chose the item: on macOS the menu still fires after
  // the page has typed the key into a field, so the page ignores keyboard-triggered items while typing or in a dialog.
  const send = (action: string) => (_item: unknown, _win: unknown, ev: KeyboardEvent | { triggeredByAccelerator?: boolean }) =>
    win?.webContents.send("menu", action, !!(ev as { triggeredByAccelerator?: boolean }).triggeredByAccelerator);
  const item = (label: string, action: string, accelerator?: string): MenuItemConstructorOptions => ({
    label,
    click: send(action),
    accelerator,
    registerAccelerator: false,
  });
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const },
              { label: "Check for Updates…", click: () => checkForUpdates("menu") },
              { type: "separator" as const },
              { role: "services" as const },
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const },
            ],
          },
        ]
      : []),
    {
      label: "&File",
      submenu: [
        item("New Project", "doc:new", "CmdOrCtrl+N"),
        item("Open Project…", "doc:open", "CmdOrCtrl+Shift+O"),
        item("Import Audio…", "import", "CmdOrCtrl+O"),
        { type: "separator" },
        item("Save", "save", "CmdOrCtrl+S"),
        item("Save As…", "doc:saveAs", "CmdOrCtrl+Shift+S"),
        item("Export…", "export", "CmdOrCtrl+Shift+E"),
        { type: "separator" },
        item("Locate Audio Files…", "doc:locate"),
        item("Close Project", "doc:close", "CmdOrCtrl+W"),
        ...(isMac ? [] : [{ type: "separator" as const }, { role: "quit" as const }]),
      ],
    },
    {
      label: "&Edit",
      submenu: [
        item("Undo", "undo", "CmdOrCtrl+Z"),
        item("Redo", "redo", isMac ? "Shift+Cmd+Z" : "Ctrl+Y"),
        { type: "separator" },
        item("Cut (ripple)", "cut", "CmdOrCtrl+X"),
        item("Copy", "copy", "CmdOrCtrl+C"),
        item("Paste", "paste", "CmdOrCtrl+V"),
        item("Ripple Delete", "delete", "Delete"),
        item("Split Delete", "splitDelete", "CmdOrCtrl+Alt+K"),
        item("Silence Audio", "silence", "CmdOrCtrl+L"),
        item("Trim to Selection", "trim", "CmdOrCtrl+T"),
        item("Split", "split", "CmdOrCtrl+I"),
        { type: "separator" },
        item("Select All", "selectAll", "CmdOrCtrl+A"),
        item("Add Marker", "addMarker", "CmdOrCtrl+B"),
      ],
    },
    {
      label: "&View",
      submenu: [
        item("Zoom In", "zoomIn", "CmdOrCtrl+1"),
        item("Zoom Normal", "zoomNormal", "CmdOrCtrl+2"),
        item("Zoom Out", "zoomOut", "CmdOrCtrl+3"),
        item("Zoom to Selection", "zoomSel", "CmdOrCtrl+E"),
        item("Fit Project", "zoomFit", "CmdOrCtrl+F"),
        { type: "separator" },
        { role: "togglefullscreen" },
        ...(DEV_URL || !app.isPackaged ? [{ role: "toggleDevTools" as const }, { role: "reload" as const }] : []),
      ],
    },
    {
      label: "&Transport",
      submenu: [
        item("Play / Stop", "playStop", "Space"),
        item("Loop Play", "loopPlay", "Shift+Space"),
        item("Skip to Start", "skipStart", "Home"),
        item("Skip to End", "skipEnd", "End"),
      ],
    },
    {
      label: "&Tools",
      submenu: [
        item("Clean Up…", "cleanup", "CmdOrCtrl+Alt+C"),
        item("Podcast Master…", "podcastMaster", "CmdOrCtrl+Shift+M"),
        { type: "separator" },
        item("Keyboard Shortcuts…", "shortcuts", "F1"),
      ],
    },
    { role: "windowMenu" },
    ...(isMac ? [] : [{ label: "&Help", submenu: [{ label: "Check for Updates…", click: () => checkForUpdates("menu") }] }]),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ------------------------------------------------------------------------------------------------ */
/* Window                                                                                             */
/* ------------------------------------------------------------------------------------------------ */

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: "#080c19",
    show: false,
    title: "Blockcast",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.once("ready-to-show", () => win?.show());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(APP_ORIGIN) && !(DEV_URL && url.startsWith(DEV_URL))) e.preventDefault();
  });
  // Let the renderer flush unsaved work before the window goes away.
  win.on("close", (e) => {
    if (allowClose || !win || win.webContents.isDestroyed()) return;
    e.preventDefault();
    win.webContents.send("app:request-close");
    setTimeout(() => {
      // Never hang on close if the renderer is unresponsive.
      allowClose = true;
      win?.close();
    }, 8000);
  });
  win.on("closed", () => {
    win = null;
  });
  win.webContents.on("did-finish-load", () => {
    for (const p of pendingOpenPaths.splice(0)) win?.webContents.send("app:open-path", p);
  });
  void win.loadURL(DEV_URL ?? `${APP_ORIGIN}/`);
}

function handleArgv(argv: string[]) {
  const p = argv.slice(app.isPackaged ? 1 : 2).find((a) => !a.startsWith("-") && /\.podproj[\\/]?$/i.test(a));
  if (!p) return;
  if (win && !win.webContents.isLoading()) win.webContents.send("app:open-path", path.resolve(p));
  else pendingOpenPaths.push(path.resolve(p));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_e, argv) => {
    handleArgv(argv);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.on("open-file", (e, p) => {
    e.preventDefault();
    handleArgv(["", "", p]);
  });

  void app.whenReady().then(() => {
    protocol.handle("app", serveApp);
    protocol.handle("media", serveMedia);
    registerIpc();
    registerTools(ipcMain, (url) => {
      try {
        return mediaTokens.get(new URL(url).pathname.replace(/^\/+/, ""));
      } catch {
        return undefined;
      }
    });
    buildMenu();
    createWindow();
    handleArgv(process.argv);
    setupUpdater(() => win); // does nothing but answer "not available" outside packaged release builds
    app.on("activate", () => {
      if (!BrowserWindow.getAllWindows().length) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}

