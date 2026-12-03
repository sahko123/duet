// Project folder moves, without the app or any account: path helpers, and carrying a project's
// Claude Code history to a renamed or moved folder so that the SDK (and so Claude Code's own
// resume) finds it there. Works in a throwaway config folder; real history is never touched.
//   npm run folders
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { getSessionInfo, getSessionMessages, listSessions } from "@anthropic-ai/claude-agent-sdk";
import {
  badFolderName, findMissing, foldersIn, inGitCheckout, isUnder, likelyProject, moveHistory, moveSession, newFoldersIn, projectDirName, protectedFolder, swapPrefix, withHome,
} from "../src/main/folders.js";
import { check } from "./common.js";

let failed = false;
const same = (got: unknown, want: unknown, what: string) => {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  check(pass, what, `${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  failed ||= !pass;
};

console.log("\nPaths");
same(projectDirName("C:\\Users\\me\\code\\my app"), "C--Users-me-code-my-app", "history folder name matches Claude Code's");
same(isUnder("C:\\a\\b\\c", "c:\\A\\b"), true, "a subfolder is under its folder, in any case");
same(isUnder("C:\\a\\bc", "C:\\a\\b"), false, "a look-alike sibling is not");
same(swapPrefix("C:\\a\\B\\x", "c:\\a\\b", "D:\\new"), "D:\\new\\x", "paths inside a moved folder follow it");
same([badFolderName("ok-name"), !!badFolderName("a/b"), !!badFolderName("CON"), !!badFolderName("x.")], [undefined, true, true, true], "folder names Windows refuses are refused");
same([protectedFolder("C:\\"), protectedFolder(homedir()), protectedFolder(join(homedir(), "Documents", "code"))], [true, true, false], "drives and the home folder can't be moved");
same(withHome(join(homedir(), "Documents", "x")), "~\\Documents\\x", "profiles.json keeps its ~ form");

// The long form of the path: a temp folder can come as a short 8.3 name (C:\Users\RUNNER~1\... on
// CI), which the SDK expands before working out the history folder name, so its lookups would miss.
const base = realpathSync.native(mkdtempSync(join(tmpdir(), "duet-folders-")));
try {
  mkdirSync(join(base, "x"));
  same(findMissing(join(base, "x", "gone", "sub")), { missing: join(base, "x", "gone"), existingParent: join(base, "x") }, "a missing path names the part that went");

  console.log("\nHistory");
  const cfg = join(base, "cfg");
  const projects = join(cfg, "projects");
  const from = join(base, "x", "proj");
  const to = join(base, "x", "Renamed Proj");
  mkdirSync(to, { recursive: true });
  let n = 0;
  // A minimal session in the shape Claude Code writes: one prompt, one answer.
  const session = (cwd: string, extraCwds: string[] = []) => {
    const id = `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    const dir = join(projects, projectDirName(cwd));
    mkdirSync(dir, { recursive: true });
    const at = new Date().toISOString();
    const lines = [
      { type: "user", uuid: `${id}-u`, parentUuid: null, sessionId: id, cwd, timestamp: at, message: { role: "user", content: `work in ${cwd}` } },
      ...[...extraCwds, cwd].map((c, i) => ({
        type: "assistant", uuid: `${id}-a${i}`, parentUuid: i ? `${id}-a${i - 1}` : `${id}-u`, sessionId: id, cwd: c, timestamp: at,
        message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
      })),
    ];
    writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n{torn");
    return { id, dir };
  };
  const main = session(from, [join(from, "src"), "C:\\elsewhere"]);
  mkdirSync(join(main.dir, "memory"));
  writeFileSync(join(main.dir, "memory", "MEMORY.md"), "notes");
  mkdirSync(join(main.dir, main.id, "subagents"), { recursive: true });
  const sibling = session(`${from}-old`);
  const sub = session(join(from, "sub"));

  process.env.CLAUDE_CONFIG_DIR = cfg; // the SDK's history helpers read this
  same((await getSessionInfo(main.id))?.cwd, from, "the SDK reads the session before the move");
  same(await moveHistory(cfg, from, to), 2, "two sessions moved (the look-alike sibling stays)");

  const moved = join(projects, projectDirName(to));
  same(readdirSync(moved).sort(), ["memory", main.id, `${main.id}.jsonl`].sort(), "the session, its own folder and the project memory moved");
  same(existsSync(main.dir), false, "the old history folder is gone");
  same(existsSync(join(sibling.dir, `${sibling.id}.jsonl`)), true, "the sibling's session is untouched");
  const lines = readFileSync(join(moved, `${main.id}.jsonl`), "utf8").split("\n");
  same(lines.slice(0, 4).map((l) => JSON.parse(l).cwd), [to, join(to, "src"), "C:\\elsewhere", to], "recorded folders follow; others stay");
  same(JSON.parse(lines[0]!).message.content, `work in ${from}`, "message text is left as it was");
  same(lines.at(-1), "{torn", "an unreadable line is kept byte for byte");

  same((await getSessionInfo(main.id))?.cwd, to, "getSessionInfo reports the new folder");
  same((await listSessions({ dir: to })).some((s) => s.sessionId === main.id), true, "listSessions finds it under the new folder");
  same((await getSessionMessages(main.id, { dir: to })).length > 0, true, "getSessionMessages loads it from the new folder");
  same((await getSessionInfo(sub.id))?.cwd, join(to, "sub"), "a session from a subfolder follows too");

  const lower = join(base, "x", "renamed proj");
  same(await moveHistory(cfg, to, lower), 2, "a case-only rename rewrites in place");
  same((await getSessionInfo(main.id))?.cwd, lower, "and the SDK sees the new case");

  console.log("\nMoving one chat");
  // A chat in a folder of projects made a new one inside it and moves there. Only its own
  // session goes, and only lines that ran in the old folder itself change: the new folder is
  // inside the old, so swapping the prefix would turn "code\new app" into "code\new app\new app".
  const container = join(base, "code");
  const made = join(container, "new app");
  mkdirSync(made, { recursive: true });
  const chat = session(container, [made, join(container, "other")]);
  const stay = session(container);
  mkdirSync(join(chat.dir, chat.id, "subagents"), { recursive: true });
  mkdirSync(join(chat.dir, "memory"));
  writeFileSync(join(chat.dir, "memory", "MEMORY.md"), "notes");
  same(await moveSession(cfg, chat.id, container, made), true, "the chat's session moved");
  const madeDir = join(projects, projectDirName(made));
  same(readdirSync(madeDir).sort(), [chat.id, `${chat.id}.jsonl`].sort(), "with its own folder, and nothing else");
  same(readdirSync(chat.dir).sort(), ["memory", `${stay.id}.jsonl`].sort(), "the other chat's session and the project memory stay");
  const chatLines = readFileSync(join(madeDir, `${chat.id}.jsonl`), "utf8").split("\n");
  same(chatLines.slice(0, 4).map((l) => JSON.parse(l).cwd), [made, made, join(container, "other"), made], "lines from the old folder now say the new one; no others change");
  same(chatLines.at(-1), "{torn", "an unreadable line is kept byte for byte");
  same((await getSessionInfo(chat.id))?.cwd, made, "getSessionInfo reports the new folder");
  same((await getSessionMessages(chat.id, { dir: made })).length > 0, true, "getSessionMessages loads it from the new folder, as resume will");
  same((await listSessions({ dir: container })).map((s) => s.sessionId), [stay.id], "the old folder lists only the chat that stayed");
  same(await moveSession(cfg, "00000000-0000-4000-8000-ffffffffffff", container, made), false, "a chat with no history yet has nothing to move");

  console.log("\nA folder the chat made");
  const before = foldersIn(container)!;
  for (const f of ["fresh", "node_modules", ".hidden"]) mkdirSync(join(container, f));
  same(newFoldersIn(container, before, /^(node_modules|dist)$/i), [join(container, "fresh")], "a new folder counts; hidden, dependency and existing ones don't");
  same(likelyProject(container, [join(container, "fresh")]), join(container, "fresh"), "outside git, the new folder is where the chat likely belongs");
  mkdirSync(join(container, "repo", ".git"), { recursive: true });
  same(likelyProject(container, [join(container, "fresh"), join(container, "repo")]), join(container, "repo"), "a new repo comes first");
  const checkout = join(base, "checkout");
  mkdirSync(join(checkout, ".git"), { recursive: true });
  mkdirSync(join(checkout, "docs"));
  same([inGitCheckout(join(checkout, "docs")), inGitCheckout(container)], [true, false], "a git checkout is recognised from inside it");
  same(likelyProject(checkout, [join(checkout, "docs")]), undefined, "in a checkout, a plain new folder is part of that project");
  same(likelyProject(checkout, [join(checkout, "docs"), join(container, "repo")]), join(container, "repo"), "but a new repo still counts");
} finally {
  rmSync(base, { recursive: true, force: true });
}
console.log();
if (failed) process.exitCode = 1;
