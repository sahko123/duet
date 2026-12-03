// Checks MCP elicitation end to end against the real CLI: a stdio server's tool asks for a
// form, the SDK's onElicitation gets the schema, and the answer reaches the server (and so
// Claude). One Haiku turn.
import { fileURLToPath } from "node:url";
import { query, type ElicitationRequest, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { bundledClaudePath } from "../src/core/binary.js";
import { cleanEnv } from "../src/core/env.js";
import { InputQueue } from "../src/core/inputQueue.js";
import { getProfile } from "../src/core/profiles.js";
import { check, info, scratchCwd } from "./common.js";

const profile = getProfile(process.argv.slice(2).find((a) => !a.startsWith("-")) ?? "personal");
const server = fileURLToPath(new URL("./fixtures/elicit-server.mjs", import.meta.url));
let asked: ElicitationRequest | undefined;
const input = new InputQueue();
const q = query({
  prompt: input,
  options: {
    cwd: scratchCwd(profile),
    env: cleanEnv(profile),
    pathToClaudeCodeExecutable: bundledClaudePath(),
    model: "haiku",
    persistSession: false,
    mcpServers: { elicit: { type: "stdio", command: process.execPath, args: [server] } },
    canUseTool: async (_n, i) => ({ behavior: "allow", updatedInput: i }),
    onElicitation: async (req) => {
      asked = req;
      return { action: "accept", content: { colour: "green", count: 3, ok: true } };
    },
  },
});
input.push("Call the ask_preferences tool from the elicit MCP server once, then tell me exactly what it returned.");
let toolText = "";
let reply = "";
for await (const m of q as AsyncIterable<SDKMessage>) {
  if (m.type === "user" && Array.isArray(m.message.content)) {
    for (const b of m.message.content) if (b.type === "tool_result") toolText += typeof b.content === "string" ? b.content : JSON.stringify(b.content);
  }
  if (m.type === "assistant") for (const b of m.message.content) if (b.type === "text") reply += b.text;
  if (m.type === "result") break;
}
input.end();
q.close();
info(`elicitation: ${JSON.stringify(asked)?.slice(0, 400)}`);
info(`tool result: ${toolText.slice(0, 200)}`);
check(!!asked && asked.serverName === "elicit" && !!asked.requestedSchema, "onElicitation gets the server's form");
check(/action=accept/.test(toolText) && /green/.test(toolText), "the answer reaches the server");
check(/green/i.test(reply), "and Claude");
