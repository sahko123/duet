// Presets (standing instructions sent ahead of a message), without the app or any account:
// the block round-trips, odd names and text survive, and a conversation read back from its
// transcript shows the preset on the message, never inside what you typed.
//   npm run presets
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { cleanPreset, parsePreset, presetBlock } from "../src/main/presets.js";
import { transcriptToEvents } from "../src/main/translate.js";
import { check } from "./common.js";

let failed = false;
const same = (got: unknown, want: unknown, what: string) => {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  check(pass, what, `${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  failed ||= !pass;
};

console.log("\nThe block");
const cc = { name: "CodeCruncher", text: "Use cc for code navigation before reading whole files." };
same(parsePreset(presetBlock(cc)), cc, "a named preset round-trips");
same(parsePreset(presetBlock({ text: "Be brief." })), { text: "Be brief." }, "an unnamed one too");
const odd = { name: `Plan "first" & <careful>`, text: "Line one\n\nIt mentions </preset-instructions> literally." };
same(parsePreset(presetBlock(odd)), odd, "quotes, ampersands, angle brackets and its own closing tag survive");
same(parsePreset("Use cc please"), undefined, "ordinary text is not a preset");
same(parsePreset(`<attached-file name="a.txt">\nx\n</attached-file>`), undefined, "nor is an attached file");

console.log("\nFrom the renderer");
same(cleanPreset(undefined), undefined, "no preset is fine");
same(cleanPreset({ text: "   " }), undefined, "a blank one is dropped");
same(cleanPreset({ name: "  CC ", text: "x" }), { name: "CC", text: "x" }, "the name is trimmed");
same(cleanPreset({ text: 5 }), null, "a malformed one is refused");
same(cleanPreset({ text: "x".repeat(20_001) }), null, "an oversized one is refused");

console.log("\nRead back from a transcript");
const sent = (content: unknown): SessionMessage =>
  ({ type: "user", uuid: "u1", session_id: "s", parent_tool_use_id: null, message: { role: "user", content } }) as unknown as SessionMessage;
const [withPreset] = transcriptToEvents([sent([{ type: "text", text: presetBlock(cc) }, { type: "text", text: "fix the parser" }])]);
same(withPreset, { kind: "user", id: "u1", text: "fix the parser", preset: cc }, "the message shows your words, with the preset beside them");
const [plain] = transcriptToEvents([sent("fix the parser")]);
same(plain, { kind: "user", id: "u1", text: "fix the parser" }, "a message without one is unchanged");

console.log();
if (failed) process.exitCode = 1;
