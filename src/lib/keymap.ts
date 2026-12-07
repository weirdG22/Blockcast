/**
 * Keyboard shortcuts. Defaults follow Audacity where the browser allows it; every binding can be
 * changed in the Shortcuts dialog and is saved locally.
 */

export type ActionId =
  | "playStop" | "playStopSetCursor" | "pause" | "loopPlay" | "playToSelection"
  | "skipStart" | "skipEnd" | "seekBack" | "seekFwd" | "seekBackLong" | "seekFwdLong"
  | "cursorLeft" | "cursorRight" | "extendLeft" | "extendRight"
  | "cursorSelStart" | "cursorSelEnd" | "selectToStart" | "selectToEnd"
  | "prevMarker" | "nextMarker"
  | "undo" | "redo" | "cut" | "copy" | "paste" | "delete" | "splitDelete" | "silence" | "trim" | "split"
  | "duck" | "fadeIn" | "fadeOut"
  | "selectAll" | "selectNone" | "addMarker" | "addMarkerAtPlayhead"
  | "zoomIn" | "zoomOut" | "zoomNormal" | "zoomSel" | "zoomFit"
  | "toggleSyncLock" | "import" | "export" | "podcastMaster" | "cleanup" | "shortcuts" | "save"
  | "newProject" | "openProject" | "saveAs" | "closeProject";

export interface ActionDef {
  id: ActionId;
  label: string;
  group: "Transport" | "Cursor & selection" | "Edit" | "Markers" | "View" | "Tools";
  keys: string[];
}

export const ACTIONS: ActionDef[] = [
  { id: "playStop", label: "Play / Stop", group: "Transport", keys: ["Space"] },
  { id: "playStopSetCursor", label: "Play / Stop and set cursor", group: "Transport", keys: ["X"] },
  { id: "pause", label: "Pause", group: "Transport", keys: ["P"] },
  { id: "loopPlay", label: "Loop play selection", group: "Transport", keys: ["Shift+Space"] },
  { id: "playToSelection", label: "Play selection", group: "Transport", keys: ["Shift+B"] },
  { id: "skipStart", label: "Skip to start", group: "Transport", keys: ["Home"] },
  { id: "skipEnd", label: "Skip to end", group: "Transport", keys: ["End"] },
  { id: "seekBack", label: "Seek back 1 s", group: "Transport", keys: [","] },
  { id: "seekFwd", label: "Seek forward 1 s", group: "Transport", keys: ["."] },
  { id: "seekBackLong", label: "Seek back 15 s", group: "Transport", keys: ["Shift+,"] },
  { id: "seekFwdLong", label: "Seek forward 15 s", group: "Transport", keys: ["Shift+."] },

  { id: "cursorLeft", label: "Cursor left (seek during playback)", group: "Cursor & selection", keys: ["ArrowLeft"] },
  { id: "cursorRight", label: "Cursor right (seek during playback)", group: "Cursor & selection", keys: ["ArrowRight"] },
  { id: "extendLeft", label: "Extend selection left", group: "Cursor & selection", keys: ["Shift+ArrowLeft"] },
  { id: "extendRight", label: "Extend selection right", group: "Cursor & selection", keys: ["Shift+ArrowRight"] },
  { id: "cursorSelStart", label: "Cursor to selection start", group: "Cursor & selection", keys: ["J"] },
  { id: "cursorSelEnd", label: "Cursor to selection end", group: "Cursor & selection", keys: ["K"] },
  { id: "selectToStart", label: "Select to start", group: "Cursor & selection", keys: ["Shift+J", "Shift+Home"] },
  { id: "selectToEnd", label: "Select to end", group: "Cursor & selection", keys: ["Shift+K", "Shift+End"] },
  { id: "selectAll", label: "Select all", group: "Cursor & selection", keys: ["Ctrl+A"] },
  { id: "selectNone", label: "Select none", group: "Cursor & selection", keys: ["Ctrl+Shift+A", "Escape"] },

  { id: "undo", label: "Undo", group: "Edit", keys: ["Ctrl+Z"] },
  { id: "redo", label: "Redo", group: "Edit", keys: ["Ctrl+Y", "Ctrl+Shift+Z"] },
  { id: "cut", label: "Cut (ripple)", group: "Edit", keys: ["Ctrl+X"] },
  { id: "copy", label: "Copy", group: "Edit", keys: ["Ctrl+C"] },
  { id: "paste", label: "Paste (ripple insert)", group: "Edit", keys: ["Ctrl+V"] },
  { id: "delete", label: "Ripple delete", group: "Edit", keys: ["Delete", "Backspace", "Ctrl+K"] },
  { id: "splitDelete", label: "Delete, leave gap (split delete)", group: "Edit", keys: ["Ctrl+Alt+K"] },
  { id: "silence", label: "Silence audio", group: "Edit", keys: ["Ctrl+L"] },
  { id: "trim", label: "Trim to selection", group: "Edit", keys: ["Ctrl+T", "Ctrl+Alt+T"] },
  { id: "split", label: "Split at cursor / selection", group: "Edit", keys: ["Ctrl+I"] },
  { id: "duck", label: "Duck selection (-12 dB)", group: "Edit", keys: ["Ctrl+Shift+D"] },
  { id: "fadeIn", label: "Fade in selection", group: "Edit", keys: [] },
  { id: "fadeOut", label: "Fade out selection", group: "Edit", keys: [] },

  { id: "addMarker", label: "Add marker at selection", group: "Markers", keys: ["Ctrl+B", "M"] },
  { id: "addMarkerAtPlayhead", label: "Add marker at playback position", group: "Markers", keys: ["Ctrl+M"] },
  { id: "prevMarker", label: "Previous marker", group: "Markers", keys: ["Alt+ArrowLeft", "Shift+Tab"] },
  { id: "nextMarker", label: "Next marker", group: "Markers", keys: ["Alt+ArrowRight", "Tab"] },

  { id: "zoomIn", label: "Zoom in", group: "View", keys: ["Ctrl+1", "Ctrl+=", "="] },
  { id: "zoomNormal", label: "Zoom normal", group: "View", keys: ["Ctrl+2"] },
  { id: "zoomOut", label: "Zoom out", group: "View", keys: ["Ctrl+3", "Ctrl+-", "-"] },
  { id: "zoomSel", label: "Zoom to selection", group: "View", keys: ["Ctrl+E"] },
  { id: "zoomFit", label: "Fit project in window", group: "View", keys: ["Ctrl+F"] },

  { id: "toggleSyncLock", label: "Toggle sync-lock (ripple all tracks)", group: "Tools", keys: ["Ctrl+Shift+Y"] },
  { id: "import", label: "Import audio", group: "Tools", keys: ["Ctrl+O", "Ctrl+Alt+I"] },
  { id: "export", label: "Export", group: "Tools", keys: ["Ctrl+Shift+E"] },
  { id: "podcastMaster", label: "Podcast Master (loudness)", group: "Tools", keys: ["Ctrl+Shift+M"] },
  { id: "cleanup", label: "Find dead air / breaths / bumps", group: "Tools", keys: ["Ctrl+Alt+C"] },
  { id: "save", label: "Save now", group: "Tools", keys: ["Ctrl+S"] },
  { id: "saveAs", label: "Save as (project folder)…", group: "Tools", keys: ["Ctrl+Shift+S"] },
  { id: "newProject", label: "New project", group: "Tools", keys: ["Ctrl+N"] },
  { id: "openProject", label: "Open project…", group: "Tools", keys: ["Ctrl+Shift+O"] },
  { id: "closeProject", label: "Close project", group: "Tools", keys: ["Ctrl+W"] },
  { id: "shortcuts", label: "Keyboard shortcuts", group: "Tools", keys: ["Shift+/", "F1"] },
];

