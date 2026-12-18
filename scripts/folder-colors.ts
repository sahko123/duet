// Tab colours per project folder, without the app or any account: a picked colour stays with its
// folder across a restart (a fresh load of the file), automatic colours differ from the open
// folders' and keep to their folder, colours follow a renamed folder, a damaged or hand-edited
// file can't break anything, prefs saved by an older Duet turn automatic colours off, and a git
// worktree (or a subfolder) shares its repo's colour.
//   npm run folder-colors
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FOLDER_COLORS } from "../src/shared/helpers.js";
import { FolderColors } from "../src/main/folderColors.js";
import { Store } from "../src/main/store.js";
import { addWorktree, repoOf } from "../src/main/worktree.js";
import { check } from "./common.js";

let failed = false;
const same = (got: unknown, want: unknown, what: string) => {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  check(pass, what, `${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  failed ||= !pass;
};
const ok = (cond: boolean, what: string) => {
  check(cond, what);
  failed ||= !cond;
};

const dir = mkdtempSync(join(tmpdir(), "duet-colors-"));
const file = join(dir, "folder-colors.json");
const saved = () => JSON.parse(readFileSync(file, "utf8")) as { picked: Record<string, string>; auto: Record<string, string> };
const TEAL = "#12b886";
const repo = "C:\\Projects\\Duet";
const none: () => string[] = () => [];

try {
  console.log("\nPicked colours");
  let colors = new FolderColors(file);
  same(colors.shown(repo, false, none), undefined, "a folder has no colour until one is picked");
  colors.pick(repo, TEAL);
  same(colors.shown(repo, false, none), { color: TEAL, auto: false }, "a picked colour shows at once");
  ok(existsSync(file), "and is saved at once");
  colors = new FolderColors(file); // a restart, or the first start after an update
  same(colors.shown(repo, false, none), { color: TEAL, auto: false }, "it's still there after a restart");
  same(colors.shown("c:/projects/duet/", false, none), { color: TEAL, auto: false }, "any spelling of the folder finds it");
  same(colors.shown(repo, true, none), { color: TEAL, auto: false }, "a picked colour wins over automatic ones");

  console.log("\nAutomatic colours");
  const others = ["C:\\Projects\\Alpha", "C:\\Projects\\Beta", "C:\\Projects\\Gamma", "C:\\Projects\\Delta", "C:\\Projects\\Epsilon"];
  const open = [repo];
  const given: string[] = [];
  for (const f of others) {
    const shown = colors.shown(f, true, () => open);
    given.push(shown?.color ?? "");
    open.push(f);
  }
  same(given.filter((c) => c === TEAL), [], "a new folder doesn't get a colour an open folder already shows");
  same(new Set(given).size, others.length, "each open folder gets a different one");
  ok(given.every((c) => FOLDER_COLORS.some((p) => p.color === c)), "all from the palette");
  same(colors.shown(others[0]!, false, none), undefined, "they're hidden while automatic colours are off");
  colors.flush();
  colors = new FolderColors(file);
  same(others.map((f) => colors.shown(f, true, none)?.color), given, "and each folder keeps its own after a restart, whatever else is open");

  console.log("\nNone and back");
  colors.pick(others[0]!, "none");
  same(colors.shown(others[0]!, true, none), undefined, "\"None\" leaves a folder uncoloured even with automatic colours on");
  colors.pick(others[0]!, null);
  same(colors.shown(others[0]!, true, none), { color: given[0], auto: true }, "going back to automatic gives the same colour as before");
  colors.pick(repo, null);
  same(colors.shown(repo, false, none), undefined, "clearing a pick with automatic colours off leaves no colour");
  colors.pick(repo, TEAL);

  console.log("\nRenamed and moved folders");
  colors.pick(join(repo, "docs"), "#fab005");
  colors.moveFolder(repo, "C:\\Projects\\Duet2");
  colors.flush();
  colors = new FolderColors(file);
  same(colors.shown("C:\\Projects\\Duet2", false, none), { color: TEAL, auto: false }, "a folder's colour follows it to its new name");
  same(colors.shown("C:\\Projects\\Duet2\\docs", false, none), { color: "#fab005", auto: false }, "so do the colours of folders inside it");
  same(colors.shown(repo, false, none), undefined, "and the old name has none left");
  colors.moveFolder("C:\\Projects\\Beta", "D:\\Elsewhere\\Beta");
  colors.flush();
  same(new FolderColors(file).shown("D:\\Elsewhere\\Beta", true, none), { color: given[1], auto: true }, "an automatic colour follows a moved folder too");

  console.log("\nDamaged and hand-edited files");
  writeFileSync(file, JSON.stringify({ picked: { "C:\\A": "#ABCDEF", "C:\\B": "red", "C:\\C": 7, "C:\\D": "none" }, auto: { "C:\\E": "none", "C:\\F": "#123456" } }));
  colors = new FolderColors(file);
  same(colors.shown("c:\\a", false, none), { color: "#abcdef", auto: false }, "any #rrggbb colour is kept (so a later palette can't drop it)");
  same([colors.shown("C:\\B", false, none), colors.shown("C:\\C", false, none), colors.shown("C:\\D", true, none)], [undefined, undefined, undefined], "other values are ignored; a kept \"none\" stays none");
  same(colors.shown("C:\\F", true, none), { color: "#123456", auto: true }, "a kept automatic colour shows");
  ok(colors.shown("C:\\E", true, none)?.auto === true, "an automatic \"none\" is ignored and a fresh colour given");
  writeFileSync(file, "{ not json");
  colors = new FolderColors(file);
  same(colors.shown(repo, false, none), undefined, "a file that can't be read starts empty");
  ok(readdirSync(dir).some((n) => n.startsWith("folder-colors.json.corrupt-")), "after being copied aside");
  colors.pick(repo, TEAL);
  same(saved().picked[repo.toLowerCase()], TEAL, "and the next pick saves a good file");

  console.log("\nSettings from an older Duet");
  const prefsDir = join(dir, "prefs");
  mkdirSync(prefsDir);
  writeFileSync(join(prefsDir, "prefs.json"), JSON.stringify({ profileDefaults: {}, settings: { allowBypass: false, idleCloseMinutes: 15, maxLiveChats: 4, remoteImages: true } }));
  const store = new Store(prefsDir);
  same(store.prefs.settings.autoFolderColors, false, "prefs without the setting load with automatic colours off");
  same(store.prefs.settings.idleCloseMinutes, 15, "and keep everything else");

  console.log("\nWhich folder a chat's colour belongs to");
  const main = join(dir, "repo");
  mkdirSync(join(main, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", main, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("-c", "user.name=Duet", "-c", "user.email=duet@example.com", "commit", "-q", "--allow-empty", "-m", "first");
  same((await repoOf(main))?.home, main, "a repo's own folder is its home");
  same((await repoOf(join(main, "src")))?.home, main, "a subfolder of it shares its home");
  const worktree = await addWorktree(main);
  same(await repoOf(worktree), { name: "repo", home: main }, "one of Duet's worktrees shares its repo's name and home");
  same(await repoOf(join(dir, "prefs")), undefined, "a folder outside any repo has none (it's its own home)");
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

console.log(failed ? "\nFAILED\n" : "\nAll passed\n");
process.exitCode = failed ? 1 : 0;
