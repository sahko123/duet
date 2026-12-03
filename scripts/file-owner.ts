// Which chat a new image belongs to when several are working, without the app or any account:
// a turn's gallery must show what that chat made, not what another chat in the same folder,
// or one working inside it, made at the same time.
//   npm run file-owner
import { claimOf, namedIn } from "../src/main/fileOwner.js";
import { check } from "./common.js";

let failed = false;
const same = (got: unknown, want: unknown, what: string) => {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  check(pass, what, `${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  failed ||= !pass;
};

const parent = "C:\\Users\\me\\Documents\\Work";
const child = "C:\\Users\\me\\Documents\\Work\\dashboard";
const other = "C:\\Users\\me\\Documents\\elsewhere";
const inChild = `${child}\\charts\\plot.png`;
const inParent = `${parent}\\notes\\diagram.png`;

console.log("\nWho made it");
same(claimOf(inParent, parent, []), "mine", "no other chat working: it's this chat's");
same(claimOf(inParent, parent, [other]), "mine", "a chat working somewhere unrelated changes nothing");
same(claimOf(inChild, parent, [child]), "theirs", "a chat working in a subfolder owns what appears there, not the chat above it");
same(claimOf(inChild, child, [parent]), "mine", "and the subfolder's chat keeps it while the one above works too");
same(claimOf(inParent, parent, [child]), "mine", "outside the subfolder, the chat above still owns it");
same(claimOf(inParent, parent, [parent]), "shared", "two chats in one folder: neither can claim it on sight");
same(claimOf(inParent, parent.toLowerCase(), [parent]), "shared", "folders compare without case");
same(claimOf(`${parent}x\\a.png`, parent, [`${parent}x`]), "mine", "a look-alike sibling folder is not a subfolder");

console.log("\nShared folders: only what the turn named");
const mentions = JSON.stringify({ command: "python plot.py --out charts\\Plot.png" }).toLowerCase();
same(namedIn(inChild, mentions), true, "a file its shell command named is this turn's (any case)");
same(namedIn(inParent, mentions), false, "a file it never named is not");

console.log();
if (failed) process.exitCode = 1;
