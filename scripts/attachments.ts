// Checks how Claude Code takes files and gives back images, against the real CLI: a user
// message carrying an image, a PDF and an attached text file (in a project chat and a plain
// chat), and the shape of the tool result when Claude reads an image. A few Haiku turns.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { query, type Options, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { bundledClaudePath } from "../src/core/binary.js";
import { cleanEnv } from "../src/core/env.js";
import { InputQueue } from "../src/core/inputQueue.js";
import { getProfile } from "../src/core/profiles.js";
import { solidPng, textPdf } from "../src/main/testFiles.js";
import { check, info, saveResult, scratchCwd } from "./common.js";

const profile = getProfile(process.argv.slice(2).find((a) => !a.startsWith("-")) ?? "personal");
const cwd = scratchCwd(profile);
const log: unknown[] = [];

async function turn(content: SDKUserMessage["message"]["content"], extra: Partial<Options> = {}) {
  const out = { text: "", toolResults: [] as unknown[], error: undefined as string | undefined };
  const input = new InputQueue();
  const q = query({
    prompt: input,
    options: {
      cwd,
      env: cleanEnv(profile),
      pathToClaudeCodeExecutable: bundledClaudePath(),
      model: "haiku",
      permissionMode: "default",
      persistSession: false,
      canUseTool: async (name, input) => (name === "Read" ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "Not part of this check." }),
      ...extra,
    },
  });
  input.push(content);
  const timer = setTimeout(() => void q.interrupt(), 120_000);
  try {
    for await (const msg of q as AsyncIterable<SDKMessage>) {
      log.push(msg);
      if (msg.type === "user" && Array.isArray(msg.message.content)) {
        for (const b of msg.message.content) if (b.type === "tool_result") out.toolResults.push(b.content);
      }
      if (msg.type === "assistant") for (const b of msg.message.content) if (b.type === "text") out.text += b.text;
      if (msg.type === "result") {
        if (msg.is_error) out.error = msg.subtype;
        break;
      }
    }
  } catch (err) {
    out.error = (err as Error).message;
  }
  clearTimeout(timer);
  input.end();
  q.close();
  return out;
}

const png = solidPng(64, 64, [220, 20, 20]);
writeFileSync(join(cwd, "probe-red.png"), png);
const pdf = textPdf("The secret number is 4271");

const files = (): SDKUserMessage["message"]["content"] => [
  { type: "text", text: "Answer in one line: what colour is the image, what is the secret number in the PDF, and what fruit is named in the attached text file?" },
  { type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } },
  { type: "document", source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") }, title: "secret.pdf" },
  { type: "text", text: '<attached-file name="notes.txt">\nThe fruit of the day is kumquat.\n</attached-file>' },
];

console.log(`Attachment checks on ${profile.label} (Haiku)`);

const a = await turn(files());
info(`project chat reply: ${a.text.slice(0, 200)}${a.error ? ` (error: ${a.error})` : ""}`);
check(/red/i.test(a.text), "an image in the message reaches Claude (project chat)");
check(/4271/.test(a.text), "a PDF in the message reaches Claude (project chat)");
check(/kumquat/i.test(a.text), "an attached text file reaches Claude (project chat)");

const b = await turn(files(), { tools: ["WebSearch", "WebFetch"], allowedTools: ["WebSearch", "WebFetch"], settingSources: [] });
info(`plain chat reply: ${b.text.slice(0, 200)}${b.error ? ` (error: ${b.error})` : ""}`);
check(/red/i.test(b.text) && /4271/.test(b.text) && /kumquat/i.test(b.text), "all three reach Claude in a plain chat");

const c = await turn("Use the Read tool on probe-red.png in the current folder, then say its colour in one word.");
const shape = JSON.stringify(c.toolResults, (k, v) => (k === "data" && typeof v === "string" ? `<${v.length} chars>` : v));
info(`Read tool result: ${shape.slice(0, 400)}`);
check(c.toolResults.some((r) => Array.isArray(r) && r.some((x: { type?: string }) => x?.type === "image")), "reading an image returns an image block");
check(/red/i.test(c.text), "and Claude sees it");

saveResult("attachments", { a, b, c, log: log.map((m) => JSON.parse(JSON.stringify(m, (k, v) => (k === "data" && typeof v === "string" ? `<${v.length}>` : v)))) });
