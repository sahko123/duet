import { existsSync, mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { ProfileManager } from "../core/profileManager.js";
import { stripWorktreeSuffix } from "../shared/helpers.js";
import type { ChatKind, MissingFolder, MoveResult, ProfileId } from "../shared/ipc.js";
import { isBusy, type ChatRecord, type ChatRegistry } from "./chats.js";
import { findMissing, isUnder, moveHistory, moveSession, protectedFolder, renameFolder, samePath, swapPrefix, withHome } from "./folders.js";
import { gitRoot, repairWorktrees, repoOf } from "./worktree.js";

export const refuse = (error: string): MoveResult => ({ ok: false, error });
const errorOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A project folder's name, and its home: the folder its tabs' colour belongs to. */
export interface ProjectOf {
  name: string;
  home: string;
}

/** Project names, plain-chat folders, and moving a project's folder with its chats and history. */
export class Projects {
  private readonly found = new Map<string, Promise<ProjectOf>>();
  private moving: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly d: {
      chats: ChatRegistry;
      profiles: ProfileManager;
      /** Where each account's plain chats live: <chatsRoot>/<profile id>. */
      chatsRoot: string;
      /** A profile's defaultCwd moved. */
      profilesChanged: () => void;
      /** Folder `from` is now `to`: what Duet keeps for folders (their tab colours) goes along. */
      folderMoved: (from: string, to: string) => void;
    },
  ) {}

  /** Plain chats have no project; each account keeps them in one empty folder of Duet's own. */
  chatsDir(id: ProfileId): string {
    const dir = join(this.d.chatsRoot, id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  kindOf(id: ProfileId, cwd: string): ChatKind {
    return samePath(cwd, join(this.d.chatsRoot, id)) ? "chat" : "code";
  }

  /**
   * The project a folder is in: its git repo, whose worktrees count as the repo (the main checkout
   * is home), else the folder itself.
   */
  of(cwd: string): Promise<ProjectOf> {
    const key = cwd.toLowerCase();
    if (!this.found.has(key)) {
      this.found.set(
        key,
        repoOf(cwd).then((repo) => ({
          name: repo?.name ?? stripWorktreeSuffix(basename(cwd)),
          // A repo around the whole home folder (dotfiles) isn't the project.
          home: repo && !protectedFolder(repo.home) ? repo.home : resolve(cwd),
        })),
      );
    }
    return this.found.get(key)!;
  }

  /** The git repo's name for a folder (its worktrees count as the repo), else the folder's own name. */
  async name(cwd: string): Promise<string> {
    return (await this.of(cwd)).name;
  }

  missingFolder(path: string): MissingFolder {
    const { missing, existingParent } = findMissing(path);
    return { path, missing, existingParent, chats: this.d.chats.under(missing).length };
  }

  /** A chat's project folder: its git checkout, else its own folder. If that's gone, the part that went. */
  async root(rec: ChatRecord): Promise<string> {
    if (!existsSync(rec.cwd)) return findMissing(rec.cwd).missing;
    const root = await gitRoot(rec.cwd);
    // A repo around the whole home folder (dotfiles) isn't the project.
    return root && !protectedFolder(root) ? resolve(root) : resolve(rec.cwd);
  }

  /**
   * The folder `from` is now `to`: renamed here when `renameOnDisk`, else already moved by the user
   * or just repointed. Its chats, their Claude Code history on both accounts and any default folder
   * in profiles.json follow. One move at a time, and no chat starts in either folder meanwhile.
   */
  move(from: string, to: string, renameOnDisk: boolean): Promise<MoveResult> {
    const { chats, profiles } = this.d;
    const run = this.moving.then(async (): Promise<MoveResult> => {
      from = resolve(from);
      to = resolve(to);
      const caseOnly = samePath(from, to);
      if (caseOnly && from === to) return null;
      if (!caseOnly && (isUnder(to, from) || isUnder(from, to))) return refuse("Pick a folder outside the project's folder, not inside it or above it.");
      if (protectedFolder(from)) return refuse("Duet won't move a drive or your home folder.");

      const affected = chats.under(from);
      const busy = affected.filter(isBusy);
      if (busy.length) return refuse(`Wait for these chats to finish first: ${busy.map((r) => r.title).join(", ")}`);

      chats.freeze(from);
      chats.freeze(to);
      try {
        // Their Claude Code processes work inside the folder: Windows won't rename it under them,
        // and their sessions mustn't be written to while they move.
        for (const rec of affected) chats.sleep(rec);

        if (renameOnDisk) await renameFolder(from, to);
        let sessions = 0;
        for (const p of profiles.all()) sessions += await moveHistory(p.configDir, from, to);
        this.d.folderMoved(from, to); // first, so the chats moving next show their colour, not a new one
        chats.moveFolder(from, to);

        let profilesMoved = false;
        for (const p of profiles.all()) {
          if (!isUnder(p.defaultCwd, from)) continue;
          const next = swapPrefix(p.defaultCwd, from, to);
          profiles.setDefaultCwd(p.id, next, withHome(next));
          profilesMoved = true;
        }
        if (profilesMoved) this.d.profilesChanged();

        await repairWorktrees(to);
        // Project names and homes come from folders (a worktree's from its repo's), so work them all out again.
        this.found.clear();
        await Promise.all(chats.all().filter((r) => r.kind === "code").map(async (r) => chats.setProject(r, await this.of(r.cwd))));
        return { ok: true, from, to, chats: affected.length, sessions };
      } finally {
        chats.thaw(from);
        chats.thaw(to);
      }
    });
    this.moving = run.catch(() => {});
    return run.catch((err) => refuse(errorOf(err)));
  }

  /**
   * One project chat now works in `to`, usually a folder it made inside its own: its conversation's
   * history moves to `to`'s and it carries on there. Other chats in the old folder, the files and
   * the old folder's project memory all stay. Queued with folder moves, which rewrite the same history.
   */
  moveChat(rec: ChatRecord, to: string): Promise<MoveResult> {
    const { chats, profiles } = this.d;
    const run = this.moving.then(async (): Promise<MoveResult> => {
      const from = rec.cwd;
      to = resolve(to);
      if (rec.kind !== "code") return refuse("Only project chats work in a folder.");
      if (samePath(from, to)) return null;
      if (!(await stat(to).then((s) => s.isDirectory(), () => false))) return refuse(`${to} isn't there any more.`);
      if (isUnder(to, this.d.chatsRoot)) return refuse("That folder is Duet's own, for plain chats.");
      if (isBusy(rec)) return refuse("Wait for this chat to finish its turn first.");

      chats.freeze(from);
      chats.freeze(to);
      try {
        chats.sleep(rec); // its process works in the old folder and writes the history that's moving
        const moved = rec.sessionId ? await moveSession(profiles.get(rec.profileId).configDir, rec.sessionId, from, to) : false;
        chats.relocate(rec, to, await this.of(to));
        return { ok: true, from, to, chats: 1, sessions: moved ? 1 : 0 };
      } finally {
        chats.thaw(from);
        chats.thaw(to);
      }
    });
    this.moving = run.catch(() => {});
    return run.catch((err) => refuse(errorOf(err)));
  }
}
