import { existsSync, readdirSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";

// Folder paths on Windows: comparing, moving a project's paths from one folder to another,
// and carrying a project's Claude Code history along with it.

/** Case-insensitive, separator-agnostic, no trailing separator. */
const key = (p: string) => resolve(p).replace(/[\\/]+$/, "").toLowerCase();
/** A folder as a map key: two spellings of the same folder give the same key. */
export const pathKey = key;

export const samePath = (a: string, b: string) => key(a) === key(b);

/** `p` is `root` or somewhere inside it. */
export function isUnder(p: string, root: string): boolean {
  const k = key(p);
  const r = key(root);
  return k === r || k.startsWith(r.endsWith("\\") ? r : `${r}\\`);
}

/** `p` with its `from` prefix replaced by `to` (p must be under from). */
export function swapPrefix(p: string, from: string, to: string): string {
  const rest = resolve(p).slice(resolve(from).replace(/[\\/]+$/, "").length);
  return resolve(to) + rest;
}

/** For a path that doesn't exist: the topmost part that's gone, and the deepest one still there. */
export function findMissing(p: string): { missing: string; existingParent?: string } {
  let missing = resolve(p);
  while (dirname(missing) !== missing && !existsSync(dirname(missing))) missing = dirname(missing);
  const parent = dirname(missing);
  return { missing, existingParent: parent !== missing && existsSync(parent) ? parent : undefined };
}

/** Folders a rename or relocation must never touch: drive roots, and home or anything above it. */
export function protectedFolder(p: string): boolean {
  return parse(resolve(p)).root.toLowerCase() === key(p) + "\\" || isUnder(homedir(), p);
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Why a new folder name can't be used on Windows, if it can't. */
export function badFolderName(name: string): string | undefined {
  if (!name) return "The name is empty";
  if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) return 'A folder name can\'t contain < > : " / \\ | ? *';
  if (name === "." || name === "..") return "That name isn't allowed";
  if (/[. ]$/.test(name)) return "A folder name can't end with a dot or a space";
  if (RESERVED.test(name)) return `Windows reserves the name ${name}`;
  if (name.length > 200) return "The name is too long";
  return undefined;
}

/**
 * Rename a folder, retrying briefly: a chat's Claude Code process that was just stopped
 * may hold the folder for a moment while it exits.
 */
export async function renameFolder(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const locked = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!locked) throw err;
      if (attempt >= 12) {
        throw new Error(
          "Windows won't rename the folder because a program is using it. Close any editor, terminal or Explorer window open inside it, then try again.",
        );
      }
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

// ---- Claude Code history -----------------------------------------------------------

// Claude Code keeps each folder's sessions in <config>/projects/<encoded folder>/<session>.jsonl,
// with every line recording the folder it ran in ("cwd"). The encoding below is Claude Code's own.
const MAX_NAME = 200;

function hash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

export function projectDirName(cwd: string): string {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return name.length <= MAX_NAME ? name : `${name.slice(0, MAX_NAME)}-${hash(cwd)}`;
}

/** Every distinct "cwd" a session's lines record. */
function cwdsIn(text: string): string[] {
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    if (!line.includes('"cwd"')) continue;
    try {
      const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
      if (typeof cwd === "string") seen.add(cwd);
    } catch {
      // a torn last line: skip it
    }
  }
  return [...seen];
}

/** Rewrites the "cwd" of every line `next` gives a new folder for; everything else is left byte for byte. */
function rewriteCwds(text: string, next: (cwd: string) => string | undefined): string {
  return text
    .split("\n")
    .map((line) => {
      if (!line.includes('"cwd"')) return line;
      const cr = line.endsWith("\r") ? "\r" : "";
      try {
        const obj = JSON.parse(line) as { cwd?: unknown };
        const to = typeof obj.cwd === "string" ? next(obj.cwd) : undefined;
        if (to === undefined) return line;
        obj.cwd = to;
        return JSON.stringify(obj) + cr;
      } catch {
        return line;
      }
    })
    .join("\n");
}

/** Lines that ran anywhere under `from` follow it to `to`. */
const underFrom = (from: string, to: string) => (cwd: string) => (isUnder(cwd, from) ? swapPrefix(cwd, from, to) : undefined);

