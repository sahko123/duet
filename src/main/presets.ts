// A preset: standing instructions sent ahead of a message ("Use CodeCruncher…"), as their own
// block so Claude reads them as instructions and Duet can tell them from what you typed when
// it reads a conversation back (history, search, export, Edit). No Electron here, so scripts/
// can check the format.
import type { PresetUse } from "../shared/ipc.js";

const TAG = "preset-instructions";
const MAX_TEXT = 20_000;
const MAX_NAME = 100;

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const unescapeAttr = (s: string) => s.replace(/&lt;/g, "<").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");

/** The block sent ahead of the message. */
export function presetBlock(p: PresetUse): string {
  const name = p.name ? ` name="${escapeAttr(p.name)}"` : "";
  const body = p.text.trim().replace(new RegExp(`</${TAG}>`, "g"), `<\\/${TAG}>`);
  return `<${TAG}${name}>\n${body}\n</${TAG}>`;
}

/** The preset in a block of a sent message, if that block is one. */
export function parsePreset(text: string): PresetUse | undefined {
  const m = new RegExp(`^<${TAG}(?: name="([^"]*)")?>\\n([\\s\\S]*)\\n</${TAG}>\\s*$`).exec(text);
  if (!m) return undefined;
  const body = m[2]!.replace(new RegExp(`<\\\\/${TAG}>`, "g"), `</${TAG}>`);
  return m[1] !== undefined ? { name: unescapeAttr(m[1]), text: body } : { text: body };
}

/** A preset from the renderer, checked; undefined when there's none (or it's blank). */
export function cleanPreset(raw: unknown): PresetUse | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") return null;
  const { name, text } = raw as { name?: unknown; text?: unknown };
  if (typeof text !== "string" || (name !== undefined && typeof name !== "string")) return null;
  if (!text.trim()) return undefined;
  if (text.length > MAX_TEXT || (name ?? "").length > MAX_NAME) return null;
  return name?.trim() ? { name: name.trim(), text } : { text };
}
