// Checks the ways Claude asks the user something, against the real CLI: AskUserQuestion
// (single, multi-select and free-text answers) in a code chat, a plain chat and bypass mode,
// and ExitPlanMode approval switching the mode. A few short Haiku turns on one account.
import { query, type CanUseTool, type Options, type PermissionMode, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { bundledClaudePath } from "../src/core/binary.js";
import { cleanEnv } from "../src/core/env.js";
import { InputQueue } from "../src/core/inputQueue.js";
import { getProfile } from "../src/core/profiles.js";
import { questionAnswer, planApproval } from "../src/core/userInput.js";
import { check, info, saveResult, scratchCwd } from "./common.js";

const profile = getProfile(process.argv.slice(2).find((a) => !a.startsWith("-")) ?? "personal");
const log: unknown[] = [];

interface Run {
  asked: { toolName: string; input: Record<string, unknown>; suggestions?: unknown }[];
  toolResults: string[];
  text: string;
  modes: string[];
}

async function run(prompt: string, mode: PermissionMode, answer: CanUseTool, extra: Partial<Options> = {}): Promise<Run> {
  const out: Run = { asked: [], toolResults: [], text: "", modes: [] };
  const input = new InputQueue();
  const q = query({
    prompt: input,
    options: {
      cwd: scratchCwd(profile),
      env: cleanEnv(profile),
      pathToClaudeCodeExecutable: bundledClaudePath(),
      model: "haiku",
      permissionMode: mode,
      persistSession: false,
      canUseTool: (toolName, toolInput, opts) => {
        out.asked.push({ toolName, input: toolInput, suggestions: opts.suggestions });
        return answer(toolName, toolInput, opts);
      },
      ...extra,
    },
  });
  input.push(prompt);
  const timer = setTimeout(() => void q.interrupt(), 120_000);
  for await (const msg of q as AsyncIterable<SDKMessage>) {
    log.push(msg);
    if (msg.type === "system" && (msg.subtype === "status" || msg.subtype === "init") && msg.permissionMode) out.modes.push(msg.permissionMode);
    if (msg.type === "user" && Array.isArray(msg.message.content)) {
      for (const b of msg.message.content) {
        if (b.type === "tool_result") out.toolResults.push(typeof b.content === "string" ? b.content : JSON.stringify(b.content));
      }
    }
    if (msg.type === "assistant") for (const b of msg.message.content) if (b.type === "text") out.text += b.text;
    if (msg.type === "result") break;
  }
  clearTimeout(timer);
  input.end();
  q.close();
  return out;
}

const ASK =
  "Use the AskUserQuestion tool once, with exactly two questions: (1) single-select 'Which colour do you prefer?' " +
  "with options Red and Blue; (2) multi-select 'Which fruits do you like?' with options Apple, Pear and Mango. " +
  "After the answer, reply with one line repeating exactly what I chose and any notes I added. Do nothing else.";

type Q = { question: string; options: { label: string }[]; multiSelect?: boolean };

/** Answers the first question with an option plus a note, the multi-select one with two options. */
const answerQuestions: CanUseTool = async (toolName, input) => {
  if (toolName !== "AskUserQuestion") return { behavior: "deny", message: "Not part of this check." };
  const qs = input.questions as Q[];
  return questionAnswer(input, {
    [qs[0]!.question]: { selected: ["Blue"], notes: "navy if possible" },
    [qs[1]!.question]: { selected: ["Apple", "Mango"] },
  });
};

/** Answers with free text instead of an option. */
const answerOther: CanUseTool = async (toolName, input) => {
  if (toolName !== "AskUserQuestion") return { behavior: "deny", message: "Not part of this check." };
  const qs = input.questions as Q[];
  return questionAnswer(input, { [qs[0]!.question]: { selected: [], other: "Turquoise" }, [qs[1]!.question]: { selected: ["Pear"] } });
};

console.log(`User input checks on ${profile.label} (Haiku)`);

// 1. Code chat, default mode.
const a = await run(ASK, "default", answerQuestions);
const q1 = a.asked.find((x) => x.toolName === "AskUserQuestion");
check(!!q1, "AskUserQuestion reaches canUseTool in a code chat");
info(`question input keys: ${q1 ? Object.keys(q1.input).join(", ") : "-"}`);
info(`tool result: ${a.toolResults.join(" | ").slice(0, 300)}`);
check(/blue/i.test(a.toolResults.join(" ")) && /apple/i.test(a.toolResults.join(" ")) && /mango/i.test(a.toolResults.join(" ")), "the answers reach Claude");
check(/navy/i.test(a.toolResults.join(" ")), "the note reaches Claude");
check(/blue/i.test(a.text), "Claude repeats the answer", `Claude said: ${a.text.slice(0, 200)}`);

// 2. Free text ("Other").
const b = await run(ASK, "default", answerOther);
check(/turquoise/i.test(b.toolResults.join(" ")), "a typed 'Other' answer reaches Claude", `tool result: ${b.toolResults.join(" | ").slice(0, 300)}`);

// 3. Plain chat setup: web tools only, with AskUserQuestion offered but not pre-approved.
const c = await run(ASK, "default", answerQuestions, {
  tools: ["WebSearch", "WebFetch", "AskUserQuestion"],
  allowedTools: ["WebSearch", "WebFetch"],
  settingSources: [],
});
check(c.asked.some((x) => x.toolName === "AskUserQuestion"), "AskUserQuestion reaches canUseTool in a plain chat");
check(/blue/i.test(c.toolResults.join(" ")), "and its answers reach Claude");

// 4. Bypass mode still asks the user.
const d = await run(ASK, "bypassPermissions", answerQuestions, { allowDangerouslySkipPermissions: true });
check(d.asked.some((x) => x.toolName === "AskUserQuestion"), "AskUserQuestion still asks in bypass mode", `asked: ${d.asked.map((x) => x.toolName).join(", ") || "nothing"}`);

// 5. Plan approval switches the mode.
const e = await run(
  "Plan mode check: plan creating a file named hello.txt containing 'hi'. Don't explore; call ExitPlanMode right away with a one-line plan. After approval, stop without making the file.",
  "plan",
  async (toolName, input) => {
    if (toolName === "ExitPlanMode") return planApproval(input, "acceptEdits");
    return { behavior: "deny", message: "Not part of this check." };
  },
);
const plan = e.asked.find((x) => x.toolName === "ExitPlanMode");
check(!!plan, "ExitPlanMode reaches canUseTool");
info(`plan input keys: ${plan ? Object.keys(plan.input).join(", ") : "-"}; suggestions: ${JSON.stringify(plan?.suggestions)}`);
check(typeof plan?.input.plan === "string" && (plan.input.plan as string).length > 0, "the plan text comes with the request");
info(`modes reported: ${e.modes.join(" → ")}`);
check(e.modes.at(-1) === "acceptEdits", "approving the plan leaves the session in Accept edits");

saveResult("user-input", { runs: { a, b, c, d, e }, log });
