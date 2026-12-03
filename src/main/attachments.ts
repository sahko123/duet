import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeImage } from "electron";
import type { UserContent } from "../core/inputQueue.js";
import { docxText } from "./docx.js";
import type { AttachmentKind, AttachmentView, ChatKind, PresetUse, StageResult } from "../shared/ipc.js";
import { parsePreset, presetBlock } from "./presets.js";

const MB = 1024 * 1024;
/** The API takes images up to 5 MB once base64-encoded; stay under it. */
const MAX_IMAGE_BYTES = 3.7 * MB;
/** Images are scaled down to this long edge before sending (Claude sees no more detail above it). */
const MAX_IMAGE_EDGE = 2000;
/** Images bigger than this aren't read at all. */
const MAX_IMAGE_INPUT = 40 * MB;
/** PDFs go as documents: 32 MB per request once base64-encoded. */
const MAX_PDF_BYTES = 20 * MB;
/** Text files are put in the message whole up to this size; larger ones go by path. */
const MAX_INLINE_TEXT = 256 * 1024;
/** A Word document's text beyond this is cut (about 100 pages). */
const MAX_DOC_TEXT = 400_000;
/** What one message may carry, roughly, before base64. */
const MAX_MESSAGE_BYTES = 22 * MB;
/** Pasted data has no file behind it; this much is accepted and saved. */
export const MAX_PASTE_BYTES = 40 * MB;
const THUMB_EDGE = 360;
const PREVIEW_EDGE = 1600;
const MAX_FILES = 20;

export const RASTER = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".gif", "image/gif"], [".webp", "image/webp"], [".bmp", "image/bmp"],
]);
/** Images Duet shows: the raster ones plus SVG (drawn as an <img>, so its scripts never run). */
export const IMAGE_EXTS = new Set([...RASTER.keys(), ".svg"]);
const TEXT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".log", ".xml", ".html", ".htm",
  ".css", ".scss", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".rb", ".go", ".rs", ".java", ".kt", ".c", ".h", ".cpp", ".hpp", ".cs",
  ".php", ".sh", ".bash", ".ps1", ".bat", ".cmd", ".sql", ".r", ".swift", ".lua", ".pl", ".vue", ".svelte", ".env", ".gitignore", ".svg",
]);

export interface Staged {
  id: string;
  chatId: string;
  name: string;
  kind: AttachmentKind;
  path: string;
  size: number;
  /** Raster images Claude can be sent as images (others, like BMP, are converted). */
  mediaType?: string;
  isDir?: boolean;
}

