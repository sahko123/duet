// Checks that need no model call: toolchain, binary pinning, environment,
// settings audit, shared CLAUDE.md, and whether each folder holds its own login.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bundledClaudePath, sdkVersion } from "../src/core/binary.js";
import { cleanEnv, droppedNames, findGitBash } from "../src/core/env.js";
import { auditSettings, loadProfiles } from "../src/core/profiles.js";
import { authStatus, bad, check, info, ok, RESULTS_DIR, saveResult } from "./common.js";

const SHARED_CLAUDE_MD = join(process.env.USERPROFILE ?? "", "claude-shared", "CLAUDE.md");

console.log("\nToolchain");
info(`node ${process.version}, SDK ${sdkVersion()}`);
const bin = bundledClaudePath();
check(existsSync(bin), `bundled binary at ${bin}`);
const version = execFileSync(bin, ["--version"], { encoding: "utf8" }).trim();
const sha256 = createHash("sha256").update(readFileSync(bin)).digest("hex");
info(`bundled Claude Code ${version}, sha256 ${sha256.slice(0, 16)}…`);

// Self-update check: the binary must stay byte-identical between runs.
const pinFile = new URL("binary-pin.json", RESULTS_DIR);
if (existsSync(pinFile)) {
  const pin = JSON.parse(readFileSync(pinFile, "utf8")) as { version: string; sha256: string; sdk: string };
  if (pin.sdk !== sdkVersion()) info(`SDK changed since pin (${pin.sdk} -> ${sdkVersion()}); re-pinning`);
  else check(pin.sha256 === sha256, `binary unchanged since first run (${pin.version})`, `binary changed since first run: ${pin.version} -> ${version}`);
} else {
  info("first run: recording binary hash to compare on later runs");
}
saveResult("binary-pin", { sdk: sdkVersion(), version, sha256, at: new Date().toISOString() });

const gitBash = findGitBash();
check(!!gitBash, `Git Bash found at ${gitBash}`, "Git Bash not found; set CLAUDE_CODE_GIT_BASH_PATH");

console.log("\nEnvironment");
const dropped = droppedNames();
info(`cleanEnv drops ${dropped.length} inherited variable(s): ${dropped.join(", ") || "none"}`);
for (const p of loadProfiles()) {
  const env = cleanEnv(p);
  const leaks = Object.keys(env).filter((k) => /^(ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN)/i.test(k));
  check(leaks.length === 0, `${p.label}: child env has no ANTHROPIC_* or OAuth token`, `${p.label}: child env leaks ${leaks.join(", ")}`);
}

console.log("\nShared CLAUDE.md");
check(existsSync(SHARED_CLAUDE_MD), `master file at ${SHARED_CLAUDE_MD}`);

const status: Record<string, unknown> = {};
for (const p of loadProfiles()) {
  console.log(`\nProfile ${p.label} (${p.configDir})`);
  check(existsSync(p.configDir), "config folder exists");
  const stub = join(p.configDir, "CLAUDE.md");
  check(existsSync(stub) && readFileSync(stub, "utf8").includes("@~/claude-shared/CLAUDE.md"), "CLAUDE.md stub imports the shared file");
  const audit = auditSettings(p);
  check(audit.ok, "settings.json audit clean", `settings.json audit: ${audit.problems.join("; ")}`);

  const s = authStatus(p);
  status[p.id] = s;
  const sameFolder = s.configDirectory.replace(/[\\/]+/g, "\\").toLowerCase() === p.configDir.toLowerCase();
  check(sameFolder, "Claude Code reports this config folder", `Claude Code reports ${s.configDirectory}`);
  if (!s.loggedIn) {
    bad(`not signed in; run: npm run login -- ${p.id}`);
    continue;
  }
  ok(`signed in (${s.authMethod}) as ${s.email ?? "?"}${s.orgName ? `, org ${s.orgName}` : ""}${s.subscriptionType ? `, ${s.subscriptionType}` : ""}`);
  check(s.authMethod !== "api_key" && s.apiProvider === "firstParty", "auth is a claude.ai login, not an API key or 3P provider", `auth is ${s.authMethod} via ${s.apiProvider}`);
  if (s.email) check(s.email.toLowerCase() === p.expectEmail.toLowerCase(), `email matches expectEmail`, `email ${s.email} != expected ${p.expectEmail}`);
  // Existence only; the file is never read.
  check(existsSync(join(p.configDir, ".credentials.json")), "login is stored inside this folder", "no .credentials.json in this folder (login stored elsewhere?)");
}
saveResult("auth-status", status);
console.log();
