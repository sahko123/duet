import { useMemo, useSyncExternalStore } from "react";
import type { AttachmentView } from "../../shared/ipc";

// What you've typed (and attached) but not sent, per chat. This store is the one place it
// lives: the composer only shows its own chat's draft and writes to it by chat id. So
// anything that finishes after you've switched tabs (a paste still being staged, an Edit
// coming back) lands in the chat it was meant for, never in whichever one is open now.
// The text (and the chat's preset) is also kept in localStorage so it survives a restart; staged files live in the
// main process only until it quits, so those don't.

export interface Draft {
  text: string;
  attachments: AttachmentView[];
  /** Instructions to send ahead of the message: with every message, or just the next one. */
  preset?: DraftPreset;
}

export interface DraftPreset {
  /** The saved preset it came from, if any. */
  name?: string;
  text: string;
  every: boolean;
}

const STORAGE_KEY = "duet.drafts";
const SAVE_DELAY_MS = 300;
const EMPTY: Draft = Object.freeze({ text: "", attachments: [] }) as Draft;

const drafts = new Map<string, Draft>(readSaved());
const listeners = new Set<() => void>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;
/** The chats with a draft, as a stable string, so tab markers re-render only when that set changes. */
let withDraft = idsKey();

function readSaved(): [string, Draft][] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as unknown;
    if (!raw || typeof raw !== "object") return [];
    return Object.entries(raw).flatMap(([id, v]): [string, Draft][] => {
      // Older saves are the text alone.
      if (typeof v === "string") return v.trim() ? [[id, { text: v, attachments: [] }]] : [];
      const { text, preset } = (v ?? {}) as { text?: unknown; preset?: Partial<DraftPreset> };
      const p = preset && typeof preset.text === "string" ? { text: preset.text, every: preset.every !== false, ...(typeof preset.name === "string" ? { name: preset.name } : {}) } : undefined;
      const d: Draft = { text: typeof text === "string" ? text : "", attachments: [], ...(p ? { preset: p } : {}) };
      return d.text.trim() || p ? [[id, d]] : [];
    });
  } catch {
    return [];
  }
}

function save() {
  saveTimer = undefined;
  try {
    const texts = Object.fromEntries([...drafts].flatMap(([id, d]) => (d.text.trim() || d.preset ? [[id, d.preset ? { text: d.text, preset: d.preset } : d.text]] : [])));
    if (Object.keys(texts).length) localStorage.setItem(STORAGE_KEY, JSON.stringify(texts));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // storage unavailable or full: drafts still last until the app closes
  }
}

// Function declarations, not consts: `withDraft` above calls idsKey() while the module is
// still loading, and a const arrow here wouldn't exist yet once any draft has been saved.
function hasContent(d: Draft): boolean {
  return !!d.text || d.attachments.length > 0 || !!d.preset;
}

function counts(d: Draft): boolean {
  return !!d.text.trim() || d.attachments.length > 0;
}

function idsKey(): string {
  return [...drafts].flatMap(([id, d]) => (counts(d) ? [id] : [])).sort().join("\n");
}

function changed() {
  saveTimer ??= setTimeout(save, SAVE_DELAY_MS);
  withDraft = idsKey();
  for (const l of listeners) l();
}

export function getDraft(chatId: string): Draft {
  return drafts.get(chatId) ?? EMPTY;
}

/** Changes one chat's draft, whether or not that chat is the one on screen. */
export function updateDraft(chatId: string, change: (d: Draft) => Draft): void {
  const prev = getDraft(chatId);
  const next = change(prev);
  if (next.text === prev.text && next.attachments === prev.attachments && next.preset === prev.preset) return;
  if (hasContent(next)) drafts.set(chatId, next);
  else drafts.delete(chatId);
  changed();
}

/** Files staged for a chat, added to its draft (wherever you are by the time they're ready). */
export function addDraftAttachments(chatId: string, added: AttachmentView[]): void {
  if (added.length) updateDraft(chatId, (d) => ({ ...d, attachments: [...d.attachments, ...added] }));
}

/** Forgets drafts of chats that are no longer open (closed here, or before a restart). */
export function pruneDrafts(openChatIds: Iterable<string>): void {
  const open = new Set(openChatIds);
  let any = false;
  for (const id of drafts.keys()) if (!open.has(id)) (drafts.delete(id), (any = true));
  if (any) changed();
}

/** Flushes a pending save right away (the window is closing). */
export function saveDraftsNow(): void {
  if (saveTimer) clearTimeout(saveTimer);
  save();
}

const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

/** One chat's draft, kept current. */
export function useDraft(chatId: string): Draft {
  return useSyncExternalStore(subscribe, () => getDraft(chatId));
}

/** The ids of chats holding an unsent message; re-renders only when that set changes. */
export function useDraftIds(): Set<string> {
  const key = useSyncExternalStore(subscribe, () => withDraft);
  return useMemo(() => new Set(key ? key.split("\n") : []), [key]);
}
