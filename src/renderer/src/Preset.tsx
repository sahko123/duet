import { useState } from "react";
import type { PresetUse } from "../../shared/ipc";
import { updateDraft, type DraftPreset } from "./drafts";
import { deletePreset, savePreset, usePresets } from "./presets";

/**
 * The preset box beside the message box: standing instructions sent ahead of your message,
 * typed here or picked from saved presets, with every message or just the next one. It is the
 * chat's own (kept with its draft); the saved presets are shared by every chat.
 */
export function PresetBox({ chatId, preset }: { chatId: string; preset?: DraftPreset }) {
  const presets = usePresets();
  const [naming, setNaming] = useState<string>();
  const [note, setNote] = useState<string>();
  const text = preset?.text ?? "";
  const every = preset?.every ?? true;
  const saved = preset?.name ? presets.find((p) => p.name === preset.name) : undefined;
  const edited = !!saved && saved.text !== text;
  const set = (p?: DraftPreset) => updateDraft(chatId, (d) => ({ ...d, preset: p }));
  const flash = (s: string) => {
    setNote(s);
    setTimeout(() => setNote(undefined), 1500);
  };

  const finishSave = () => {
    const name = (naming ?? "").trim();
    if (!name) return setNaming(undefined);
    savePreset(name, text);
    set({ name, text, every });
    setNaming(undefined);
    flash("Saved");
  };

  return (
    <div className={`preset ${text.trim() ? "on" : ""}`}>
      <div className="preset-head">
        {naming === undefined ? (
          <select
            value={saved ? saved.name : ""}
            title="Saved presets"
            aria-label="Preset"
            onChange={(e) => {
              const p = presets.find((x) => x.name === e.target.value);
              set(p ? { name: p.name, text: p.text, every } : undefined);
            }}
          >
            <option value="">{text.trim() && !saved ? "Unsaved preset" : "No preset"}</option>
            {presets.map((p) => (
              <option key={p.name} value={p.name}>{p.name}{p.name === saved?.name && edited ? " (edited)" : ""}</option>
            ))}
          </select>
        ) : (
          <input
            className="preset-name"
            autoFocus
            placeholder="Name it, then Enter"
            aria-label="Preset name"
            value={naming}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setNaming(e.target.value)}
            onBlur={() => setNaming(undefined)}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.preventDefault(), finishSave());
              if (e.key === "Escape") (e.preventDefault(), setNaming(undefined));
            }}
          />
        )}
        <button
          className="small"
          disabled={!text.trim() || naming !== undefined}
          title={saved ? "Save: Enter keeps the name (updates it); a new name makes a new preset" : "Save these instructions as a preset"}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setNaming(saved?.name ?? "")}
        >
          {note ?? "Save"}
        </button>
        <button
          className="small"
          disabled={!saved}
          title={saved ? `Delete the saved preset "${saved.name}"` : "Pick a saved preset to delete it"}
          onClick={() => {
            if (!saved) return;
            deletePreset(saved.name);
            // Unchanged, it goes from the box too; edited, what you typed stays (unsaved).
            set(edited ? { text, every } : undefined);
          }}
        >
          Del
        </button>
      </div>
      <textarea
        className="preset-text"
        value={text}
        placeholder="Instructions sent before your message (optional)"
        aria-label="Preset instructions"
        onChange={(e) => set(e.target.value || preset?.name ? { ...preset, every, text: e.target.value } : { text: "", every })}
      />
      <div className="preset-when" role="group" aria-label="When to send it">
        <button className={every ? "on" : ""} aria-pressed={every} title="Send it ahead of every message in this chat" onClick={() => set({ ...preset, text, every: true })}>
          Every message
        </button>
        <button className={!every ? "on" : ""} aria-pressed={!every} title="Send it with your next message only, then clear it" onClick={() => set({ ...preset, text, every: false })}>
          Next only
        </button>
      </div>
    </div>
  );
}

/** On a sent message: the preset that went ahead of it (hover for its text). */
export function PresetTag({ preset }: { preset: PresetUse }) {
  return (
    <div className="preset-tag" title={preset.text}>
      <span aria-hidden>⚑</span> {preset.name ?? "Instructions"}
    </div>
  );
}