const fmtSize = (n: number) => (n >= MB ? `${(n / MB).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const unescapeAttr = (s: string) => s.replace(/&lt;/g, "<").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");

/** Reads the first bytes, to tell images, PDFs and text apart when the extension doesn't. */
async function sniff(path: string): Promise<Buffer> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export function sniffType(head: Buffer): { kind: AttachmentKind; mediaType?: string } | undefined {
  const starts = (...bytes: number[]) => bytes.every((b, i) => head[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return { kind: "image", mediaType: "image/png" };
  if (starts(0xff, 0xd8, 0xff)) return { kind: "image", mediaType: "image/jpeg" };
  if (starts(0x47, 0x49, 0x46, 0x38)) return { kind: "image", mediaType: "image/gif" };
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return { kind: "image", mediaType: "image/webp" };
  if (starts(0x42, 0x4d)) return { kind: "image", mediaType: "image/bmp" };
  if (head.subarray(0, 5).toString("latin1") === "%PDF-") return { kind: "pdf" };
  return undefined;
}

/** Text if it has no NUL bytes and decodes as UTF-8 without many replacement characters. */
function looksLikeText(head: Buffer): boolean {
  if (head.includes(0)) return false;
  const text = head.toString("utf8");
  const bad = (text.match(/�/g) ?? []).length;
  return bad <= Math.max(1, text.length / 200);
}

/** A data: URL for showing an image, scaled down to `edge`; undefined if it can't be shown. */
export async function imagePreview(path: string, edge = PREVIEW_EDGE, maxBytes = MAX_IMAGE_INPUT): Promise<string | undefined> {
  const ext = extname(path).toLowerCase();
  try {
    const size = (await stat(path)).size;
    if (size > maxBytes) return undefined;
    if (ext === ".svg") {
      if (size > 4 * MB) return undefined;
      return `data:image/svg+xml;base64,${(await readFile(path)).toString("base64")}`;
    }
    const buf = await readFile(path);
    const img = nativeImage.createFromBuffer(buf);
    if (!img.isEmpty()) {
      const { width, height } = img.getSize();
      const scaled = Math.max(width, height) > edge ? img.resize(width >= height ? { width: edge, quality: "good" } : { height: edge, quality: "good" }) : img;
      return scaled.toDataURL();
    }
    // nativeImage can't decode it (GIF, WebP): the browser can, if it's small enough.
    const type = RASTER.get(ext) ?? sniffType(buf)?.mediaType;
    return type && size <= 8 * MB ? `data:${type};base64,${buf.toString("base64")}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Files staged in composers and the files Duet has shown, which are the only ones the
 * renderer may ask to open. One per app.
 */
export class Attachments {
  private readonly staged = new Map<string, Staged>();
  /** Paths the renderer has been shown and may open or reveal. */
  private readonly shown = new Set<string>();

  constructor(private readonly pasteDir: string) {}

  /** Marks a path as one the renderer may open or reveal. */
  allow(path: string): void {
    this.shown.add(resolve(path).toLowerCase());
  }

  isAllowed(path: string): boolean {
    return this.shown.has(resolve(path).toLowerCase());
  }

  async stageFiles(chatId: string, kind: ChatKind, paths: string[]): Promise<StageResult> {
    const result: StageResult = { attachments: [], errors: [] };
    for (const p of paths.slice(0, MAX_FILES)) {
      try {
        const staged = await this.stagePath(chatId, kind, p);
        result.attachments.push(await this.viewOf(staged));
      } catch (err) {
        result.errors.push(`${basename(p)}: ${(err as Error).message}`);
      }
    }
    if (paths.length > MAX_FILES) result.errors.push(`Only ${MAX_FILES} files can be attached at once.`);
    return result;
  }

  /** Saves pasted data (a screenshot, say) under Duet's folder, then stages that file. */
  async stageData(chatId: string, kind: ChatKind, name: string, mediaType: string, data: Buffer): Promise<StageResult> {
    if (data.length > MAX_PASTE_BYTES) return { attachments: [], errors: [`${name}: pasted data over ${fmtSize(MAX_PASTE_BYTES)}`] };
    const dir = join(this.pasteDir, chatId);
    mkdirSync(dir, { recursive: true });
    const ext = extname(name) || ([...RASTER].find(([, t]) => t === mediaType)?.[0] ?? (mediaType === "application/pdf" ? ".pdf" : mediaType.startsWith("text/") ? ".txt" : ""));
    const safe = (basename(name, extname(name)) || "pasted").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 80);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const path = join(dir, `${safe}-${stamp}${ext}`);
    await writeFile(path, data);
    const result = await this.stageFiles(chatId, kind, [path]);
    if (!result.attachments.length) {
      // Refused: keep nothing on disk, and name the file as the user knows it.
      await rm(path, { force: true });
      return { attachments: [], errors: result.errors.map((e) => e.replace(basename(path), name)) };
    }
    const view = result.attachments[0]!;
    view.name = name;
    const staged = this.staged.get(view.id);
    if (staged) staged.name = name; // what Claude is told, too
    return result;
  }

  unstage(ids: string[]): void {
    for (const id of ids) this.staged.delete(id);
  }

  /** Looks up staged attachments for a send; throws if any is unknown or belongs to another chat. */
  take(chatId: string, ids: string[]): Staged[] {
    const out = ids.map((id) => {
      const s = this.staged.get(id);
      if (!s || s.chatId !== chatId) throw new Error("An attachment is no longer available; attach it again.");
      return s;
    });
    return out;
  }

  /** Drops attachments once their message is sent. */
  done(items: Staged[]): void {
    for (const s of items) this.staged.delete(s.id);
  }

  /**
   * The message Claude gets: the user's text, then each attachment as an image, a PDF
   * document, the text of the file, or (for other files, in project chats) its path.
   */
  async buildContent(text: string, items: Staged[], chatKind: ChatKind, preset?: PresetUse): Promise<UserContent> {
    if (!items.length && !preset) return text;
    const blocks: Exclude<UserContent, string> = [];
    if (preset) blocks.push({ type: "text", text: presetBlock(preset) });
    if (text.trim()) blocks.push({ type: "text", text });
    let total = 0;
    const budget = (n: number, name: string) => {
      total += n;
      if (total > MAX_MESSAGE_BYTES) throw new Error(`${name}: the attachments come to more than one message can carry (${fmtSize(MAX_MESSAGE_BYTES)})`);
    };
    for (const s of items) {
      if (!existsSync(s.path)) throw new Error(`${s.name}: the file is gone`);
      if (s.kind === "image") {
        const { data, mediaType } = await imageForClaude(s.path, s.mediaType);
        budget(data.length, s.name);
        blocks.push({ type: "image", source: { type: "base64", media_type: mediaType, data: data.toString("base64") } });
        // In a project chat Claude may want the file itself too (to copy it, edit it, …).
        if (chatKind === "code") blocks.push({ type: "text", text: `<attached-file name="${escapeAttr(s.name)}" path="${escapeAttr(s.path)}" kind="image" />` });
      } else if (s.kind === "pdf") {
        const data = await readFile(s.path);
        budget(data.length, s.name);
        blocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: data.toString("base64") }, title: s.name });
        if (chatKind === "code") blocks.push({ type: "text", text: `<attached-file name="${escapeAttr(s.name)}" path="${escapeAttr(s.path)}" kind="pdf" />` });
      } else if (s.kind === "doc") {
        // A Word document: its text (formatting dropped); in a project chat its path too, for editing.
        let text = await docxText(s.path);
        if (text.length > MAX_DOC_TEXT) text = `${text.slice(0, MAX_DOC_TEXT)}\n\n[… the rest of the document, ${fmtSize(text.length - MAX_DOC_TEXT)} of text, is not included]`;
        text = text.replace(/<\/attached-file>/g, "<\\/attached-file>");
        budget(text.length, s.name);
        const where = chatKind === "code" ? ` path="${escapeAttr(s.path)}"` : "";
        blocks.push({ type: "text", text: `<attached-file name="${escapeAttr(s.name)}"${where} kind="docx">\n${text}\n</attached-file>` });
      } else if (s.kind === "text") {
        const content = (await readFile(s.path, "utf8")).replace(/<\/attached-file>/g, "<\\/attached-file>");
        budget(content.length, s.name);
        const where = chatKind === "code" ? ` path="${escapeAttr(s.path)}"` : "";
        blocks.push({ type: "text", text: `<attached-file name="${escapeAttr(s.name)}"${where}>\n${content}\n</attached-file>` });
      } else {
        // Too big to inline, or binary: a project chat's Claude reads it with its tools.
        const what = s.isDir ? "a folder" : `${fmtSize(s.size)}, not included in the message; read it from its path if you need it`;
        blocks.push({ type: "text", text: `<attached-file name="${escapeAttr(s.name)}" path="${escapeAttr(s.path)}" kind="${s.isDir ? "folder" : "file"}">(${what})</attached-file>` });
      }
    }
    return blocks;
  }

  private async stagePath(chatId: string, chatKind: ChatKind, raw: string): Promise<Staged> {
    if (typeof raw !== "string" || !isAbsolute(raw)) throw new Error("not a file path");
    const path = resolve(raw);
    const st = statSync(path);
    const name = basename(path);
    const base = { id: randomUUID(), chatId, name, path, size: st.size };
    let staged: Staged;
    if (st.isDirectory()) {
      if (chatKind === "chat") throw new Error("folders can only be attached in project chats");
      staged = { ...base, kind: "file", isDir: true };
    } else if (!st.isFile()) {
      throw new Error("not a regular file");
    } else {
      const ext = extname(path).toLowerCase();
      const head = await sniff(path);
      const sniffed = sniffType(head);
      if (sniffed?.kind === "image" || (RASTER.has(ext) && !sniffed)) {
        if (st.size > MAX_IMAGE_INPUT) throw new Error(`images over ${fmtSize(MAX_IMAGE_INPUT)} aren't sent`);
        staged = { ...base, kind: "image", mediaType: sniffed?.mediaType ?? RASTER.get(ext) };
      } else if (sniffed?.kind === "pdf") {
        if (st.size > MAX_PDF_BYTES) {
          if (chatKind === "chat") throw new Error(`PDFs over ${fmtSize(MAX_PDF_BYTES)} can't be sent in a plain chat`);
          staged = { ...base, kind: "file" };
        } else staged = { ...base, kind: "pdf" };
      } else if (ext === ".docx" || ext === ".docm") {
        // Read it now, so a file that isn't really a Word document says so when attached.
        try {
          if (!(await docxText(path)).trim()) throw new Error("this Word document has no text in it");
          staged = { ...base, kind: "doc" };
        } catch (err) {
          if (chatKind === "chat") throw err;
          staged = { ...base, kind: "file" }; // Claude can still open it with its tools
        }
      } else if (ext === ".doc" && chatKind === "chat") {
        throw new Error("old Word .doc files can't be read; save it as .docx or PDF");
      } else if ((TEXT_EXTS.has(ext) || looksLikeText(head)) && st.size <= MAX_INLINE_TEXT) {
        staged = { ...base, kind: "text" };
      } else if (chatKind === "chat") {
        throw new Error(
          looksLikeText(head) ? `text files over ${fmtSize(MAX_INLINE_TEXT)} can't be sent in a plain chat` : "plain chats take images, PDFs, Word documents and text files; attach this in a project chat",
        );
      } else {
        staged = { ...base, kind: "file" };
      }
    }
    this.staged.set(staged.id, staged);
    this.allow(staged.path);
    return staged;
  }

  async viewOf(s: Staged): Promise<AttachmentView> {
    const thumb = s.kind === "image" || extname(s.path).toLowerCase() === ".svg" ? await imagePreview(s.path, THUMB_EDGE) : undefined;
    return { id: s.id, name: s.name, kind: s.kind, size: s.isDir ? undefined : s.size, path: s.path, thumb };
  }

  /**
   * A sent message taken apart for editing: its typed text, and its attachments staged
   * again (from the file if it's still there, else from what the message carried).
   */
  async restage(chatId: string, kind: ChatKind, content: unknown): Promise<{ text: string; attachments: AttachmentView[]; preset?: PresetUse }> {
    if (typeof content === "string") return { text: content, attachments: [] };
    if (!Array.isArray(content)) return { text: "", attachments: [] };
    let preset: PresetUse | undefined;
    const texts: string[] = [];
    const out: AttachmentView[] = [];
    const add = (r: StageResult) => out.push(...r.attachments);
    type Block = { type?: string; text?: string; title?: string; source?: { type?: string; media_type?: string; data?: string } };
    const blocks = content as Block[];
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      if (b.type === "text" && typeof b.text === "string") {
        // The preset it went with comes back as the preset, not as part of your words.
        const p = parsePreset(b.text);
        if (p) {
          preset = p;
          continue;
        }
        const m = /^<attached-file name="([^"]*)"(?: path="([^"]*)")?(?: kind="([a-z]+)")?\s*(\/>|>)/.exec(b.text);
        if (!m) {
          texts.push(b.text);
          continue;
        }
        const name = unescapeAttr(m[1]!);
        const path = m[2] ? unescapeAttr(m[2]) : undefined;
        if (m[3] === "image" || m[3] === "pdf") continue; // the path line of the block before it
        if (path && existsSync(path)) add(await this.stageFiles(chatId, kind, [path]));
        else if (m[4] === ">" && (!m[3] || m[3] === "docx")) {
          // The file is gone: its text, as the message had it (a Word document's, as a .txt).
          const body = b.text.slice(m[0].length).replace(/^\n/, "").replace(/\n<\/attached-file>\s*$/, "").replace(/<\\\/attached-file>/g, "</attached-file>");
          add(await this.stageData(chatId, kind, m[3] === "docx" ? `${name}.txt` : name, "text/plain", Buffer.from(body, "utf8")));
        }
      } else if ((b.type === "image" || b.type === "document") && b.source?.type === "base64" && typeof b.source.data === "string") {
        // A project chat's message names the file right after the block: prefer the file itself.
        const next = blocks[i + 1];
        const pathLine = next?.type === "text" ? /^<attached-file name="([^"]*)" path="([^"]*)" kind="(image|pdf)"/.exec(next.text ?? "") : null;
        const onDisk = pathLine ? unescapeAttr(pathLine[2]!) : undefined;
        if (onDisk && existsSync(onDisk)) {
          add(await this.stageFiles(chatId, kind, [onDisk]));
        } else {
          const mediaType = b.type === "document" ? "application/pdf" : (b.source.media_type ?? "image/png");
          const name = pathLine ? unescapeAttr(pathLine[1]!) : b.type === "document" ? (b.title ?? "document.pdf") : `image${[...RASTER].find(([, t]) => t === mediaType)?.[0] ?? ".png"}`;
          add(await this.stageData(chatId, kind, name, mediaType, Buffer.from(b.source.data, "base64")));
        }
      }
    }
    return { text: texts.join("\n\n"), attachments: out, preset };
  }

  /** A local image a reply refers to, as a data: URL and the file it is; relative paths are taken from `cwd`. */
  async loadImage(src: string, cwd: string): Promise<{ url: string; path: string } | null> {
    let path: string;
    try {
      path = src.startsWith("file:") ? fileURLToPath(src) : resolve(cwd, decodeURI(src));
    } catch {
      return null;
    }
    if (!IMAGE_EXTS.has(extname(path).toLowerCase()) || !existsSync(path)) return null;
    const url = await imagePreview(path);
    if (!url) return null;
    this.allow(path);
    return { url, path };
  }
}

