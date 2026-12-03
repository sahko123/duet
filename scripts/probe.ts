import { query, type AccountInfo, type ModelInfo, type SDKMessage, type SDKRateLimitInfo, type SDKUsageReport } from "@anthropic-ai/claude-agent-sdk";
import { bundledClaudePath } from "../src/core/binary.js";
import { cleanEnv } from "../src/core/env.js";
import { InputQueue } from "../src/core/inputQueue.js";
import type { Profile } from "../src/core/profiles.js";
import { scratchCwd } from "./common.js";

/** The AccountHelper shape from the plan: a hidden, non-persisted session that never chats. */
export async function openHelper(profile: Profile) {
  const input = new InputQueue();
  const q = query({
    prompt: input,
    options: {
      cwd: scratchCwd(profile),
      env: cleanEnv(profile),
      pathToClaudeCodeExecutable: bundledClaudePath(),
      permissionMode: "default",
      persistSession: false,
    },
  });

  const waiters: Array<(m: SDKMessage) => boolean> = [];
  const rateLimits: SDKRateLimitInfo[] = [];
  const pump = (async () => {
    for await (const msg of q) {
      if (msg.type === "rate_limit_event") rateLimits.push(msg.rate_limit_info);
      for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i]!(msg)) waiters.splice(i, 1);
    }
  })();

  async function usage(timeoutMs = 60_000): Promise<{ report?: SDKUsageReport; text?: string }> {
    let text: string | undefined;
    const done = new Promise<{ report?: SDKUsageReport; text?: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("/usage timed out")), timeoutMs);
      waiters.push((m) => {
        const report = (m as { usage_report?: SDKUsageReport }).usage_report;
        if (m.type === "system" && m.subtype === "local_command_output") text = m.content;
        if (report || m.type === "result") {
          clearTimeout(timer);
          resolve({ report, text });
          return true;
        }
        return false;
      });
    });
    input.push("/usage");
    return done;
  }

  return {
    accountInfo: (): Promise<AccountInfo> => q.accountInfo(),
    supportedModels: (): Promise<ModelInfo[]> => q.supportedModels(),
    usage,
    rateLimits,
    async close() {
      input.end();
      q.close();
      await pump.catch(() => {});
    },
  };
}
