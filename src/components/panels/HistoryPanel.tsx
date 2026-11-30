"use client";
import { jumpToHistory, redo, useEditor } from "@/state/store";
import { Section, cx } from "../ui";

export function HistoryPanel() {
  const past = useEditor((s) => s.past);
  const future = useEditor((s) => s.future);
  return (
    <div>
      <Section title="Edit history">
        <p className="text-[11px] text-muted">Click an entry to return to the project as it was right after that edit. Your original audio is never modified.</p>
      </Section>
      <ul className="text-xs">
        <li>
          <button className="w-full px-3 py-1.5 text-left text-muted hover:bg-panel2" onClick={() => jumpToHistory(0)}>
            ◦ Opened project
          </button>
        </li>
        {past.map((h, i) => (
          <li key={i}>
            <button className="w-full px-3 py-1.5 text-left hover:bg-panel2" onClick={() => jumpToHistory(i + 1)}>
              {i + 1}. {h.label}
            </button>
          </li>
        ))}
        <li className="bg-accent/10 px-3 py-1.5 font-medium text-accent">● Current</li>
        {future.map((h, i) => (
          <li key={`f${i}`}>
            <button
              className={cx("w-full px-3 py-1.5 text-left text-muted line-through hover:bg-panel2")}
              onClick={() => {
                for (let k = 0; k <= i; k++) redo();
              }}
            >
              {h.label}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
