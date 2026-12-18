import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "../core/atomicFile.js";
import type { ChatKind, ContextView, Defaults, Mode, ProfileId, Settings } from "../shared/ipc.js";

// The app's own small state in its userData folder. No secrets, no Claude config paths.

export const DEFAULT_SETTINGS: Settings = { allowBypass: false, idleCloseMinutes: 30, maxLiveChats: 6, remoteImages: true, autoFolderColors: false };

const SAVE_DEBOUNCE_MS = 500;
const SAVE_RETRY_MS = 5_000;

export interface Prefs {
  profileDefaults: Partial<Record<ProfileId, Partial<Defaults>>>;
  settings: Settings;
}

export interface SavedChat {
  chatId: string;
  profileId: ProfileId;
  kind?: ChatKind; // missing in chats saved before plain chats existed: those are code chats
  project?: string;
  /** The folder whose colour the tab shows (see ChatRecord.home); missing in chats saved before tab colours. */
  home?: string;
  sessionId?: string;
  cwd: string;
  title: string;
  model?: string;
  effort?: string;
  permissionMode: Mode;
  fastMode: boolean;
  preview: string;
  lastActive: number;
  /** The context size last measured, shown until the chat is measured again. */
  context?: ContextView;
  /** A folder the chat made that it may want to move to (see ChatView.folderHint). */
  folderHint?: string;
  /** The chat was moved to another folder and Claude hasn't been told yet: it is, with the next message. */
  moved?: { from: string; to: string };
}

/**
 * A missing file gives the fallback. A file that can't be parsed does too, but is first copied
 * aside (<name>.corrupt-<time>), because the next save would overwrite it.
 */
export function readJson(path: string, fallback: unknown): unknown {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    const aside = `${path}.corrupt-${Date.now()}`;
    try {
      copyFileSync(path, aside);
      console.warn(`[store] ${path} couldn't be read (${(err as Error).message}); kept a copy at ${aside}`);
    } catch {
      console.warn(`[store] ${path} couldn't be read (${(err as Error).message})`);
    }
    return fallback;
  }
}

export const writeJson = (path: string, data: unknown) => writeFileAtomicSync(path, JSON.stringify(data, null, 2));

const num = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) && v >= min ? Math.min(max, Math.round(v)) : fallback;

/** A prefs.json settings block, with anything hand-edited out of range replaced by the default. */
function cleanSettings(raw: unknown): Settings {
  const s = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof Settings, unknown>>;
  return {
    allowBypass: s.allowBypass === true,
    idleCloseMinutes: num(s.idleCloseMinutes, 0, 24 * 60, DEFAULT_SETTINGS.idleCloseMinutes),
    maxLiveChats: num(s.maxLiveChats, 1, 20, DEFAULT_SETTINGS.maxLiveChats),
    remoteImages: s.remoteImages !== false,
    autoFolderColors: s.autoFolderColors === true, // missing in prefs saved before tab colours: off
  };
}

export class Store {
  private readonly prefsPath: string;
  private readonly chatsPath: string;
  private saveTimer?: NodeJS.Timeout;
  prefs: Prefs;

  constructor(dir: string) {
    this.prefsPath = join(dir, "prefs.json");
    this.chatsPath = join(dir, "open-chats.json");
    const raw = readJson(this.prefsPath, {}) as Partial<Prefs> | null;
    const defaults = raw?.profileDefaults;
    this.prefs = {
      profileDefaults: defaults && typeof defaults === "object" ? defaults : {},
      settings: cleanSettings(raw?.settings),
    };
  }

  /** Throws if the file can't be written; callers report that. */
  savePrefs(): void {
    writeJson(this.prefsPath, this.prefs);
  }

  /** Whatever open-chats.json holds; ChatRegistry.restore checks each entry. */
  loadChats(): unknown {
    return readJson(this.chatsPath, []);
  }

  /** Debounced: chats change state many times a minute. A failed write is retried later. */
  saveChats(get: () => SavedChat[]): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        writeJson(this.chatsPath, get());
      } catch (err) {
        console.warn(`[store] couldn't save open chats, retrying: ${(err as Error).message}`);
        this.saveTimer = setTimeout(() => this.saveChats(get), SAVE_RETRY_MS);
      }
    }, SAVE_DEBOUNCE_MS);
  }

  /** On quit. Never throws: failing to save mustn't stop the app from closing. */
  saveChatsNow(chats: SavedChat[]): void {
    clearTimeout(this.saveTimer);
    try {
      writeJson(this.chatsPath, chats);
    } catch (err) {
      console.error(`[store] couldn't save open chats on quit: ${(err as Error).message}`);
    }
  }
}
