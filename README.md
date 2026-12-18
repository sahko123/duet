# Duet

A personal Windows desktop client that runs Claude Code sessions for two Claude accounts side by side, Personal and Work by default (names set in `profiles.json`), each on its own subscription limits and in its own colour. It is a front end over the official Claude Agent SDK and the unmodified Claude Code binary the SDK ships; it never handles login tokens. The design and its terms-of-service guardrails are in [the build plan](Dual-Account%20Claude%20Client%20—%20Build%20Plan.md).

For a single user with multiple accounts. It isn't for combining the token usage of several accounts; it saves time switching between accounts, such as a work and a personal one.

## How it keeps the accounts apart

- Each profile is its own Claude Code config folder (`~\.claude-personal`, `~\.claude-work`), so logins, history and settings never mix.
- Sign-in always goes through Anthropic's own `claude auth login`, run in a console window against that folder.
- Every session gets a clean environment: inherited `ANTHROPIC_*` and `CLAUDE_*` variables are dropped, so a stray API key can't take over the subscription.
- A profile whose `settings.json` sets an API key, auth token, base URL or `apiKeyHelper` refuses to start.
- Requests identify the client as `duet/0.1` (`x-client-app` and the User-Agent suffix).

## Install

Run the newest `Duet Setup <version>.exe` from [Releases](https://github.com/sahko123/duet/releases) (or `dist\` after a local build): per-user, no admin rights. The installer is unsigned, so Windows SmartScreen may ask you to confirm.

**Updates** come by themselves after that. Duet checks this repo's releases when it starts and every 4 hours, downloads a newer version in the background, then shows a banner: **Restart to update** installs it now, or it installs silently the next time you quit. To look straight after a release, use **Settings → Check for updates**, which shows the version you're on and what the check found. Versions before 0.2.4 have no updater, so install 0.2.4 or later by hand once on each PC.

On first run Duet copies its profile template to `%APPDATA%\Duet\profiles.json`; edit that file to set your two accounts' emails (the template has placeholders), folders, colours or default model, effort and mode. Use **Sign in** in the top bar to log each account in.

## Project folders

A project chat works in a folder, and Claude Code files its history under that folder's path. If the folder is renamed, moved or deleted outside Duet, the next time a chat or saved session needs it, Duet says **Folder not found** and offers **Find folder…** instead of failing. Choose where the folder is now. Every open chat in it, both accounts' saved history for it (with the project's memory), and any `defaultCwd` in `profiles.json` inside it all move to the new path. Then whatever you were doing carries on.

Right-click a project tab for the same move done from inside Duet:

- **Rename project folder…** renames the folder (the git checkout, else the chat's folder) on disk, and everything above follows it. Chats in it are put to sleep first. Chats that are mid-turn must finish first.
- **Change project folder…** points the project at another folder without moving any files, for example after you moved it yourself.
- **Remove worktree…** (on chats in a worktree Duet made) deletes that worktree after asking, and closes its chats. It refuses while the worktree has uncommitted changes. Its `duet/<id>` branch is deleted only if fully merged, so committed work stays.

Git worktrees are reconnected after a move (`git worktree repair`), project names, which come from folder names, update, and the folder's tab colour goes with it.

### Moving one chat to another folder

A chat started in a folder of projects (`Documents\Code`, say) often makes the project's own folder as its first job. **Move chat…** in the chat's header (or **Move chat to folder…** on the tab's right-click menu) moves just that chat to work in another folder from then on:

- The conversation carries on: its saved history moves to the new folder's, and Claude is told with your next message that its working folder changed. Its shell, the tab's project name, and the folder's CLAUDE.md and settings all follow the new folder.
- Nothing on disk is moved, and other chats in the old folder, its other saved conversations and its project memory stay where they are.
- When a turn makes a new folder directly in the chat's folder, the button turns red and names it (**Move to my-app**), and the dialog offers that folder. Inside a git checkout only a new repo counts, since any other new folder is probably part of that project. Hidden, dependency and build folders never count. **Keep it here** stops the reminder.

## Files and images

Paste, drop or **Attach** files into a message:

- **Images** (PNG, JPEG, GIF, WebP, BMP; screenshots straight from the clipboard) go to Claude as images. Large ones are scaled down to 2000 px on the long edge first.
- **PDFs** up to 20 MB go as documents Claude reads, text and pages both.
- **Word documents** (.docx) go as their text: headings, paragraphs, lists and tables, without formatting or pictures. In project chats their path goes too, so Claude can open the file itself. Old .doc files can't be read: save them as .docx or PDF.
- **Text files** (code, Markdown, CSV, JSON, SVG source, …) up to 256 KB go in the message whole.
- **Anything else** (bigger files, archives, spreadsheets, folders) goes by its path in project chats, for Claude to open with its tools. Plain chats take images, PDFs, Word documents and text files only.

Pasted data with no file behind it (a screenshot) is saved under `%APPDATA%\Duet\attachments\` so it has a path too.

Images coming back are shown, never just named:

- A picture a tool returns (Claude reading an image, a screenshot) appears under the tool call.
- When a turn ends, image files it created or changed in the project folder (or wrote with its file tools anywhere) appear in a gallery with **Open** and **Show in folder**. Only that chat's: while another chat works in a subfolder, what appears there is that chat's, and in a folder two working chats share, an image counts only for the chat whose tools named it. SVGs are drawn as images, so their scripts never run.
- Images in Claude's replies show inline: embedded, local files, and web images (`![logo](https://…)`). Duet downloads web images itself, with no cookies or referrer, and checks they really are images; the page never reaches the web. Addresses on this computer or your local network stay links, as does anything that isn't an image. The site still sees the download, so **Settings → Show images from the web** turns this off and they go back to being links.

Click any image to see it full size. Duet only opens files it has shown you, and only images and PDFs; anything else is **Show in folder**.

## In a chat

- **Replies**: code is highlighted, with **Copy** on each block; maths (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`) and Mermaid diagrams are drawn. Prices like "$5 and $10" stay text. Hover a reply for **Copy** (its Markdown).
- **Reading back**: a line separates one exchange from the next, so a long chat scrolls back as distinct turns. Partway down a long reply, **↑ Start of this reply** at the top of the conversation takes you back to the message that began it.
- **Going back**: hover one of your messages for **Edit** (drop it and what followed, and put it back in the box to change and send) or, in project chats, **Rewind…** (restore the files Claude edited since, the conversation, or both). **Retry** on the last reply sends your message again; in a project chat it undoes that reply's file edits first. The branch you leave stays in History. Only edits from Claude's file tools are restored, not changes made by shell commands, and messages from before 0.1.7 have no file backups.
- **Presets**: the box to the left of the message box holds standing instructions sent ahead of your message, such as "Use CodeCruncher". Pick a saved preset from its dropdown or type your own; **Save** names it (keep the name to update it, a new name makes a new one) and **Del** removes the saved one. **Every message** keeps it on for that chat; **Next only** sends it once, then clears it. Each chat has its own, kept with its draft. On the sent message it shows as a tag (hover for the text), never mixed into your words, so Up, Edit, search and export give back only what you typed. Saved presets are shared by both accounts.
- **Context**: under the message box, how much of the context window the chat uses (for example `19k / 1M · 2%`), measured as soon as the chat starts and after every turn, and kept for after a restart. It turns amber when filling up and red when nearly full, and says so. Click it for the breakdown, the same exact count as Claude Code's `/context` (no model call): system prompt, tools, memory files, skills, MCP tools and messages, and what's kept back for autocompact.
- **Tabs** can be dragged into any order; right-click one for **Move tab left/right**, or use Ctrl+Shift+PageUp/PageDown on the open tab. The order is kept across restarts.
- **Tab colours** belong to project folders. Right-click a project tab and pick a colour under **Colour for <project>**: every tab in that project takes it, on both accounts. That includes chats in its subfolders and in its worktrees, and any chat opened there later. The colour goes on the tab's top edge and as a tint (and on its card in the Overview). The account's colour moves to a bar down the tab's left edge. A tab in bypass mode keeps its red top edge. **Settings → Give each project folder's tabs a colour automatically** (off by default) gives every other project a colour of its own, picking ones the open projects aren't using. Each folder keeps the colour it gets. A colour you pick always wins; **Auto** goes back to the automatic one and **None** turns it off for that folder. Plain chats have no folder, so they keep the account's colour. Colours are kept in `folder-colors.json` in Duet's data folder, so restarts and updates keep them, and they follow a folder that's renamed or moved through Duet (**Rename project folder…**, **Change project folder…**, **Find folder…**).
- **Drafts**: what you type and don't send stays in that chat's box when you switch tabs (a paste or Edit that finishes after you've switched goes to the chat it came from, not the open one), and after a restart (attached files last until Duet quits). A tab holding an unsent message shows ✎, and closing it asks before throwing the message away.
- **Up/Down** in the message box (Up from its first line, Down from its last) steps through your earlier messages in that chat.
- **Tasks**: in project chats Claude keeps a task list (as in the Claude Code terminal); it shows as a checklist above the box and clears with your next message once it's all done.
- **Subagents** show their progress under the Agent call. **Background** in the header lists subagents and background shells, with each shell's output and **Stop**.
- **Find** (Ctrl+F) searches the open chat; History's search box also searches inside every saved conversation on both accounts. **Export** saves a chat as Markdown.
- **MCP** in the header lists the chat's MCP servers with Reconnect and Turn off/on. claude.ai connectors that need signing in link to claude.ai's connector settings; other servers sign in with `/mcp` in the Claude Code terminal. When a server asks you something mid-call, it comes as a card with its form (or a link to open).
- **Artifacts**: HTML, SVG and React (JSX/TSX) code blocks have **Preview**, which runs them beside the chat in a sandbox: scripts run, but the preview can't reach Duet, your files or storage, open windows, or make network requests (it can load scripts and styles from cdnjs, unpkg, jsdelivr and Tailwind's CDN). React previews have React and Tailwind only. Plain chats are told they can make these.

## Develop

```bash
npm install
node node_modules/electron/install.js
npm run dev
```

Node 22 or newer and Git for Windows (Claude Code uses Git Bash) are required. Build the installer with `npm run dist`; it lands in `dist\`.

Dev runs, the self-test and the scripts read `profiles.local.json` (gitignored) when it exists, else the `profiles.json` template. Copy the template to `profiles.local.json` and put your own emails and folders in it. The self-test treats the last profile as the second account; its `exit` stage also needs `DUET_EXIT_REPO` set to the Django repo it works on.

| Command | What it does |
| --- | --- |
| `npm run dev` | The app with hot reload |
| `npm start` | The built app |
| `npm run doctor` | Checks the toolchain, binary pin, environment and both logins |
| `npm run login -- personal` | Anthropic's login for one profile, outside the app |
| `npm run typecheck` | Type-checks main, preload and renderer |
| `npm run dist` | Builds the Windows installer into `dist` |
| `npm run release` | Builds it and publishes it as a GitHub release (needs `GH_TOKEN`; CI does this) |

The checks that make up the testing checklist, and the upgrade procedure, are in [UPGRADING.md](UPGRADING.md).

### CI and releases

- **CI** (`.github/workflows/ci.yml`) runs on every pull request and every push to `master`, on Windows: typecheck, build, and the checks that need no Claude account (`guardrails`, `folders`, `docx`, `file-owner`, `presets`). The self-test and the other `scripts/` checks sign in to real accounts, so they stay on your machine.
- **Releases** (`.github/workflows/release.yml`) are built on Actions whenever `master` gets a `package.json` version that isn't released yet, so merging a version bump is the whole release:

  ```bash
  npm version 0.2.4 --no-git-tag-version   # then commit package.json and package-lock.json, PR, merge
  ```

  The workflow tags the commit `v<version>`, builds the installer and publishes it with `latest.yml` (what installed copies check) as that tag's release, using the workflow's own token. It goes straight to the release, never to Actions artifact storage. Run it again from the Actions tab (Run workflow) if a release failed partway. To publish from your machine instead, set `GH_TOKEN` to a token that can write releases here and run `npm run release`; `npm run dist` only builds.
- Dependabot keeps the workflows' actions up to date. npm packages stay pinned and are upgraded by hand.

## Layout

| Path | Contents |
| --- | --- |
| `src/core/` | Profiles, clean environments, account helpers, chat sessions (no Electron) |
| `src/main/` | Electron main process: window, typed IPC, chat registry, persistence, worktrees, project folder moves, self-test, smoke test |
| `src/preload/` | The only bridge to the renderer: typed `window.duet` channels |
| `src/renderer/` | React UI: top bar with usage, tabs, chat, overview grid, history |
| `src/shared/ipc.ts` | The IPC contract, types only |
| `scripts/` | Headless checks: doctor, login, account, concurrency, guardrails ([details](scripts/README.md)) |
| `.selftest/` | Self-test screenshots, scratch folders and app data (git-ignored) |
| `build/` | Icon and its generator |
