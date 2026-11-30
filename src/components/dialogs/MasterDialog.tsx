"use client";
import { useState } from "react";
import { runPodcastMaster } from "@/state/actions";
import { useEditor } from "@/state/store";
import { Button, Field, Modal, Select, Toggle } from "../ui";

const TARGETS = [
  { value: -16, label: "−16 LUFS · stereo podcast (Apple, Spotify)" },
  { value: -19, label: "−19 LUFS · mono podcast" },
  { value: -14, label: "−14 LUFS · loud / YouTube" },
  { value: -18, label: "−18 LUFS · gentle" },
  { value: -23, label: "−23 LUFS · broadcast (EBU R128)" },
];

export function MasterDialog() {
  const project = useEditor((s) => s.project)!;
  const close = () => useEditor.setState({ dialog: null });
  const [target, setTarget] = useState(project.master.targetLufs ?? -16);
  const [voice, setVoice] = useState(true);
  const [balance, setBalance] = useState(true);
  const [ceiling, setCeiling] = useState(project.master.limiter.ceilingDb ?? -1.5);
  const multi = project.tracks.length > 1;

  return (
    <Modal
      title="Podcast Master"
      width={520}
      onClose={close}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button
            variant="primary"
            onClick={() => {
              close();
              void runPodcastMaster({ targetLufs: target, applyVoiceFx: voice, balanceTracks: balance, ceilingDb: ceiling });
            }}
          >
            Run
          </Button>
        </>
      }
    >
      <p className="mb-4 text-muted">
        One click to broadcast-ready loudness. This analyzes the whole episode and sets track and master levels. Nothing is destructive, and you can undo it with
        <span className="kbd ml-1">Ctrl+Z</span> or tweak the result in the Effects tab.
      </p>
      <div className="space-y-3">
        <Field label="Loudness target">
          <Select value={target} onChange={setTarget} options={TARGETS} />
        </Field>
        <Field label="True-peak ceiling">
          <Select value={ceiling} onChange={setCeiling} options={[{ value: -1, label: "−1.0 dB" }, { value: -1.5, label: "−1.5 dB (safer for MP3)" }, { value: -2, label: "−2.0 dB" }]} />
        </Field>
        <Toggle checked={voice} onChange={setVoice} label="Apply voice processing (rumble filter, gentle EQ, compressor)" />
        <Toggle checked={balance} onChange={setBalance} label={multi ? "Balance speakers to the same loudness" : "Level the voice before mastering"} />
      </div>
      <ol className="mt-4 list-decimal space-y-1 pl-5 text-xs text-muted">
        <li>Measure each track and set its input gain so the compressor works the same on every voice</li>
        <li>Balance the voices (multitrack) so nobody is louder than anyone else</li>
        <li>Measure the full mix and set master gain to hit the target</li>
        <li>Brick-wall limit the peaks, then verify and fine-tune</li>
      </ol>
    </Modal>
  );
}
