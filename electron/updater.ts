/**
 * Auto-update from GitHub Releases.
 *
 *  - Windows: downloads in the background, then offers "Restart to update" (unsigned NSIS updates work).
 *  - macOS, signed + notarized builds: same as Windows (Squirrel.Mac installs the downloaded zip).
 *  - macOS, unsigned builds: Squirrel can't replace them, so the app only announces new versions and opens the
 *    download page; the user drags the new version into Applications.
 */
import { app, ipcMain, shell, type BrowserWindow } from "electron";
import { autoUpdater } from "electron-updater";

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

export function setupUpdater(getWindow: () => BrowserWindow | null) {
  if (!process.env.RELEASES_URL) return; // built without a GitHub repository: nothing to check
  const send = (s: { state: string; version?: string; percent?: number; url?: string }) => getWindow()?.webContents.send("update:status", s);
  // Only unsigned Mac builds can't install updates themselves (MAC_SIGNED is set at build time).
  const manual = process.platform === "darwin" && !process.env.MAC_SIGNED;
  autoUpdater.autoDownload = !manual;
  autoUpdater.autoInstallOnAppQuit = !manual;
  autoUpdater.logger = null;

  autoUpdater.on("update-available", (info) => send({ state: manual ? "available" : "downloading", version: info.version }));
  autoUpdater.on("download-progress", (p) => send({ state: "downloading", percent: p.percent }));
  autoUpdater.on("update-downloaded", (info) => send({ state: "ready", version: info.version }));
  autoUpdater.on("error", () => send({ state: "error" }));

  ipcMain.on("update:install", () => {
    if (manual) {
      // Injected at build time from the GitHub repository (scripts/desktop.mjs).
      if (process.env.RELEASES_URL) void shell.openExternal(process.env.RELEASES_URL);
    } else {
      autoUpdater.quitAndInstall();
    }
  });

  const check = () => void autoUpdater.checkForUpdates().catch(() => undefined);
  app.whenReady().then(() => setTimeout(check, 10_000));
  setInterval(check, CHECK_EVERY_MS);
}
