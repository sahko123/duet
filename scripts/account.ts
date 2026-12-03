// What accountInfo() returns, the model list, and whether /usage gives a report
// on each account without moving the bars itself.
//   npm run account                  (both profiles)
//   npm run account -- work --gap=90
import type { SDKUsageReport } from "@anthropic-ai/claude-agent-sdk";
import { bad, check, info, profilesFromArgs, saveResult } from "./common.js";
import { openHelper } from "./probe.js";

const gapArg = process.argv.find((a) => a.startsWith("--gap="));
const GAP_S = gapArg ? Number(gapArg.slice(6)) : 45;

const rows = (r?: SDKUsageReport) =>
  (r?.rate_limits?.limits ?? []).map((l) => `${l.group}/${l.kind}${l.scope?.model ? `(${l.scope.model.display_name})` : ""}=${l.percent}%`);

const results: Record<string, unknown> = {};
await Promise.all(
  profilesFromArgs().map(async (p) => {
    const helper = await openHelper(p);
    try {
      const account = await helper.accountInfo();
      const models = await helper.supportedModels();
      const first = await helper.usage();
      await new Promise((r) => setTimeout(r, GAP_S * 1000));
      const second = await helper.usage();
      results[p.id] = { account, models, usage: [first, second], rateLimits: helper.rateLimits };

      // Printed only once everything is in, so the two accounts don't interleave.
      console.log(`\n${p.label}`);
      info(`accountInfo(): ${JSON.stringify(account)}`);
      check(account.email?.toLowerCase() === p.expectEmail.toLowerCase(), `email ${account.email} matches expectEmail`, `email ${account.email} != expected ${p.expectEmail}`);
      check(!account.apiKeySource || account.apiKeySource === "none", `no API key source (tokenSource ${account.tokenSource})`, `apiKeySource is ${account.apiKeySource}`);
      check(account.apiProvider === undefined || account.apiProvider === "firstParty", `provider ${account.apiProvider ?? "firstParty"}`);
      info(`supportedModels(): ${models.map((m) => `${m.value}${m.supportedEffortLevels ? `[${m.supportedEffortLevels.join("/")}]` : ""}`).join(", ")}`);
      if (check(!!first.report, "/usage returned a usage_report", "/usage returned no usage_report (usage-billed seat or old CLI?)")) {
        info(`reading 1: ${rows(first.report).join("  ") || "(no rows)"}`);
        info(`reading 2 (+${GAP_S}s): ${rows(second.report).join("  ") || "(no rows)"}`);
        check(JSON.stringify(rows(first.report)) === JSON.stringify(rows(second.report)), "two probes alone left the bars unchanged", "bars moved between probes (other devices in use, or the probe costs usage)");
        const extra = first.report?.rate_limits?.extra_usage;
        if (extra) check(!extra.is_enabled, "usage credits (extra usage) are off", `usage credits are ON: ${JSON.stringify(extra)}`);
        else info("no extra-usage block in the report");
      } else if (first.text) {
        info(`/usage text: ${first.text.slice(0, 400)}`);
      }
      info(`rate-limit events seen by helper: ${helper.rateLimits.length}`);
    } catch (err) {
      console.log(`\n${p.label}`);
      bad(`helper failed: ${(err as Error).message}`);
      results[p.id] = { error: (err as Error).message };
    } finally {
      await helper.close();
    }
  }),
);
saveResult("account", results);
console.log();
