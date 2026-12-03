import { useSyncExternalStore } from "react";

// Saved presets: named standing instructions to send ahead of a message, picked from the
// dropdown beside the message box. Shared by both accounts and every chat; kept in this
// window's storage, like the other viewer preferences.

export interface Preset {
  name: string;
  text: string;
}

const STORAGE_KEY = "duet.presets";
/** The first time: the one that started this, so the dropdown isn't empty. */
const STARTER: Preset[] = [
  { name: "CodeCruncher", text: "Use CodeCruncher (cc) for code navigation: outline, show and grep before reading whole files." },
];

const listeners = new Set<() => void>();
let presets: Preset[] = read();

function read(): Preset[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return STARTER;
    const list = JSON.parse(raw) as unknown;
    return Array.isArray(list) ? list.filter((p): p is Preset => !!p && typeof p.name === "string" && typeof p.text === "string") : STARTER;
  } catch {
    return STARTER;
  }
}

function write(next: Preset[]) {
  presets = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // storage unavailable: they last until the window closes
  }
  for (const l of listeners) l();
}

/** Saves under `name`, replacing one of that name (in any case); kept in name order. */
export function savePreset(name: string, text: string): void {
  const n = name.trim();
  if (!n) return;
  const rest = presets.filter((p) => p.name.toLowerCase() !== n.toLowerCase());
  write([...rest, { name: n, text }].sort((a, b) => a.name.localeCompare(b.name)));
}

export function deletePreset(name: string): void {
  write(presets.filter((p) => p.name !== name));
}

const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
export function usePresets(): Preset[] {
  return useSyncExternalStore(subscribe, () => presets);
}
