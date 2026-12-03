// Small pure rules both the main process and the renderer need. No Node, no SDK.
import type { UsageAlert, UsageView } from "./ipc.js";

// Duet's own git worktrees live next to the repo as <repo>.duet-<hex id>.
const WORKTREE_SUFFIX = /\.duet-[0-9a-f]+$/i;
const IN_WORKTREE = /\.duet-[0-9a-f]+([\\/]|$)/i;

/** A folder name without Duet's worktree suffix: "app.duet-1a2b3c" is "app". */
export const stripWorktreeSuffix = (name: string) => name.replace(WORKTREE_SUFFIX, "");

/** Whether a path is inside one of Duet's worktrees. */
export const inDuetWorktree = (path: string) => IN_WORKTREE.test(path);

/**
 * The account's usage alert, if it still applies: it lapses once the limit it's about resets.
 * (A newer reading that says otherwise replaces or clears it before then.)
 */
export function activeAlert(u: UsageView | undefined, now: number): UsageAlert | undefined {
  const a = u?.alert;
  return a && (!a.resetsAt || a.resetsAt > now) ? a : undefined;
}

/** A hard limit that blocks sending right now, if there is one. */
export function activeLimit(u: UsageView | undefined, now: number): UsageAlert | undefined {
  const a = activeAlert(u, now);
  return a?.level === "limit" ? a : undefined;
}

/** "the weekly Opus limit (82%)", for banners and errors. */
export function describeAlert(a: UsageAlert): string {
  return `the ${a.label} limit${a.percent !== undefined ? ` (${Math.round(a.percent)}%)` : ""}`;
}
