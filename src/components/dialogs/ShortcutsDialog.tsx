"use client";
import { useEffect, useState } from "react";
import { ACTIONS, BROWSER_RESERVED, defaultKeymap, eventToCombo, type ActionId, type Keymap } from "@/lib/keymap";
import { saveKeymap, useEditor } from "@/state/store";
import { Button, Modal } from "../ui";

export function ShortcutsDialog() {
  const keymap = useEditor((s) => s.keymap);
  const [draft, setDraft] = useState<Keymap>(keymap);
  const [capture, setCapture] = useState<ActionId | null>(null);
  const [filter, setFilter] = useState("");
  const close = () => useEditor.setState({ dialog: null });

  useEffect(() => {
    if (!capture) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") return setCapture(null);
      const combo = eventToCombo(e);
      if (!combo) return;
      setDraft((d) => {
        const next = { ...d };
        // A combo can only belong to one action.
        for (const id of Object.keys(next) as ActionId[]) next[id] = next[id].filter((k) => k !== combo);
        next[capture] = [...next[capture], combo];
        return next;
      });
      setCapture(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [capture]);

  const groups = [...new Set(ACTIONS.map((a) => a.group))];
  const f = filter.toLowerCase();

  return (
    <Modal
      title="Keyboard shortcuts"
      width={720}
      onClose={close}
      footer={
        <>
          <Button onClick={() => setDraft(defaultKeymap())}>Reset to Audacity-style defaults</Button>
          <div className="flex-1" />
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" onClick={() => { void saveKeymap(draft); close(); }}>Save</Button>
        </>
      }
    >
      <input
        className="mb-3 h-8 w-full rounded-md border border-line bg-panel2 px-2 outline-none focus:border-accent"
        placeholder="Filter…"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <p className="mb-3 text-xs text-muted">
        Click <b>+</b> and press a key combination to add a binding; click a binding to remove it. Browsers don&apos;t let pages use some combos (like
        Ctrl+T or Ctrl+W), so those have alternatives. Installing the site as an app (browser menu → Install) frees up more of them.
      </p>
      {groups.map((g) => {
        const items = ACTIONS.filter((a) => a.group === g && (!f || a.label.toLowerCase().includes(f) || draft[a.id].some((k) => k.toLowerCase().includes(f))));
        if (!items.length) return null;
        return (
          <div key={g} className="mb-4">
            <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted">{g}</h3>
            <div className="divide-y divide-line rounded-lg border border-line">
              {items.map((a) => (
                <div key={a.id} className="flex items-center gap-2 px-3 py-1.5">
                  <span className="flex-1">{a.label}</span>
                  {draft[a.id].map((k) => (
                    <button
                      key={k}
                      className="kbd hover:border-danger hover:text-danger"
                      title={BROWSER_RESERVED.has(k) ? "The browser may reserve this combo" : "Click to remove"}
                      onClick={() => setDraft((d) => ({ ...d, [a.id]: d[a.id].filter((x) => x !== k) }))}
                    >
                      {k.replace("Arrow", "")}
                      {BROWSER_RESERVED.has(k) && " ⚠"}
                    </button>
                  ))}
                  <button className={capture === a.id ? "kbd animate-pulse border-accent text-accent" : "kbd text-muted hover:text-text"} onClick={() => setCapture(a.id)}>
                    {capture === a.id ? "press keys…" : "+"}
                  </button>
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </Modal>
  );
}