/** Combos the browser keeps for itself — shown as a warning in the Shortcuts dialog. */
export const BROWSER_RESERVED = new Set(["Ctrl+T", "Ctrl+N", "Ctrl+W", "Ctrl+Shift+T", "Ctrl+Shift+N", "Ctrl+Shift+W", "Ctrl+Tab",
  // Chrome DevTools
  "Ctrl+Shift+C", "Ctrl+Shift+I", "Ctrl+Shift+J", "F12"]);

export type Keymap = Record<ActionId, string[]>;

export function defaultKeymap(): Keymap {
  return Object.fromEntries(ACTIONS.map((a) => [a.id, [...a.keys]])) as Keymap;
}

const CODE_NAMES: Record<string, string> = {
  Space: "Space", Comma: ",", Period: ".", Slash: "/", Equal: "=", Minus: "-", Semicolon: ";", Quote: "'",
  BracketLeft: "[", BracketRight: "]", Backslash: "\\", Backquote: "`",
  NumpadAdd: "=", NumpadSubtract: "-",
};

/** US-layout shifted characters → their unshifted key, used only when `code` is missing. */
const SHIFTED: Record<string, string> = { "<": ",", ">": ".", "?": "/", "+": "=", _: "-", ":": ";", '"': "'", "{": "[", "}": "]", "|": "\\", "~": "`" };

/** Normalise a keyboard event to e.g. "Ctrl+Shift+K". Cmd on macOS counts as Ctrl. */
export function eventToCombo(e: KeyboardEvent): string | null {
  const code = e.code;
  let key: string;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit\d$/.test(code)) key = code.slice(5);
  else if (/^Numpad\d$/.test(code)) key = code.slice(6);
  else if (CODE_NAMES[code]) key = CODE_NAMES[code];
  else if (["Shift", "Control", "Alt", "Meta"].includes(e.key)) return null;
  else if (e.key === " ") key = "Space";
  // Some input sources (remote desktop, macro tools, automation) send no `code`: fall back to the character.
  else if (e.key.length === 1) key = SHIFTED[e.key] ?? e.key.toUpperCase();
  else key = e.key;
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}

export function buildLookup(map: Keymap): Map<string, ActionId> {
  const m = new Map<string, ActionId>();
  for (const [id, keys] of Object.entries(map) as [ActionId, string[]][]) for (const k of keys) m.set(k, id);
  return m;
}

/** Focus is in a form control, where keys belong to the control rather than to editor shortcuts. */
export function isTyping(el: EventTarget | null) {
  const t = el as HTMLElement | null;
  if (!t || !t.tagName) return false;
  return t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable;
}

/** Focus is in a field that edits text, where undo/cut/copy/paste/select-all should act on the text. */
export function isTextField(el: EventTarget | null) {
  const t = el as HTMLElement | null;
  if (!t || !t.tagName) return false;
  if (t.tagName === "TEXTAREA" || t.isContentEditable) return true;
  return t.tagName === "INPUT" && ["", "text", "search", "url", "email", "number", "password", "tel"].includes((t as HTMLInputElement).type);
}

/** A dialog is open: editor shortcuts are paused. */
export const modalOpen = () => typeof document !== "undefined" && !!document.querySelector("[data-modal]");
