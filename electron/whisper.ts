/**
 * Native whisper.cpp transcription (implemented in Phase 3).
 */
import type { IpcMain } from "electron";

export function registerWhisper(ipc: IpcMain) {
  ipc.handle("whisper:available", () => false);
}
