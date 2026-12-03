// Checks Duet's Word reader without a model: a built .docx must come out as the expected
// text, and real .docx files under Documents must read without errors (only counts and
// error messages are printed, never their contents).
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { docxText } from "../src/main/docx.js";
import { wordDocx } from "../src/main/testFiles.js";
import { check, info } from "./common.js";

const fixture = join(tmpdir(), "duet-docx-check.docx");
writeFileSync(fixture, wordDocx("PELICAN"));
const text = await docxText(fixture);
const expected = [
  "# Quarterly notes",
  "The code word is PELICAN.",
  "- First point",
  "- Second point",
  "",
  "| Name | Score |",
  "| --- | --- |",
  "| Ada | 42 |",
  "",
  "Tab\tthen\nFish & chips",
].join("\n");
check(text === expected, "a built Word document reads as headings, paragraphs, list items and a table", `got:\n${text}`);

// Real documents: whatever Word, Google Docs or LibreOffice wrote.
const found: string[] = [];
const walk = (dir: string, depth: number) => {
  if (depth > 5 || found.length >= 200) return;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const e of entries) {
    if (/^(node_modules|\.git|AppData)$/i.test(e)) continue;
    const p = join(dir, e);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(p, depth + 1);
    else if (/\.docx$/i.test(e) && !e.startsWith("~$")) found.push(p);
  }
};
for (const root of [join(homedir(), "Documents"), join(homedir(), "Downloads"), join(homedir(), "Desktop")]) walk(root, 0);
let ok = 0;
let chars = 0;
let leaks = 0;
const errors = new Map<string, number>();
for (const f of found) {
  try {
    const t = await docxText(f);
    ok++;
    chars += t.length;
    if (/<\/?w:[a-z]|&(amp|lt|gt|quot|apos);/i.test(t)) leaks++; // markup that should have been read
  } catch (err) {
    const m = (err as Error).message;
    errors.set(m, (errors.get(m) ?? 0) + 1);
  }
}
info(`real .docx files found: ${found.length}; read: ${ok} (${chars.toLocaleString()} characters in all)`);
for (const [m, n] of errors) info(`  ${n} × ${m}`);
// Broken files (empty, cut off, not really Word) may fail, but only with a plain reason.
const plain = /^(this file is empty|this file is damaged or incomplete|this isn't a \.docx|no document body|Word documents over)/;
check([...errors.keys()].every((m) => plain.test(m)), "real .docx files read, or fail with a plain reason", [...errors.keys()].join("; "));
check(leaks === 0, "no Word markup or escaped characters left in their text", `${leaks} files with leftovers`);
