// Proves a stray ANTHROPIC_API_KEY really does take over from the subscription login,
// which is why cleanEnv must drop it. Uses a deliberately invalid dummy key, so nothing is billed.
//   npm run apikey-takeover -- personal
import { query } from "@anthropic-ai/claude-agent-sdk";
import { bundledClaudePath } from "../src/core/binary.js";
import { cleanEnv } from "../src/core/env.js";
import { InputQueue } from "../src/core/inputQueue.js";
import { check, info, profilesFromArgs, scratchCwd } from "./common.js";

const DUMMY_KEY = "sk-ant-api03-duet-dummy-key-not-real";

for (const p of profilesFromArgs().slice(0, 1)) {
  console.log(`\n${p.label} with a dummy ANTHROPIC_API_KEY injected`);
  const input = new InputQueue();
  const q = query({
    prompt: input,
    options: {
      cwd: scratchCwd(p),
      env: { ...cleanEnv(p), ANTHROPIC_API_KEY: DUMMY_KEY },
      pathToClaudeCodeExecutable: bundledClaudePath(),
      permissionMode: "default",
      persistSession: false,
      model: "haiku",
      maxTurns: 1,
    },
  });
  const account = await q.accountInfo();
  info(`accountInfo(): ${JSON.stringify(account)}`);
  input.push("Reply with exactly: ok");
  let outcome = "";
  try {
    for await (const msg of q) {
      if (msg.type === "assistant" && msg.error) outcome = `assistant error ${msg.error}`;
      if (msg.type === "result") {
        outcome ||= `result ${msg.subtype}${msg.is_error ? " (error)" : ""}`;
        input.end();
      }
    }
  } catch (err) {
    outcome ||= `threw: ${(err as Error).message}`;
  } finally {
    q.close();
  }
  info(`outcome: ${outcome}`);
  check(!!account.apiKeySource && account.apiKeySource !== "none", `the key took over (apiKeySource ${account.apiKeySource})`, "the key did not take over; the subscription was used");
}
console.log();