/** The image as Claude gets it: under the size limit and long edge, converted if need be. */
async function imageForClaude(path: string, mediaType: string | undefined): Promise<{ data: Buffer; mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp" }> {
  const buf = await readFile(path);
  const img = nativeImage.createFromBuffer(buf);
  const passThrough = mediaType === "image/png" || mediaType === "image/jpeg" || mediaType === "image/gif" || mediaType === "image/webp";
  if (img.isEmpty()) {
    // Not decodable here (GIF, WebP): send as is when it fits.
    if (passThrough && buf.length <= MAX_IMAGE_BYTES) return { data: buf, mediaType };
    throw new Error("this image is too large, or in a format that can't be sent");
  }
  const { width, height } = img.getSize();
  const tooBig = Math.max(width, height) > MAX_IMAGE_EDGE;
  if (passThrough && !tooBig && buf.length <= MAX_IMAGE_BYTES) return { data: buf, mediaType };
  const scaled = tooBig ? img.resize(width >= height ? { width: MAX_IMAGE_EDGE, quality: "best" } : { height: MAX_IMAGE_EDGE, quality: "best" }) : img;
  // PNG keeps transparency and sharp edges (screenshots); JPEG when PNG would be too big.
  const png = scaled.toPNG();
  if (png.length <= MAX_IMAGE_BYTES) return { data: png, mediaType: "image/png" };
  for (const quality of [85, 70, 55]) {
    const jpeg = scaled.toJPEG(quality);
    if (jpeg.length <= MAX_IMAGE_BYTES) return { data: jpeg, mediaType: "image/jpeg" };
  }
  throw new Error("this image is too large to send even scaled down");
}
