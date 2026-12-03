// Checks what rewinding relies on, against the real CLI: our own uuid on a sent message is
// kept in the transcript, file checkpoints restore a file to how it was before a message
// (also after the process restarts, as a sleeping chat does), and a fork can stop just
// before a message. A few Haiku turns on one account, in a scratch folder.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { forkSession, getSessionMessages, query, type Query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { bundledClaudePath } from "../src/core/binary.js";
import { cleanEnv } from "../src/core/env.js";
import { InputQueue } from "../src/core/inputQueue.js";
import { getProfile } from "../src/core/profiles.js";
import { check, info, saveResult, scratchCwd } from "./common.js";

const profile = getProfile(process.argv.slice(2).find((a) => !a.startsWith("-")) ?? "personal");
const cwd = scratchCwd(profile);
const file = join(cwd, "rewind-probe.txt");
rmSync(file, { force: true });
// The SDK's session-file helpers read this process's CLAUDE_CONFIG_DIR.
process.env.CLAUDE_CONFIG_DIR = profile.configDir;
const log: unknown[] = [];

function open(resume?: string) {
  const input = new InputQueue();
  const q: Query = query({
    prompt: input,
    options: {
      cwd,
      env: cleanEnv(profile),
      pathToClaudeCodeExecutable: bundledClaudePath(),
      model: "haiku",
      permissionMode: "acceptEdits",
      enableFileCheckpointing: true,
      resume,
    },
  });
  const it = (q as AsyncIterable<SDKMessage>)[Symbol.asyncIterator]();
  let sessionId: string | undefined;
  async function turn(text: string, uuid: string) {
    input.push(text, uuid);
    for (;;) {
      const { value, done } = await it.next();
      if (done) throw new Error("process ended");
      log.push(value);
      if (value.session_id) sessionId = value.session_id;
      if (value.type === "result") return value;
    }
  }
  return { q, turn, sessionId: () => sessionId, close: () => (input.end(), q.close()) };
}

console.log(`Rewind checks on ${profile.label} (Haiku)`);
const A = randomUUID();
const B = randomUUID();
const s1 = open();
await s1.turn(`Use the Write tool to create rewind-probe.txt in the current folder containing exactly: one`, A);
await s1.turn(`Use the Write tool to overwrite rewind-probe.txt so it contains exactly: two`, B);
check(readFileSync(file, "utf8").trim() === "two", "two turns wrote the file (now 'two')");
const preview = await s1.q.rewindFiles(B, { dryRun: true });
info(`dry run to before the second message: ${JSON.stringify(preview)}`);
check(preview.canRewind && !!preview.filesChanged?.some((f) => f.endsWith("rewind-probe.txt")), "a dry run lists the file");
check(readFileSync(file, "utf8").trim() === "two", "a dry run changes nothing");
const done = await s1.q.rewindFiles(B);
info(`rewind: ${JSON.stringify(done)}`);
check(readFileSync(file, "utf8").trim() === "one", "rewinding to the second message restores 'one'");
const sessionId = s1.sessionId()!;
s1.close();
await new Promise((r) => setTimeout(r, 1500));

// A sleeping chat comes back as a resumed process: its checkpoints must still work.
const s2 = open(sessionId);
await s2.turn("Reply with just: ok", randomUUID());
const back = await s2.q.rewindFiles(A);
info(`rewind after resume, to the first message: ${JSON.stringify(back)}`);
check(back.canRewind && !existsSync(file), "after a restart, rewinding to the first message removes the file it created");
s2.close();
await new Promise((r) => setTimeout(r, 1500));

const messages = await getSessionMessages(sessionId, { dir: cwd });
const users = messages.filter((m) => m.type === "user");
check(users.some((m) => m.uuid === A) && users.some((m) => m.uuid === B), "our uuids are kept in the transcript");
const iB = messages.findIndex((m) => m.uuid === B);
const before = messages[iB - 1];
info(`message before the second prompt: ${before?.type} ${before?.uuid}`);
const fork = await forkSession(sessionId, { dir: cwd, upToMessageId: before!.uuid });
const forked = await getSessionMessages(fork.sessionId, { dir: cwd });
const forkedText = JSON.stringify(forked.map((m) => m.message));
check(forkedText.includes("exactly: one") && !forkedText.includes("exactly: two"), "a fork up to the message before stops there");
info(`fork: ${forked.length} messages (original ${messages.length})`);

saveResult("rewind", { sessionId, fork, log });

// A retried message lives in a fork (the chat was pointed at it): its own checkpoints must work.
const s3 = open(fork.sessionId);
const C = randomUUID();
await s3.turn(`Use the Write tool to overwrite rewind-probe.txt so it contains exactly: three`, C);
info(`file after the turn in the fork: ${existsSync(file) ? readFileSync(file, "utf8").trim() : "(missing)"}`);
const dry3 = await s3.q.rewindFiles(C, { dryRun: true });
info(`fork dry run: ${JSON.stringify(dry3)}`);
const real3 = await s3.q.rewindFiles(C);
info(`fork rewind: ${JSON.stringify(real3)}`);
check(real3.canRewind, "a message sent in a fork can be rewound");
s3.close();
