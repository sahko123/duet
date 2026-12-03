import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { EffortLevel, PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import type { ProfileId } from "../shared/ipc.js";
import { SUBSCRIPTION_OVERRIDES } from "./env.js";

export type { ProfileId };

export interface Profile {
  id: ProfileId;
  label: string;
  expectEmail: string;
  configDir: string;
  accent: string;
  defaultCwd: string;
  defaults: { model: string; effort: EffortLevel; permissionMode: PermissionMode };
}

/**
 * profiles.json is the template the installer ships. For dev runs, the self-test and the scripts,
 * a profiles.local.json beside it (gitignored) takes its place, so your own emails and folders
 * stay out of the repo.
 */
export function devProfilesPath(root: string | URL = new URL("../../", import.meta.url)): URL {
  const base = typeof root === "string" ? pathToFileURL(root.endsWith("/") || root.endsWith("\\") ? root : `${root}/`) : root;
  const local = new URL("profiles.local.json", base);
  return existsSync(local) ? local : new URL("profiles.json", base);
}
const DEFAULT_PROFILES_PATH = devProfilesPath();

/** "~" at the start of a path means the current Windows user's home folder. */
const expandHome = (p: string) => (/^~(?=$|[\\/])/.test(p) ? join(homedir(), p.slice(1)) : p);

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const MODES = ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"];
// Also keeps the email safe to pass on the login command line.
const EMAIL = /^[^\s"&|<>^%@]+@[^\s"&|<>^%@]+\.[^\s"&|<>^%@]+$/;

/** What's wrong with one profiles.json entry, so a hand edit fails with a clear message. */
function problemsIn(id: string, p: unknown): string[] {
  if (!p || typeof p !== "object") return [`"${id}" is not an object`];
  const e = p as Record<string, unknown>;
  const out: string[] = [];
  if (!/^[a-z0-9_-]+$/i.test(id)) out.push(`"${id}": profile keys may only use letters, digits, - and _`);
  for (const k of ["label", "configDir", "accent", "defaultCwd"]) {
    if (typeof e[k] !== "string" || !e[k]) out.push(`"${id}".${k} must be a non-empty string`);
  }
  if (typeof e.expectEmail !== "string" || !EMAIL.test(e.expectEmail)) out.push(`"${id}".expectEmail must be an email address`);
  const d = e.defaults as Record<string, unknown> | undefined;
  if (!d || typeof d !== "object") out.push(`"${id}".defaults is missing`);
  else {
    if (typeof d.model !== "string" || !d.model) out.push(`"${id}".defaults.model must be a model name`);
    if (!EFFORTS.includes(d.effort as string)) out.push(`"${id}".defaults.effort must be one of ${EFFORTS.join(", ")}`);
    if (!MODES.includes(d.permissionMode as string)) out.push(`"${id}".defaults.permissionMode must be one of ${MODES.join(", ")}`);
  }
  return out;
}

/** Reads and checks profiles.json; throws one error listing everything wrong with it. */
export function loadProfiles(path: string | URL = DEFAULT_PROFILES_PATH): Profile[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`Can't read ${String(path)}: ${(err as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${String(path)} must be an object of profiles`);
  const entries = Object.entries(raw as Record<string, unknown>);
  const problems = entries.length ? entries.flatMap(([id, p]) => problemsIn(id, p)) : ["it has no profiles"];
  if (problems.length) throw new Error(`${String(path)} has problems:\n- ${problems.join("\n- ")}`);
  return entries.map(([id, p]) => {
    const e = p as Omit<Profile, "id">;
    return { ...e, id, configDir: expandHome(e.configDir), defaultCwd: expandHome(e.defaultCwd) };
  });
}

export function getProfile(id: string): Profile {
  const all = loadProfiles();
  const profile = all.find((p) => p.id === id);
  if (!profile) throw new Error(`Unknown profile "${id}". Known: ${all.map((p) => p.id).join(", ")}`);
  return profile;
}

export interface SettingsAudit {
  ok: boolean;
  problems: string[];
}

/** Refuse a profile whose settings.json sets an API key, auth token, provider switch or apiKeyHelper. */
export function auditSettings(profile: Profile): SettingsAudit {
  const problems: string[] = [];
  for (const name of ["settings.json", "settings.local.json"]) {
    const path = join(profile.configDir, name);
    if (!existsSync(path)) continue;
    let settings: { env?: Record<string, unknown>; apiKeyHelper?: unknown };
    try {
      settings = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      problems.push(`${name} is not valid JSON (${(err as Error).message}); Claude Code would skip it`);
      continue;
    }
    if (settings.apiKeyHelper !== undefined) problems.push(`${name} sets apiKeyHelper`);
    for (const key of SUBSCRIPTION_OVERRIDES) {
      if (settings.env && key in settings.env) problems.push(`${name} env sets ${key}`);
    }
  }
  return { ok: problems.length === 0, problems };
}
