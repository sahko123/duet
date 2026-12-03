import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { inDuetWorktree, stripWorktreeSuffix } from "../shared/helpers.js";

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], { timeout: 30_000, windowsHide: true }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout.trim()),
    );
  });
}

/** The top of the git repository containing `cwd`, or undefined if it isn't in one. */
export async function gitRoot(cwd: string): Promise<string | undefined> {
  try {
    return await git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    return undefined;
  }
}

/**
 * A separate checkout of the same repo on a new branch, next to it (`<repo>.duet-<id>`),
 * so two chats can't overwrite each other's edits. Returns the matching folder inside it.
 */
export async function addWorktree(cwd: string): Promise<string> {
  const root = await gitRoot(cwd);
  if (!root) throw new Error(`${cwd} is not in a git repository`);
  const id = randomBytes(3).toString("hex");
  const path = join(dirname(root), `${basename(root)}.duet-${id}`);
  if (existsSync(path)) throw new Error(`${path} already exists`);
  await git(root, ["worktree", "add", "-b", `duet/${id}`, path]);
  return join(path, relative(root, cwd));
}

/**
 * The project's name for a folder in a git repo: the main checkout's folder name, even from one
 * of its worktrees (whose own folders keep the name the repo had when they were made).
 */
export async function repoName(cwd: string): Promise<string | undefined> {
  const root = await gitRoot(cwd);
  if (!root) return undefined;
  try {
    const common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (basename(common).toLowerCase() === ".git") return basename(dirname(common));
  } catch {
    // older git: fall back to the folder's own name
  }
  return stripWorktreeSuffix(basename(root));
}

/** Drops git's records of worktrees whose folders are gone. Best effort. */
export async function pruneWorktrees(main: string): Promise<void> {
  await git(main, ["worktree", "prune"]).catch(() => {});
}

/** After a checkout's folder moved: reconnect it and its worktrees. Best effort. */
export async function repairWorktrees(folder: string): Promise<void> {
  if (await gitRoot(folder)) await git(folder, ["worktree", "repair"]).catch(() => {});
}

/** A Duet worktree (from addWorktree) around `cwd`: its folder, the main checkout and its branch. */
export async function duetWorktree(cwd: string): Promise<{ path: string; main: string; branch: string } | undefined> {
  const path = await gitRoot(cwd);
  if (!path || !inDuetWorktree(path)) return undefined;
  try {
    const common = await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (basename(common).toLowerCase() !== ".git") return undefined;
    const branch = await git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
    return { path: resolve(path), main: dirname(common), branch };
  } catch {
    return undefined;
  }
}

/** What removing a worktree would throw away: changed files block it, ignored files go with it. */
export async function worktreeState(path: string): Promise<{ changed: number; ignored: number }> {
  const lines = (await git(path, ["status", "--porcelain", "--ignored=matching"])).split(/\r?\n/).filter(Boolean);
  return { changed: lines.filter((l) => !l.startsWith("!!")).length, ignored: lines.filter((l) => l.startsWith("!!")).length };
}

/**
 * Removes a Duet worktree. Without --force, git refuses if it has changes or untracked files.
 * Its branch is deleted only if fully merged (git branch -d), so committed work is never lost.
 */
export async function removeWorktree(wt: { path: string; main: string; branch: string }): Promise<{ branchDeleted: boolean }> {
  await git(wt.main, ["worktree", "remove", wt.path]);
  if (!wt.branch.startsWith("duet/")) return { branchDeleted: false };
  const branchDeleted = await git(wt.main, ["branch", "-d", wt.branch]).then(() => true, () => false);
  return { branchDeleted };
}
