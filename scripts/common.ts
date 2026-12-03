import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledClaudePath } from "../src/core/binary.js";
import { cleanEnv } from "../src/core/env.js";
import { getProfile, loadProfiles, type Profile } from "../src/core/profiles.js";

export const RESULTS_DIR = new URL("./results/", import.meta.url);

export function saveResult(name: string, data: unknown): void {
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(new URL(`${name}.json`, RESULTS_DIR), JSON.stringify(data, null, 2));
}

/** A per-profile scratch folder to run script sessions in, so their history is easy to find. */
export function scratchCwd(profile: Profile): string {
  const dir = join(fileURLToPath(new URL("./.scratch/", import.meta.url)), profile.id);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Profiles named on the command line, or all of them. */
export function profilesFromArgs(): Profile[] {
  const ids = process.argv.slice(2).filter((a) => !a.startsWith("-"));
  return ids.length ? ids.map(getProfile) : loadProfiles();
}

export interface AuthStatus {
  loggedIn: boolean;
  authMethod: string;
  apiProvider: string;
  email?: string;
  orgName?: string;
  subscriptionType?: string;
  configDirectory: string;
  [key: string]: unknown;
}

/** `claude auth status` under the profile's clean environment. Reads no credential files itself. */
export function authStatus(profile: Profile): AuthStatus {
  // Exits 1 when signed out, but still prints the JSON.
  const res = spawnSync(bundledClaudePath(), ["auth", "status", "--json"], {
    env: cleanEnv(profile),
    encoding: "utf8",
    timeout: 30_000,
  });
  if (!res.stdout?.trim()) throw new Error(`auth status printed nothing: ${res.stderr || res.error?.message}`);
  return JSON.parse(res.stdout) as AuthStatus;
}

export const ok = (msg: string) => console.log(`  \x1b[32mPASS\x1b[0m ${msg}`);
export const bad = (msg: string) => console.log(`  \x1b[31mFAIL\x1b[0m ${msg}`);
export const info = (msg: string) => console.log(`  \x1b[90m....\x1b[0m ${msg}`);
export const check = (cond: boolean, pass: string, fail = pass) => (cond ? ok(pass) : bad(fail), cond);
