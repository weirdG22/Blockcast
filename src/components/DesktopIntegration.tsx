"use client";
import { useEffect } from "react";
import { desktop } from "@/lib/desktop";
import { ACTIONS, type ActionId } from "@/lib/keymap";
import { newProject } from "@/lib/project/defaults";
import { runAction } from "@/state/actions";
import { closeDocument, newDocument, openLocation, openProjectFolder, saveToFolder } from "@/state/document";
import { useEditor } from "@/state/store";

const ACTION_IDS = new Set<string>(ACTIONS.map((a) => a.id));

/** Wires the desktop shell (native menu, open-with, window close) to the app. Renders nothing on the web. */
export function DesktopIntegration() {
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
  return null;
}
