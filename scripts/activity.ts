// Shows what Claude Code sends while it works, against the real CLI: which task-list tool it
// uses and with what input, what a subagent's messages look like, and how a background shell
// is reported, read and stopped. A few Haiku turns; prints a digest, saves the raw log.
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { bundledClaudePath } from "../src/core/binary.js";
import { cleanEnv } from "../src/core/env.js";
import { InputQueue } from "../src/core/inputQueue.js";
import { getProfile } from "../src/core/profiles.js";
import { check, info, saveResult, scratchCwd } from "./common.js";

const profile = getProfile(process.argv.slice(2).find((a) => !a.startsWith("-")) ?? "personal");
const log: unknown[] = [];
const input = new InputQueue();
const q = query({
  prompt: input,
  options: {
    cwd: scratchCwd(profile),
    env: process.argv.includes("--todo") ? { ...cleanEnv(profile), CLAUDE_CODE_ENABLE_TODO_TOOLS: "1" } : cleanEnv(profile),
    pathToClaudeCodeExecutable: bundledClaudePath(),
    model: "haiku",
    permissionMode: "acceptEdits",
    persistSession: false,
    agentProgressSummaries: true,
    canUseTool: async (_name, toolInput) => ({ behavior: "allow", updatedInput: toolInput }),
  },
});
const it = (q as AsyncIterable<SDKMessage>)[Symbol.asyncIterator]();
const short = (v: unknown) => JSON.stringify(v, (k, x) => (typeof x === "string" && x.length > 160 ? `${x.slice(0, 160)}…` : x));

async function until(pred: (m: SDKMessage) => boolean, ms: number, onMsg: (m: SDKMessage) => void) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const next = await Promise.race([it.next(), new Promise<null>((r) => setTimeout(() => r(null), end - Date.now()))]);
    if (!next || next.done) return;
    log.push(next.value);
    onMsg(next.value);
    if (pred(next.value)) return;
  }
}

const tools: string[] = [];
const sub: Record<string, number> = {};
const tasks: string[] = [];
let bgTask: string | undefined;
let outputFile: string | undefined;
let agentStart: Extract<SDKMessage, { type: "system"; subtype: "task_started" }> | undefined;
const watch = (m: SDKMessage) => {
  if (m.type === "assistant") {
    for (const b of m.message.content) if (b.type === "tool_use") (m.parent_tool_use_id ? null : tools.push(`${b.name} ${short(b.input).slice(0, 220)}`));
  }
  if ("parent_tool_use_id" in m && m.parent_tool_use_id) sub[`${m.type}${"subtype" in m ? `/${m.subtype}` : ""}`] = (sub[`${m.type}${"subtype" in m ? `/${m.subtype}` : ""}`] ?? 0) + 1;
  if (m.type === "user" && m.tool_use_result !== undefined && !m.parent_tool_use_id) tasks.push(`tool_use_result ${short(m.tool_use_result).slice(0, 300)}`);
  if (m.type === "system" && /^task_|background_tasks_changed/.test(m.subtype)) {
    tasks.push(`${m.subtype} ${short(m).slice(0, 400)}`);
    if (m.subtype === "background_tasks_changed" && m.tasks.length) bgTask = m.tasks.find((t) => t.task_type.includes("bash"))?.task_id ?? bgTask;
    if (m.subtype === "task_notification") outputFile = m.output_file;
    if (m.subtype === "task_started" && m.task_type === "local_agent") agentStart = m;
  }
};

console.log(`Activity checks on ${profile.label} (Haiku)`);
input.push("Use your task list tool to plan three steps named alpha, beta and gamma, then mark each completed one by one (use no other tools). Then reply: done");
await until((m) => m.type === "result", 120_000, watch);
info(`tools: ${tools.join("\n          ")}`);
check(tools.some((t) => /^(TodoWrite|TaskCreate|TaskUpdate)/.test(t)), "a task list tool was used");
tools.length = 0;

// Since Claude Code 2.1.3xx an Agent call without run_in_background runs in the background, and a
// background subagent streams no messages of its own (only task_* events). Ask for the foreground
// so this keeps checking that path; the card under the call needs task_started's tool_use_id either way.
input.push("Use the Agent tool, with run_in_background set to false, to start a general-purpose subagent that uses Glob to count the files in the current folder. Then reply with the count.");
await until((m) => m.type === "result", 180_000, watch);
info(`tools: ${tools.join("\n          ")}`);
info(`subagent messages by type: ${JSON.stringify(sub)}`);
check(Object.keys(sub).length > 0, "subagent messages arrive with parent_tool_use_id");
check(!!agentStart?.tool_use_id, "the subagent's task_started names its Agent call", `task_started: ${short(agentStart)}`);
tools.length = 0;

input.push("Run this Bash command with run_in_background set to true, then immediately reply: started\nfor i in $(seq 1 30); do echo tick $i; sleep 1; done");
await until((m) => m.type === "result", 120_000, watch);
info(`tools: ${tools.join("\n          ")}`);
await until(() => false, 4000, watch);
info(`background task id: ${bgTask}`);
check(!!bgTask, "the background shell shows in background_tasks_changed");
if (bgTask) {
  await q.stopTask(bgTask);
  await until((m) => m.type === "system" && m.subtype === "task_notification", 15_000, watch);
}
info(`task messages:\n          ${tasks.join("\n          ")}`);
info(`output file: ${outputFile}`);
input.end();
q.close();
saveResult("activity", { log });