async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.duet-tmp`;
  await writeFile(tmp, text);
  await rename(tmp, path);
}

const isDir = (p: string) => stat(p).then((s) => s.isDirectory(), () => false);

/**
 * Moves one config folder's sessions that ran under `from` to where Claude Code looks for them
 * under `to`, rewriting the folder they record. A project folder's other contents (its memory)
 * go along with it. Never overwrites anything already there. Returns how many sessions moved.
 */
export async function moveHistory(configDir: string, from: string, to: string): Promise<number> {
  const root = join(configDir, "projects");
  if (!(await isDir(root))) return 0;
  const prefix = projectDirName(resolve(from)).slice(0, MAX_NAME).toLowerCase();
  let moved = 0;

  for (const name of await readdir(root)) {
    // The encoding is lossy ("a b" and "a-b" look alike), so a name only shortlists a folder;
    // the paths recorded inside each session decide.
    if (!name.toLowerCase().startsWith(prefix)) continue;
    const dir = join(root, name);
    if (!(await isDir(dir))) continue;
    let target: string | undefined;
    let foreign = false;

    for (const file of (await readdir(dir)).filter((f) => f.endsWith(".jsonl"))) {
      const src = join(dir, file);
      const text = await readFile(src, "utf8");
      const start = cwdsIn(text).find((c) => projectDirName(c).toLowerCase() === name.toLowerCase());
      if (!start || !isUnder(start, from)) {
        foreign = true;
        continue;
      }
      const destDir = join(root, projectDirName(swapPrefix(start, from, to)));
      target ??= destDir;
      const dest = join(destDir, file);
      if (samePath(src, dest)) {
        await writeAtomic(src, rewriteCwds(text, underFrom(from, to))); // only the case changed
        moved++;
        continue;
      }
      if (existsSync(dest)) continue;
      await mkdir(destDir, { recursive: true });
      await writeAtomic(dest, rewriteCwds(text, underFrom(from, to)));
      await rm(src);
      // A session's own folder (subagent transcripts, large tool results) goes with it.
      const sub = join(dir, file.slice(0, -".jsonl".length));
      const subDest = join(destDir, basename(sub));
      if ((await isDir(sub)) && !existsSync(subDest)) await rename(sub, subDest);
      moved++;
    }

    // The project's memory and anything else follows a folder whose sessions all moved, or the
    // folder itself when it had no sessions to go by.
    if (!target && !foreign && name.toLowerCase() === projectDirName(resolve(from)).toLowerCase()) {
      target = join(root, projectDirName(resolve(to)));
    }
    if (target && !foreign && !samePath(target, dir)) {
      await mkdir(target, { recursive: true });
      for (const entry of await readdir(dir)) {
        if (!existsSync(join(target, entry))) await rename(join(dir, entry), join(target, entry));
      }
      if ((await readdir(dir)).length === 0) await rmdir(dir);
    }
  }
  return moved;
}

/**
 * Moves one session from `from`'s history to `to`'s, for a single chat that now works in `to`
 * (often a folder it made inside `from`). Only lines that ran in `from` itself are rewritten:
 * `to` may be inside `from`, so paths under `from` keep meaning what they did. The project's
 * memory and its other sessions stay. False when the session has no history yet.
 */
export async function moveSession(configDir: string, sessionId: string, from: string, to: string): Promise<boolean> {
  const root = join(configDir, "projects");
  if (!(await isDir(root))) return false;
  const file = `${sessionId}.jsonl`;
  // Looked for in its folder's history first, then by its id anywhere: the folder name's
  // encoding is lossy, and Claude Code may have spelled the path differently.
  const home = join(root, projectDirName(resolve(from)));
  let srcDir = existsSync(join(home, file)) ? home : undefined;
  if (!srcDir) {
    for (const name of await readdir(root)) {
      if (existsSync(join(root, name, file))) {
        srcDir = join(root, name);
        break;
      }
    }
  }
  if (!srcDir) return false;

  const src = join(srcDir, file);
  const destDir = join(root, projectDirName(resolve(to)));
  const dest = join(destDir, file);
  const text = rewriteCwds(await readFile(src, "utf8"), (cwd) => (samePath(cwd, from) ? resolve(to) : undefined));
  if (samePath(src, dest)) {
    await writeAtomic(src, text); // the same history folder (only the case, or a look-alike name)
    return true;
  }
  if (existsSync(dest)) throw new Error(`${to} already has this conversation in its history`);
  await mkdir(destDir, { recursive: true });
  await writeAtomic(dest, text);
  await whileLocked(() => rm(src));
  // Its own folder (subagent transcripts, large tool results) goes with it.
  const sub = join(srcDir, sessionId);
  const subDest = join(destDir, sessionId);
  if ((await isDir(sub)) && !existsSync(subDest)) await whileLocked(() => rename(sub, subDest));
  return true;
}

/** Retries a file operation Windows refuses while a just-stopped Claude Code process still holds the file. */
async function whileLocked<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!(code === "EPERM" || code === "EBUSY" || code === "EACCES") || attempt >= 12) throw err;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

// ---- A chat that made a folder of its own ------------------------------------------

/** The folders directly inside `dir`, by lower-case name; undefined if it can't be read. */
export function foldersIn(dir: string): Map<string, string> | undefined {
  try {
    return new Map(readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => [e.name.toLowerCase(), e.name]));
  } catch {
    return undefined;
  }
}

/** Folders directly in `dir` now that weren't `before` (from foldersIn), leaving out hidden ones and names `skip` matches. */
export function newFoldersIn(dir: string, before: Map<string, string>, skip: RegExp): string[] {
  const now = foldersIn(dir);
  if (!now) return [];
  return [...now].filter(([key, name]) => !before.has(key) && !name.startsWith(".") && !skip.test(name)).map(([, name]) => join(dir, name));
}

/** `p` is inside a git checkout, not counting one around the home folder or a whole drive (dotfiles). */
export function inGitCheckout(p: string): boolean {
  for (let dir = resolve(p); !protectedFolder(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
    if (dirname(dir) === dir) break;
  }
  return false;
}

/**
 * Of the folders a turn made in a chat's folder, the one the chat most likely belongs in now: a
 * new repo first. In a git checkout a new folder is usually part of that project, so there
 * only a new repo counts.
 */
export function likelyProject(cwd: string, made: string[]): string | undefined {
  const repo = (p: string) => existsSync(join(p, ".git"));
  return made.find(repo) ?? (inGitCheckout(cwd) ? undefined : made[0]);
}

/** "~\..." for a path inside the user's home folder, as profiles.json writes it. */
export function withHome(p: string): string {
  const home = homedir();
  return isUnder(p, home) && !samePath(p, home) ? `~${resolve(p).slice(home.length)}` : resolve(p);
}
