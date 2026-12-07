/**
 * Auto-update from GitHub Releases.
 *
 *  - Windows: downloads in the background, then offers "Restart to update" (unsigned NSIS updates work).
 *  - macOS, signed + notarized builds: same as Windows (Squirrel.Mac installs the downloaded zip).
 *  - macOS, unsigned builds: Squirrel can't replace them, so the app only announces new versions and opens the
 *    download page; the user drags the new version into Applications.
 *
 * Checks run 10 s after launch and every 6 hours. "Check for Updates…" (app menu on macOS, Help menu on Windows,
 * and the home screen) checks right away and reports the result, including "up to date".
 */
import { app, dialog, ipcMain, shell, type BrowserWindow } from "electron";
import { autoUpdater } from "electron-updater";

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

type Status = { state: "checking" | "none" | "available" | "downloading" | "ready" | "error" | "unavailable"; version?: string; percent?: number };

let getWin: () => BrowserWindow | null = () => null;
let enabled = false;
let manual = false;
/** The last thing the updater said; a repeat check while downloading or ready just reports it again. */
let last: Status | null = null;
/** Who asked for the check in progress: the menu answers with a dialog, the home screen shows it inline. */
let asked: "menu" | "app" | null = null;

const send = (s: Status) => {
  if (s.state !== "checking" && s.state !== "none" && s.state !== "error") last = s;
  getWin()?.webContents.send("update:status", s);
};

/** Tells a menu-triggered check's outcome with a native dialog (the home screen shows its own). */
function answerMenu(s: Status) {
  if (asked !== "menu") return;
  asked = null;
  const win = getWin();
  const message =
    s.state === "none" ? "You're up to date." : s.state === "error" ? "Couldn't check for updates." : s.state === "unavailable" ? "Updates aren't available in this build." : null;
  if (!message) return; // available / downloading / ready: the in-app banner takes over
  const detail =
    s.state === "none"
      ? `Blockcast ${app.getVersion()} is the newest version.`
      : s.state === "error"
        ? "Check your internet connection and try again."
        : "Only installed release builds check GitHub for updates.";
  const opts = { type: s.state === "error" ? ("warning" as const) : ("info" as const), message, detail, buttons: ["OK"] };
  void (win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts));
}

export function checkForUpdates(source: "menu" | "app" | "auto") {
  if (!enabled) {
    const s: Status = { state: "unavailable" };
    getWin()?.webContents.send("update:status", s);
    if (source === "menu") {
      asked = "menu";
      answerMenu(s);
    }
    return;
  }
  if (source !== "auto") asked = source;
  if (last && (last.state === "downloading" || last.state === "ready")) {
    send(last);
    if (source === "menu") asked = null;
    return;
  }
  if (source !== "auto") send({ state: "checking" });
  void autoUpdater.checkForUpdates().catch(() => undefined);
}

export function setupUpdater(getWindow: () => BrowserWindow | null) {
  getWin = getWindow;
  ipcMain.on("update:check", () => checkForUpdates("app"));
  if (!app.isPackaged || !process.env.RELEASES_URL) return; // dev, or built without a GitHub repository
  enabled = true;
  // Only unsigned Mac builds can't install updates themselves (MAC_SIGNED is set at build time).
  manual = process.platform === "darwin" && !process.env.MAC_SIGNED;
  autoUpdater.autoDownload = !manual;
  autoUpdater.autoInstallOnAppQuit = !manual;
  autoUpdater.logger = null;

  autoUpdater.on("update-not-available", () => {
    const s: Status = { state: "none" };
    if (asked) send(s);
    answerMenu(s);
    asked = null;
  });
  autoUpdater.on("update-available", (info) => {
    send({ state: manual ? "available" : "downloading", version: info.version });
    asked = null;
  });
  autoUpdater.on("download-progress", (p) => send({ state: "downloading", version: last?.version, percent: p.percent }));
  autoUpdater.on("update-downloaded", (info) => send({ state: "ready", version: info.version }));
  autoUpdater.on("error", () => {
    const s: Status = { state: "error" };
    // A failed download after "downloading" should allow a fresh check.
    if (last?.state === "downloading") last = null;
    send(s);
    answerMenu(s);
    asked = null;
  });

  ipcMain.on("update:install", () => {
    if (manual) {
      // Injected at build time from the GitHub repository (scripts/desktop.mjs).
      if (process.env.RELEASES_URL) void shell.openExternal(process.env.RELEASES_URL);
    } else {
      autoUpdater.quitAndInstall();
    }
  });

  app.whenReady().then(() => setTimeout(() => checkForUpdates("auto"), 10_000));
  setInterval(() => checkForUpdates("auto"), CHECK_EVERY_MS);
}
