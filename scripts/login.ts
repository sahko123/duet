// Opens Anthropic's own login in a new terminal window, pointed at one profile's folder.
// The client never sees or stores the resulting tokens.
//   npm run login -- personal
import { ProfileManager } from "../src/core/profileManager.js";
import type { ProfileId } from "../src/core/profiles.js";

const id = process.argv[2] as ProfileId | undefined;
if (!id) {
  console.error("usage: npm run login -- <profile id, e.g. personal|work>");
  process.exit(1);
}
const profiles = new ProfileManager();
const profile = profiles.get(id);
profiles.openLogin(id).unref();
console.log(`Opened a login window for ${profile.label} (${profile.configDir}).`);
console.log(`Sign in as ${profile.expectEmail}, press a key to close the window, then run: npm run doctor`);
