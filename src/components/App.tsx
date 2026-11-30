"use client";
import { useEffect, useRef, useState } from "react";
import { importFiles, registerFilePicker, runAction } from "@/state/actions";
import { loadSettings, refreshProjects, saveNow, useEditor } from "@/state/store";
import { AUDIO_ACCEPT } from "@/lib/import";
import { buildLookup, eventToCombo } from "@/lib/keymap";
import Editor from "./Editor";
import Home from "./Home";
import { ExportDialog } from "./dialogs/ExportDialog";
import { ImportDialog } from "./dialogs/ImportDialog";
import { MasterDialog } from "./dialogs/MasterDialog";
import { ShortcutsDialog } from "./dialogs/ShortcutsDialog";
import { Toasts } from "./Toasts";

function isTyping(el: EventTarget | null) {
  const t = el as HTMLElement | null;
  if (!t) return false;
  return t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable;
}

export default function App() {
  const project = useEditor((s) => s.project);
  const dialog = useEditor((s) => s.dialog);
  const keymap = useEditor((s) => s.keymap);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void refreshProjects();
    void loadSettings();
    registerFilePicker(() => fileInput.current?.click());
    const beforeUnload = () => void saveNow();
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, []);

  // Global keyboard shortcuts.
  useEffect(() => {
    const lookup = buildLookup(keymap);
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target)) return;
      if (document.querySelector("[data-modal]")) return;
      const combo = eventToCombo(e);
      if (!combo) return;
      const action = lookup.get(combo);
      if (!action) return;
      if (!useEditor.getState().project && !["import", "shortcuts"].includes(action)) return;
      e.preventDefault();
      e.stopPropagation();
      runAction(action);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [keymap]);

  // Drag & drop anywhere.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDragging(true);
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setDragging(false);
    };
    const over = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length) void importFiles(files);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, []);

  return (
    <div className="h-screen w-screen overflow-hidden">
      {project ? <Editor /> : <Home />}
      <input
        ref={fileInput}
        type="file"
        multiple
        accept={AUDIO_ACCEPT}
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length) void importFiles(files);
        }}
      />
      {dragging && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-accent/10 ring-4 ring-inset ring-accent">
          <div className="rounded-xl bg-panel px-6 py-4 text-lg shadow-xl">
            Drop audio to {project ? "add tracks" : "start a project"}
          </div>
        </div>
      )}
      {dialog === "import" && <ImportDialog />}
      {dialog === "export" && <ExportDialog />}
      {dialog === "master" && <MasterDialog />}
      {dialog === "shortcuts" && <ShortcutsDialog />}
      <Toasts />
    </div>
  );
}

