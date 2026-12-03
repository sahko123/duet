import { basename } from "node:path";
import { isUnder, samePath } from "./folders.js";

// Which chat made a file that changed while chats were working. A chat's turn watches its
// whole folder, so on its own it would claim whatever any other chat there makes too. This
// decides from where each chat is working; no Electron here, so scripts/ can check it.

/** "mine": this chat's. "theirs": another chat's. "shared": made where several chats work. */
export type Claim = "mine" | "theirs" | "shared";

/**
 * Who a file seen in `myCwd`'s watcher belongs to, given the folders of the other chats that
 * are mid-turn at that moment. A chat working in a subfolder is the closer owner of what
 * appears there; chats working in a folder above mine are not.
 */
export function claimOf(path: string, myCwd: string, othersBusy: readonly string[]): Claim {
  const holders = othersBusy.filter((cwd) => isUnder(path, cwd));
  if (!holders.length) return "mine";
  if (holders.some((cwd) => !samePath(cwd, myCwd) && isUnder(cwd, myCwd))) return "theirs";
  if (holders.some((cwd) => samePath(cwd, myCwd))) return "shared";
  return "mine";
}

/** A file from a shared folder counts as this chat's only if its own tool calls named it. */
export function namedIn(path: string, mentions: string): boolean {
  const name = basename(path).toLowerCase();
  return !!name && mentions.includes(name);
}
