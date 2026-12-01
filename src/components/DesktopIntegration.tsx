"use client";
import { useEffect, useState } from "react";
import { desktop } from "@/lib/desktop";
import { ACTIONS, type ActionId } from "@/lib/keymap";
import { newProject } from "@/lib/project/defaults";
import { runAction } from "@/state/actions";
import { closeDocument, newDocument, openLocation, openProjectFolder, saveToFolder } from "@/state/document";
import { useEditor } from "@/state/store";

const ACTION_IDS = new Set<string>(ACTIONS.map((a) => a.id));

type UpdateState = { state: "available" | "downloading" | "ready" | "error" | "none"; version?: string; percent?: number };

/** Wires the desktop shell (native menu, open-with, window close, updates) to the app. Renders nothing on the web. */
export function DesktopIntegration() {
  const [update, setUpdate] = useState<UpdateState | null>(null);
  const [hidden, setHidden] = useState(false);
  useEffect(() => (desktop ? desktop.updates.onStatus((s) => setUpdate(s)) : undefined), []);
  useEffect(() => {
    if (!desktop) return;
    const offMenu = desktop.onMenu((action) => {
      const hasProject = !!useEditor.getState().project;
      switch (action) {
        case "doc:new":
          return void newDocument(newProject("Untitled episode"));
        case "doc:open":
          return void openProjectFolder();
        case "doc:saveAs":
          if (!hasProject) return;
          return void saveToFolder({ asCopy: useEditor.getState().doc?.kind !== "browser", nameSuffix: "" });
        case "doc:close":
          return void closeDocument();
        case "doc:locate":
          if (hasProject) useEditor.setState({ dialog: "locate" });
          return;
      }
      if (ACTION_IDS.has(action) && (hasProject || action === "import" || action === "shortcuts")) runAction(action as ActionId);
    });
    const offOpen = desktop.onOpenPath((path) => void openLocation({ kind: "desktop", path }));
    const offClose = desktop.onRequestClose(() => {
      void closeDocument()
        .catch(() => undefined)
        .finally(() => desktop!.closeReady());
    });
    return () => {
      offMenu();
      offOpen();
      offClose();
    };
  }, []);
  if (!update || hidden || (update.state !== "ready" && update.state !== "available")) return null;
  const mac = desktop?.platform === "darwin";
  return (
    <div className="fixed right-4 bottom-10 z-[55] flex items-center gap-3 rounded-lg border border-accent/50 bg-panel px-4 py-2 text-xs shadow-xl">
      <span>
        {update.state === "ready" ? `Version ${update.version} is ready.` : `Version ${update.version} is available.`}
      </span>
      <button className="rounded bg-accent px-2 py-1 font-medium text-white" onClick={() => desktop?.updates.install()}>
        {update.state === "ready" && !mac ? "Restart to update" : "Download"}
      </button>
      <button className="text-muted hover:text-text" onClick={() => setHidden(true)}>Later</button>
    </div>
  );
}
