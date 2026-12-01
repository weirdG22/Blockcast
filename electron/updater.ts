/**
 * Auto-update from GitHub Releases.
 *
 *  - Windows: downloads in the background, then offers "Restart to update" (unsigned NSIS updates work).
 *  - macOS: unsigned apps can't be replaced by Squirrel, so the app only announces new versions and opens the
 *    download page; the user drags the new version into Applications.
 */
import { app, ipcMain, shell, type BrowserWindow } from "electron";
import { autoUpdater } from "electron-updater";

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

export function setupUpdater(getWindow: () => BrowserWindow | null) {
  if (!process.env.RELEASES_URL) return; // built without a GitHub repository: nothing to check
  const send = (s: { state: string; version?: string; percent?: number; url?: string }) => getWindow()?.webContents.send("update:status", s);
  const mac = process.platform === "darwin";
  autoUpdater.autoDownload = !mac;
  autoUpdater.autoInstallOnAppQuit = !mac;
  autoUpdater.logger = null;

  autoUpdater.on("update-available", (info) => send({ state: mac ? "available" : "downloading", version: info.version }));
  autoUpdater.on("download-progress", (p) => send({ state: "downloading", percent: p.percent }));
  autoUpdater.on("update-downloaded", (info) => send({ state: "ready", version: info.version }));
  autoUpdater.on("error", () => send({ state: "error" }));

  ipcMain.on("update:install", () => {
    if (mac) {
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
