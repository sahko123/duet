import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import type { ProducedFile } from "../shared/ipc.js";
import { IMAGE_EXTS, imagePreview } from "./attachments.js";
import { namedIn, type Claim } from "./fileOwner.js";
import { foldersIn, newFoldersIn } from "./folders.js";

/** Folders whose churn is never the turn's output (dependencies, VCS, build caches). */
const IGNORED = /(^|[\\/])(node_modules|\.git|\.hg|\.svn|\.venv|venv|__pycache__|\.next|\.nuxt|\.cache|\.cc|\.selftest|target|out|dist|build)([\\/]|$)/i;
const MAX_FILES = 12;
const MAX_PREVIEW_BYTES = 25 * 1024 * 1024;
/** How much of the turn's tool input is kept to recognise the files it names. */
const MAX_MENTIONS = 256 * 1024;

/**
 * Notices image files a turn creates or changes: under the chat's folder through a file
 * watcher, anywhere through the paths Claude's file tools name. Read once the turn ends.
 * What the watcher sees is only this chat's when no other chat is working over the same
 * spot (see claimOf); in a folder two working chats share, it needs this turn to have named it.
 */
export class TurnFiles {
  private watcher?: FSWatcher;
  /** This turn's: named by its file tools, or seen where no other working chat could have made it. */
  private readonly seen = new Set<string>();
  /** Seen in a folder another working chat shares: this turn's only if it named the file. */
  private readonly shared = new Set<string>();
  private mentions = "";
  readonly since = Date.now();
  /** The folders directly in the chat's folder as the turn began, to spot one it makes. */
  private readonly foldersBefore: Map<string, string> | undefined;

  constructor(private readonly cwd: string, private readonly claim: (path: string) => Claim = () => "mine") {
    this.foldersBefore = foldersIn(cwd);
    try {
      this.watcher = watch(cwd, { recursive: true, persistent: false }, (_event, file) => {
        if (!file || IGNORED.test(file) || !IMAGE_EXTS.has(extname(file).toLowerCase())) return;
        const path = join(cwd, file);
        const owner = this.claim(path);
        if (owner === "mine") this.seen.add(path);
        else if (owner === "shared") this.shared.add(path);
      });
      this.watcher.on("error", () => this.stop());
    } catch {
      this.watcher = undefined; // a folder that can't be watched just yields no gallery
    }
  }

  /** A path a file tool wrote (Write, Edit, NotebookEdit), which may be outside the folder. */
  note(path: unknown): void {
    if (typeof path !== "string" || !IMAGE_EXTS.has(extname(path).toLowerCase())) return;
    this.seen.add(isAbsolute(path) ? path : resolve(this.cwd, path));
  }

  /** A tool call's input (a shell command, say): the files it names count as this turn's. */
  mention(input: unknown): void {
    if (this.mentions.length >= MAX_MENTIONS) return;
    try {
      this.mentions += `${JSON.stringify(input) ?? ""}\n`.toLowerCase().replace(/\\\\/g, "\\");
    } catch {
      // not serialisable: nothing to learn from it
    }
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  /**
   * Folders the turn made directly in the chat's folder (a new project, usually), leaving out
   * hidden, dependency and build folders. As with files, one made where another working chat
   * shares the folder counts only if this turn's tool calls named it.
   */
  newFolders(): string[] {
    if (!this.foldersBefore) return [];
    return newFoldersIn(this.cwd, this.foldersBefore, IGNORED).filter((path) => {
      const owner = this.claim(path);
      return owner === "mine" || (owner === "shared" && namedIn(path, this.mentions));
    });
  }

  /** Stops watching and returns the image files changed since the turn began, newest first. */
  async collect(): Promise<ProducedFile[]> {
    this.stop();
    const candidates = [...this.seen, ...[...this.shared].filter((p) => namedIn(p, this.mentions))];
    const found: { path: string; size: number; mtime: number }[] = [];
    const unique = new Map(candidates.map((p) => [resolve(p).toLowerCase(), resolve(p)]));
    for (const path of unique.values()) {
      try {
        const st = await stat(path);
        // Allow for coarse timestamps; a file only read during the turn isn't output.
        if (st.isFile() && st.mtimeMs >= this.since - 2000) found.push({ path, size: st.size, mtime: st.mtimeMs });
      } catch {
        // deleted again before the turn ended
      }
    }
    found.sort((a, b) => b.mtime - a.mtime);
    const out: ProducedFile[] = [];
    for (const f of found.slice(0, MAX_FILES)) {
      out.push({ path: f.path, name: basename(f.path), size: f.size, preview: await imagePreview(f.path, 1600, MAX_PREVIEW_BYTES) });
    }
    return out;
  }
}
