import { createHash } from "node:crypto";
import { FOLDER_COLORS, isHexColor } from "../shared/helpers.js";
import type { FolderColorView } from "../shared/ipc.js";
import { isUnder, pathKey, swapPrefix } from "./folders.js";
import { readJson, writeJson } from "./store.js";

// Tab colours, one per project folder, kept in folder-colors.json in the app's data folder, which
// updates leave alone. It's a file of its own rather than part of prefs.json, so nothing that
// rewrites the prefs (an older Duet, say) can drop them. They belong to folders, not chats: a chat
// opened in the folder later, or after a restart, shows its colour, and when Duet renames or
// moves a folder its colour goes along.

const NONE = "none";
const SAVE_DEBOUNCE_MS = 500;

/** Entries of a saved map that look right, keyed the way lookups are. */
function cleanMap(raw: unknown, allowNone: boolean): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw || typeof raw !== "object") return out;
  for (const [folder, color] of Object.entries(raw)) {
    if (isHexColor(color)) out.set(pathKey(folder), color.toLowerCase());
    else if (allowNone && color === NONE) out.set(pathKey(folder), NONE);
  }
  return out;
}

export class FolderColors {
  /** Colours picked for folders, or "none": no colour even while automatic colours are on. */
  private readonly picked: Map<string, string>;
  /** Automatic colours, kept once given so a folder has the same one whenever it's open. */
  private readonly auto: Map<string, string>;
  private saveTimer?: NodeJS.Timeout;
  private dirty = false;

  constructor(private readonly path: string) {
    const raw = readJson(path, {}) as { picked?: unknown; auto?: unknown } | null;
    this.picked = cleanMap(raw?.picked, true);
    this.auto = cleanMap(raw?.auto, false);
  }

  /**
   * What a folder's tabs show: the colour picked for it, else (when `automatic`) its automatic one,
   * given now if it has none yet. `open` lists the folders of the open project chats, so that a new
   * automatic colour is one they show least.
   */
  shown(folder: string, automatic: boolean, open: () => string[]): FolderColorView | undefined {
    const key = pathKey(folder);
    const picked = this.picked.get(key);
    if (picked) return picked === NONE ? undefined : { color: picked, auto: false };
    if (!automatic) return undefined;
    let color = this.auto.get(key);
    if (!color) {
      color = this.freshColor(key, open().map(pathKey));
      this.auto.set(key, color);
      this.saveSoon();
    }
    return { color, auto: true };
  }

  /**
   * Picks a folder's colour ("none" for none), or with null goes back to the default. Saved at
   * once; if that fails it throws and nothing changes.
   */
  pick(folder: string, color: string | null): void {
    const key = pathKey(folder);
    const before = this.picked.get(key);
    if (color === null) this.picked.delete(key);
    else this.picked.set(key, color.toLowerCase());
    try {
      this.write();
    } catch (err) {
      if (before === undefined) this.picked.delete(key);
      else this.picked.set(key, before);
      throw err;
    }
  }

  /** Duet moved folder `from` to `to` (renamed it, or found it somewhere else): its colours, and those of folders inside it, go along. */
  moveFolder(from: string, to: string): void {
    let moved = false;
    for (const map of [this.picked, this.auto]) {
      const inside = [...map].filter(([key]) => isUnder(key, from));
      for (const [key] of inside) map.delete(key);
      for (const [key, color] of inside) map.set(pathKey(swapPrefix(key, from, to)), color);
      moved ||= inside.length > 0;
    }
    if (moved) this.saveSoon();
  }

  /** Writes anything not yet saved (on quit). Never throws. */
  flush(): void {
    if (!this.dirty) return;
    try {
      this.write();
    } catch (err) {
      console.warn(`[colors] couldn't save ${this.path}: ${(err as Error).message}`);
    }
  }

  /** The palette colour the other open folders show least; of those, one chosen by the folder's path, so it looks random but stays put. */
  private freshColor(key: string, open: string[]): string {
    const uses = new Map(FOLDER_COLORS.map((c) => [c.color, 0]));
    for (const other of new Set(open)) {
      if (other === key) continue;
      const picked = this.picked.get(other);
      const color = picked && picked !== NONE ? picked : picked ? undefined : this.auto.get(other);
      if (color && uses.has(color)) uses.set(color, uses.get(color)! + 1);
    }
    const least = Math.min(...uses.values());
    const choices = [...uses].filter(([, n]) => n === least).map(([c]) => c);
    return choices[createHash("sha1").update(key).digest().readUInt32BE(0) % choices.length]!;
  }

  private saveSoon(): void {
    this.dirty = true;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), SAVE_DEBOUNCE_MS);
  }

  private write(): void {
    clearTimeout(this.saveTimer);
    writeJson(this.path, { picked: Object.fromEntries(this.picked), auto: Object.fromEntries(this.auto) });
    this.dirty = false;
  }
}
