// Lists the MCP servers a Duet project chat sees on each account (no model call): their
// status, scope and tool counts, as Claude Code reports them at startup.
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { bundledClaudePath } from "../src/core/binary.js";
import { cleanEnv } from "../src/core/env.js";
import { InputQueue } from "../src/core/inputQueue.js";
import { info, profilesFromArgs, saveResult, scratchCwd } from "./common.js";

const out: Record<string, unknown> = {};
for (const profile of profilesFromArgs()) {
  const input = new InputQueue();
  const q = query({ prompt: input, options: { cwd: scratchCwd(profile), env: cleanEnv(profile), pathToClaudeCodeExecutable: bundledClaudePath(), persistSession: false } });
  const pump = (async () => {
    for await (const _m of q as AsyncIterable<SDKMessage>) {
      // drain
    }
  })();
  // Servers connect in the background; give them a moment.
  await new Promise((r) => setTimeout(r, 8000));
  const status = await q.mcpServerStatus();
  out[profile.id] = status;
  console.log(`${profile.label}:`);
  for (const s of status) info(`${s.name} · ${s.status} · scope ${s.scope ?? "?"} · source ${s.source ?? "?"} · ${s.tools?.length ?? 0} tools${s.error ? ` · ${s.error}` : ""}`);
  if (!status.length) info("(no MCP servers)");
  input.end();
  q.close();
  await pump.catch(() => {});
}
saveResult("mcp", out);
