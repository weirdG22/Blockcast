/**
 * Native helpers (ffmpeg, whisper.cpp) exposed over IPC. Filled in by later phases; until a tool is
 * available the renderer falls back to its in-browser implementation.
 */
import type { IpcMain } from "electron";

export function registerTools(ipc: IpcMain, _tokenFor: (p: string) => string) {
  ipc.handle("ffmpeg:available", () => false);
  ipc.handle("whisper:available", () => false);
}
