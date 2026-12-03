// Word documents (.docx) as text Claude can read. A .docx is a zip; its body is
// word/document.xml. Read with Node's own zlib: no library, no Office, nothing run.
import { readFile } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";

const MAX_ZIP = 50 * 1024 * 1024;
const MAX_XML = 64 * 1024 * 1024;

/** One file out of a zip (the central directory's entry), or undefined if it isn't there. */
export function unzipEntry(zip: Buffer, name: string): Buffer | undefined {
  // The end-of-central-directory record sits in the last 64 KB (after an optional comment).
  const EOCD = 0x06054b50;
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) {
    if (zip.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip file");
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  if (at === 0xffffffff) throw new Error("zip64 files aren't supported");
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error("damaged zip directory");
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLen = zip.readUInt16LE(at + 28);
    const extraLen = zip.readUInt16LE(at + 30);
    const commentLen = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const entry = zip.toString("utf8", at + 46, at + 46 + nameLen);
    at += 46 + nameLen + extraLen + commentLen;
    if (entry !== name) continue;
    if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error("damaged zip entry");
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    if (method === 0) return data;
    if (method === 8) return inflateRawSync(data, { maxOutputLength: MAX_XML });
    throw new Error(`unsupported zip compression (${method})`);
  }
  return undefined;
}

const decode = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

/**
 * The text of a document.xml: one line per paragraph, "#" for headings, "- " for list items,
 * table rows as "cell | cell", tabs and line breaks kept. Formatting is dropped.
 */
export function documentXmlText(xml: string): string {
  const lines: string[] = [];
  let para = "";
  let prefix = "";
  let inText = false;
  // Table nesting: each open table collects rows, each row collects cells.
  const tables: { rows: string[][]; row: string[] | undefined; cellLines: string[] | undefined }[] = [];
  const emit = (line: string) => {
    const t = tables.at(-1);
    if (t?.cellLines) t.cellLines.push(line);
    else lines.push(line);
  };
  const tag = /<(\/?)(w:[A-Za-z]+)\b([^>]*?)(\/?)>|([^<]+)/g;
  for (let m = tag.exec(xml); m; m = tag.exec(xml)) {
    const [, close, name, attrs, selfClose, text] = m;
    if (text !== undefined) {
      if (inText) para += decode(text);
      continue;
    }
    switch (name) {
      case "w:t":
        inText = !close && !selfClose;
        break;
      case "w:tab":
        if (!close) para += "\t";
        break;
      case "w:br":
      case "w:cr":
        if (!close) para += "\n";
        break;
      case "w:pStyle": {
        const style = /w:val="([^"]*)"/.exec(attrs ?? "")?.[1] ?? "";
        const level = /^(?:Heading|heading)\s?(\d)$/.exec(style)?.[1];
        if (level) prefix = `${"#".repeat(Math.min(6, Number(level)))} `;
        else if (/^Title$/i.test(style)) prefix = "# ";
        else if (/List/i.test(style) && !prefix) prefix = "- ";
        break;
      }
      case "w:numPr":
        if (!close && !prefix) prefix = "- ";
        break;
      case "w:p":
        if (close) {
          const line = para.trim() ? prefix + para.replace(/\s+$/, "") : "";
          emit(line);
          para = "";
          prefix = "";
        } else if (selfClose) emit("");
        break;
      case "w:tbl":
        if (!close) tables.push({ rows: [], row: undefined, cellLines: undefined });
        else {
          const t = tables.pop();
          if (t) {
            const rows = t.rows.map((r) => `| ${r.join(" | ")} |`);
            if (rows.length > 1) rows.splice(1, 0, `|${" --- |".repeat(t.rows[0]!.length)}`);
            emit("");
            for (const r of rows) emit(r);
            emit("");
          }
        }
        break;
      case "w:tr": {
        const t = tables.at(-1);
        if (!t) break;
        if (!close) t.row = [];
        else if (t.row) (t.rows.push(t.row), (t.row = undefined));
        break;
      }
      case "w:tc": {
        const t = tables.at(-1);
        if (!t) break;
        if (!close) t.cellLines = [];
        else if (t.cellLines) {
          t.row?.push(t.cellLines.filter(Boolean).join(" ").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim());
          t.cellLines = undefined;
        }
        break;
      }
    }
  }
  // At most one blank line in a row; none at either end.
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** A Word document's text, or throws saying why it can't be read. */
export async function docxText(path: string): Promise<string> {
  const zip = await readFile(path);
  if (!zip.length) throw new Error("this file is empty");
  if (zip.length > MAX_ZIP) throw new Error("Word documents over 50 MB aren't read");
  if (zip.length < 22 || zip.readUInt32LE(0) !== 0x04034b50) throw new Error("this isn't a .docx (Word 2007 or later) file");
  let xml: Buffer | undefined;
  try {
    xml = unzipEntry(zip, "word/document.xml");
  } catch (err) {
    // A cut-off download or a broken zip reads past its end: say so plainly.
    throw err instanceof RangeError ? new Error("this file is damaged or incomplete") : err;
  }
  if (!xml) throw new Error("no document body in this file");
  return documentXmlText(xml.toString("utf8"));
}
