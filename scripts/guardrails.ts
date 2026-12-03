// Guardrail checks that need no UI: the settings audit refuses a profile, the code
// never touches credentials or reroutes traffic, and requests carry the client's own name.
//   npm run guardrails
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { AccountHelper } from "../src/core/accountHelper.js";
import { bundledClaudePath } from "../src/core/binary.js";
import { CLIENT_APP, cleanEnv } from "../src/core/env.js";
import { ProfileManager } from "../src/core/profileManager.js";
import { loadProfiles, type ProfileId } from "../src/core/profiles.js";
import { SessionManager } from "../src/core/sessionManager.js";
import { InputQueue } from "../src/core/inputQueue.js";
import { bad, check, info } from "./common.js";

// The checks run as the last profile in profiles.json (the second account, with the template).
const second = loadProfiles().at(-1)!;

// ---- 1. A profile whose settings.json sets an API key or apiKeyHelper refuses to start ----
console.log("\nSettings audit");
const tmp = mkdtempSync(join(tmpdir(), "duet-audit-"));
try {
  const cases: [string, object][] = [
    ["apiKeyHelper", { apiKeyHelper: "echo sk-not-real" }],
    ["env ANTHROPIC_API_KEY", { env: { ANTHROPIC_API_KEY: "sk-not-real" } }],
    ["env ANTHROPIC_BASE_URL", { env: { ANTHROPIC_BASE_URL: "http://localhost:1" } }],
  ];
  for (const [name, settings] of cases) {
    const dir = join(tmp, name.replace(/\W+/g, "-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
    const profilesPath = join(dir, "profiles.json");
    writeFileSync(profilesPath, JSON.stringify({ [second.id]: { ...second, id: undefined, configDir: dir } }));
    const profiles = new ProfileManager(profilesPath);
    const helpers = new Map<ProfileId, AccountHelper>();
    const sessions = new SessionManager(profiles, helpers);
    let refused = "";
    try {
      sessions.open({ profileId: second.id, cwd: tmp });
    } catch (err) {
      refused = (err as Error).message;
    }
    check(/settings audit failed/.test(refused), `${name}: refused (${refused})`, `${name}: a session opened`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ---- 2. No credential reads, no OAuth token, no base-URL override in the app's code ----
console.log("\nCode audit (src/)");
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const files: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|tsx)$/.test(name)) files.push(p);
  }
};
walk(join(repoRoot, "src"));
// Each needle may appear only where it is being blocked or refused, never set or read.
const allowed: Record<string, RegExp> = {
  ".credentials.json": /^$/, // never mentioned at all
  CLAUDE_CODE_OAUTH_TOKEN: /^(src[\\/]core[\\/](env|profiles)\.ts)$/,
  ANTHROPIC_BASE_URL: /^(src[\\/]core[\\/](env|profiles)\.ts)$/,
};
let clean = true;
for (const [needle, ok] of Object.entries(allowed)) {
  const hits: string[] = [];
  for (const f of files) {
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (line.includes(needle)) hits.push(`${relative(repoRoot, f)}:${i + 1}`);
    });
  }
  const outside = hits.filter((h) => !ok.test(h.split(":")[0]!));
  info(`${needle}: ${hits.length ? hits.join(", ") : "no mentions"}`);
  if (outside.length) {
    bad(`${needle} appears outside the blocklists: ${outside.join(", ")}`);
    clean = false;
  }
}
const credentialReads = files.filter((f) => /readFile\w*\([^)]*credentials/i.test(readFileSync(f, "utf8")));
check(clean && credentialReads.length === 0, "only the env blocklist and settings audit name these, to strip or refuse them", "forbidden references found");

// ---- 3. Requests identify the client by its own name ----
console.log("\nClient identity on requests");
const profile = second;
const input = new InputQueue();
const headerLines: string[] = [];
const q = query({
  prompt: input,
  options: {
    cwd: tmpdir(),
    env: { ...cleanEnv(profile), ANTHROPIC_LOG: "debug" },
    pathToClaudeCodeExecutable: bundledClaudePath(),
    permissionMode: "default",
    persistSession: false,
    model: "haiku",
    maxTurns: 1,
    extraArgs: { "debug-to-stderr": null },
    // Only the two identity headers are kept from the debug log; nothing else is printed or stored.
    stderr: (chunk: string) => {
      for (const m of chunk.matchAll(/["'](user-agent|x-client-app)["']\s*:\s*["']([^"']{1,300})["']/gi)) {
        headerLines.push(`${m[1]!.toLowerCase()}: ${m[2]!.replace(/\s+/g, " ")}`);
      }
    },
  },
});
input.push("Reply with exactly: ok");
for await (const msg of q) {
  if (msg.type === "result") {
    input.end();
    break;
  }
}
q.close();
const unique = [...new Set(headerLines)];
for (const h of unique) info(h);
const clientApp = unique.find((h) => h.startsWith("x-client-app:"));
const ua = unique.find((h) => h.startsWith("user-agent:"));
if (!unique.length) bad("the debug log showed no request headers; check identity by another route");
else {
  check(!!clientApp && clientApp.includes(CLIENT_APP), `x-client-app carries ${CLIENT_APP}`, `x-client-app missing or wrong: ${clientApp}`);
  check(!!ua && !/mozilla|chrome|curl/i.test(ua), `User-Agent is Claude Code's own, not overridden (${ua})`, `User-Agent looks overridden: ${ua}`);
}
console.log();
