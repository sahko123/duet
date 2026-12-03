import { existsSync } from "node:fs";
import type { Profile } from "./profiles.js";

export const CLIENT_APP = "duet/0.1";

/**
 * Variables that would replace the subscription login or reroute traffic. Dropped from the
 * inherited environment, and refused in a profile's settings.json `env` block.
 */
export const SUBSCRIPTION_OVERRIDES: readonly string[] = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
];
const BLOCKED = new Set(SUBSCRIPTION_OVERRIDES);

// Dropped by prefix as well: when the client is started from inside another Claude Code
// session (the desktop app, a terminal session), dozens of CLAUDE_* / ANTHROPIC_* variables
// leak in, including session IDs, messaging sockets and a gateway ANTHROPIC_BASE_URL.
const BLOCKED_PREFIXES = ["ANTHROPIC_", "CLAUDE_", "CLAUDECODE"];

// Inherited variables we deliberately keep, despite the prefix rule.
const KEEP = new Set(["CLAUDE_CODE_GIT_BASH_PATH"]);

const GIT_BASH_CANDIDATES = [
  "C:\\Program Files\\Git\\bin\\bash.exe",
  "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
];

export function findGitBash(): string | undefined {
  return process.env.CLAUDE_CODE_GIT_BASH_PATH ?? GIT_BASH_CANDIDATES.find((p) => existsSync(p));
}

export function isBlocked(name: string): boolean {
  if (KEEP.has(name)) return false;
  const upper = name.toUpperCase(); // Windows env names are case-insensitive
  return BLOCKED.has(upper) || BLOCKED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/** A fresh child environment for one profile. Never mutates process.env. */
export function cleanEnv(profile: Profile): Record<string, string | undefined> {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !isBlocked(name)));
  const gitBash = findGitBash();
  return {
    ...inherited,
    CLAUDE_CONFIG_DIR: profile.configDir,
    CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP,
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
    DISABLE_AUTOUPDATER: "1", // keep the bundled binary at the version the pinned SDK ships
    ...(gitBash ? { CLAUDE_CODE_GIT_BASH_PATH: gitBash } : {}),
  };
}

/** Names (never values) of inherited variables that cleanEnv drops. */
export function droppedNames(): string[] {
  return Object.keys(process.env).filter(isBlocked).sort();
}
