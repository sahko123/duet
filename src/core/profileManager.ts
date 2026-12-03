import { execFile, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk";
import { writeFileAtomicSync } from "./atomicFile.js";
import { bundledClaudePath } from "./binary.js";
import { cleanEnv } from "./env.js";
import { auditSettings, loadProfiles, type Profile, type ProfileId, type SettingsAudit } from "./profiles.js";

export interface ProfileStatus {
  profileId: ProfileId;
  audit: SettingsAudit;
  /** Unknown until the account helper or `auth status` reports. */
  signedIn?: boolean;
  account?: AccountInfo;
  /** Signed in, but not as profile.expectEmail. */
  mismatch?: boolean;
}

/** Loads profiles.json, audits each folder's settings, and owns per-profile account status. */
export class ProfileManager extends EventEmitter<{ status: [ProfileStatus] }> {
  private readonly profiles: Profile[];
  private readonly status = new Map<ProfileId, ProfileStatus>();

  constructor(private readonly profilesPath?: string) {
    super();
    this.profiles = loadProfiles(profilesPath);
    for (const p of this.profiles) this.status.set(p.id, { profileId: p.id, audit: auditSettings(p) });
  }

  all(): Profile[] {
    return this.profiles;
  }

  get(id: ProfileId): Profile {
    const p = this.profiles.find((x) => x.id === id);
    if (!p) throw new Error(`Unknown profile ${id}`);
    return p;
  }

  getStatus(id: ProfileId): ProfileStatus {
    return this.status.get(id)!;
  }

  env(id: ProfileId): Record<string, string | undefined> {
    return cleanEnv(this.get(id));
  }

  /**
   * Points a profile's default folder somewhere else (its folder was renamed or moved) and saves
   * that to profiles.json, changing nothing else in the file. `stored` is the path as written there.
   */
  setDefaultCwd(id: ProfileId, path: string, stored: string): void {
    this.get(id).defaultCwd = path;
    if (!this.profilesPath) return;
    const raw = JSON.parse(readFileSync(this.profilesPath, "utf8")) as Record<string, { defaultCwd?: string }>;
    if (!raw[id]) return;
    raw[id].defaultCwd = stored;
    writeFileAtomicSync(this.profilesPath, JSON.stringify(raw, null, 2) + "\n");
  }

  /** Re-read settings.json; call at every launch and before opening a session. */
  reaudit(id: ProfileId): SettingsAudit {
    const audit = auditSettings(this.get(id));
    this.update(id, { audit });
    return audit;
  }

  setAccount(id: ProfileId, account: AccountInfo): void {
    const signedIn = !!account.email && !account.apiKeySource;
    const mismatch = signedIn && account.email!.toLowerCase() !== this.get(id).expectEmail.toLowerCase();
    this.update(id, { account, signedIn, mismatch });
  }

  markSignedOut(id: ProfileId): void {
    this.update(id, { signedIn: false });
  }

  /** Why a profile can't send right now, or undefined if it can. */
  blockReason(id: ProfileId): string | undefined {
    const s = this.getStatus(id);
    if (!s.audit.ok) return `settings audit failed: ${s.audit.problems.join("; ")}`;
    if (s.signedIn === false) return "signed out";
    if (s.mismatch) return `signed in as ${s.account?.email}, expected ${this.get(id).expectEmail}`;
    if (s.account?.apiKeySource) return `an API key (${s.account.apiKeySource}) would be used instead of the subscription`;
    return undefined;
  }

  /** `claude auth status` for the profile, without starting a session. */
  authStatus(id: ProfileId): Promise<{ loggedIn: boolean; email?: string; [k: string]: unknown }> {
    return new Promise((resolve, reject) => {
      // Exits 1 when signed out, but still prints the JSON.
      execFile(bundledClaudePath(), ["auth", "status", "--json"], { env: this.env(id), timeout: 30_000 }, (err, stdout) => {
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(err ?? new Error("auth status printed no JSON"));
        }
      });
    });
  }

  /**
   * Opens Anthropic's own login in a new console window. The client never sees the tokens.
   * The returned process exits when the window is dismissed.
   */
  openLogin(id: ProfileId): ChildProcess {
    const profile = this.get(id);
    mkdirSync(profile.configDir, { recursive: true });
    // cmd /c strips the outer quotes; pause keeps the result readable until a key is pressed.
    // loadProfiles only accepts an email with no spaces or cmd.exe metacharacters, so it can go in unquoted.
    const command = `/c ""${bundledClaudePath()}" auth login --claudeai --email ${profile.expectEmail} & pause"`;
    return spawn("cmd.exe", [command], { env: this.env(id), detached: true, stdio: "ignore", windowsVerbatimArguments: true });
  }

  private update(id: ProfileId, patch: Partial<ProfileStatus>): void {
    const next = { ...this.getStatus(id), ...patch };
    this.status.set(id, next);
    this.emit("status", next);
  }
}
