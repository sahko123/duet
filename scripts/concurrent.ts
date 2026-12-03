// Both accounts answer at the same time, rate-limit events carry utilisation,
// session-state events arrive, the shared CLAUDE.md loads, and listSessions() follows
// each profile's folder.
//   npm run concurrent
import { listSessions, query, type SDKMessage, type SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { bundledClaudePath } from "../src/core/binary.js";
import { cleanEnv } from "../src/core/env.js";
import { InputQueue } from "../src/core/inputQueue.js";
import { loadProfiles, type Profile } from "../src/core/profiles.js";
import { bad, check, info, ok, saveResult, scratchCwd } from "./common.js";

interface Run {
  profile: Profile;
  sessionId?: string;
  startedAt: number;
  firstTokenAt?: number;
  endedAt?: number;
  reply: string;
  resultSubtype?: string;
  rateLimits: SDKRateLimitInfo[];
  states: string[];
  memoryFiles: string[];
  error?: string;
}

async function run(profile: Profile): Promise<Run> {
  const r: Run = { profile, startedAt: Date.now(), reply: "", rateLimits: [], states: [], memoryFiles: [] };
  const input = new InputQueue();
  const q = query({
    prompt: input,
    options: {
      cwd: scratchCwd(profile),
      env: cleanEnv(profile),
      pathToClaudeCodeExecutable: bundledClaudePath(),
      permissionMode: "default",
      model: "haiku", // the cheapest model is enough to prove the account answers
      includePartialMessages: true,
      maxTurns: 1,
    },
  });
  input.push(`Duet isolation check for the ${profile.label} profile. Reply with exactly: ok`);
  try {
    for await (const msg of q as AsyncIterable<SDKMessage>) {
      r.sessionId ??= msg.session_id;
      if (msg.type === "stream_event" && !r.firstTokenAt) r.firstTokenAt = Date.now();
      if (msg.type === "rate_limit_event") r.rateLimits.push(msg.rate_limit_info);
      if (msg.type === "system" && msg.subtype === "session_state_changed") r.states.push(msg.state);
      if (msg.type === "assistant") {
        for (const block of msg.message.content) if (block.type === "text") r.reply += block.text;
      }
      if (msg.type === "result") {
        r.resultSubtype = msg.subtype;
        r.endedAt = Date.now();
        const ctx = await q.getContextUsage({ detail: "summary" });
        r.memoryFiles = (ctx as { memoryFiles?: { path: string }[] }).memoryFiles?.map((m) => m.path) ?? [];
        input.end();
      }
    }
  } catch (err) {
    r.error = (err as Error).message;
  } finally {
    q.close();
  }
  return r;
}

const profiles = loadProfiles();
const runs = await Promise.all(profiles.map(run));

for (const r of runs) {
  console.log(`\n${r.profile.label}`);
  if (r.error) bad(`session failed: ${r.error}`);
  check(r.resultSubtype === "success", `answered "${r.reply.trim()}" (session ${r.sessionId})`, `result ${r.resultSubtype ?? "none"}`);
  info(`first token +${(r.firstTokenAt ?? NaN) - r.startedAt} ms, done +${(r.endedAt ?? NaN) - r.startedAt} ms`);
  info(`session states: ${r.states.join(" -> ") || "none"}`);
  check(r.states.length > 0, "session_state_changed events arrive", "no session_state_changed events");
  info(`rate-limit events: ${JSON.stringify(r.rateLimits)}`);
  const withUtil = r.rateLimits.filter((e) => typeof e.utilization === "number");
  // Not in the SDK's types as of 0.3.300: per-window utilisation, sent even while `allowed`.
  type Windows = Record<string, { utilization?: number }>;
  const windows = r.rateLimits.flatMap((e) =>
    Object.entries((e as { unifiedWindows?: Windows }).unifiedWindows ?? {}).map(([k, w]) => `${k}=${w.utilization}`),
  );
  if (withUtil.length) ok(`documented utilisation present (${withUtil.map((e) => `${e.rateLimitType}=${e.utilization}`).join(", ")})`);
  else info("documented `utilization` field absent (status allowed)");
  check(withUtil.length > 0 || windows.length > 0, `utilisation available${windows.length ? ` via undocumented unifiedWindows (${windows.join(", ")})` : ""}`, "no rate-limit event carried utilisation");
  const shared = r.memoryFiles.find((f) => /claude-shared[\\/]CLAUDE\.md$/i.test(f));
  check(!!shared, "shared CLAUDE.md is loaded as a memory file", `shared CLAUDE.md missing; memory files: ${r.memoryFiles.join(", ") || "none"}`);
}

const [a, b] = runs;
if (a?.endedAt && b?.endedAt) {
  const overlap = Math.min(a.endedAt, b.endedAt) - Math.max(a.startedAt, b.startedAt);
  console.log();
  check(overlap > 0, `both sessions were in flight together for ${overlap} ms`, "sessions did not overlap");
}

// listSessions() runs in this process and takes no env option, so check whether it follows
// CLAUDE_CONFIG_DIR when set per call. If not, history needs a per-profile helper process.
console.log("\nlistSessions()");
const saved = process.env.CLAUDE_CONFIG_DIR;
const listing: Record<string, string[]> = {};
for (const p of profiles) {
  process.env.CLAUDE_CONFIG_DIR = p.configDir;
  for (const r of runs) {
    const ids = (await listSessions({ dir: scratchCwd(r.profile) })).map((s) => s.sessionId);
    listing[`${p.id} sees ${r.profile.id}`] = ids;
    const sees = !!r.sessionId && ids.includes(r.sessionId);
    const mine = r.profile.id === p.id;
    check(sees === mine, `${p.label} folder ${mine ? "lists" : "does not list"} the ${r.profile.label} session`, `${p.label} folder ${sees ? "lists" : "misses"} the ${r.profile.label} session`);
  }
}
if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
else process.env.CLAUDE_CONFIG_DIR = saved;

saveResult("concurrent", { runs: runs.map(({ profile, ...rest }) => ({ profile: profile.id, ...rest })), listing });
console.log();
