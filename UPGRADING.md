# Upgrading the Agent SDK

The SDK ships the Claude Code binary inside it, so an SDK upgrade is also a Claude Code upgrade. Upgrades are deliberate: the version is pinned exactly in `package.json`, and nothing updates itself (`DISABLE_AUTOUPDATER=1` is set for every session).

## 1. Re-read the terms first

The subscription rules for SDK use changed several times in 2026. Before every upgrade, and before using Duet for anything beyond personal use, re-read:

- [Legal and compliance, Claude Code docs](https://code.claude.com/docs/en/legal-and-compliance)
- [Use the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
- [Log in to your Claude account](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account)

If anything there conflicts with how Duet works (one user, Anthropic's own login, unmodified binary, no API key, its own name), stop and rethink before upgrading.

## 2. Bump the pin

```bash
npm install --save-exact @anthropic-ai/claude-agent-sdk@<version>
```

Prefer a release that has been out for a couple of weeks. Check `node_modules/@anthropic-ai/claude-agent-sdk/package.json` for the `claudeCodeVersion` it ships.

## 3. Run the full checklist

| Command | Covers |
| --- | --- |
| `npm run typecheck` | The SDK's types still match how Duet uses them |
| `npm run doctor` | Toolchain, binary pin, environment, settings audit, both logins |
| `npm run account` | `accountInfo()`, models, `/usage` on both accounts, usage credits off |
| `npm run concurrent` | Both accounts at once, rate-limit fields, session states, history per folder |
| `npm run guardrails` | Settings audit refusals, code audit, client identity headers |
| `npm run folders` | Claude Code still files history where Duet moves it when a project folder is renamed or moved |
| `npm run user-input` | Claude's multiple-choice questions (options, multi-select, notes, typed answers) and plan approval, against the real CLI |
| `npm run attachments` | Images, PDFs and text files in a message reach Claude (project and plain chats); reading an image returns an image block |
| `npm run docx` | Duet's Word reader on a built document and on every .docx under Documents, Downloads and Desktop (no model call; prints only counts) |
| `npm run rewind` | Our message ids stay in the transcript; file checkpoints restore and survive a restart and a fork; a fork stops before a message |
| `npm run activity -- personal --todo` | Which task-list tool Claude uses (with `CLAUDE_CODE_ENABLE_TODO_TOOLS`), subagent `task_*` events, a background shell's id, output file and Stop |
| `npm run folder-colors` | Tab colours per folder (no app or account): kept across a restart, automatic ones distinct and kept, following a renamed folder, a damaged file, prefs from an older Duet, a worktree and subfolder sharing their repo's |
| `npm run mcp` | The MCP servers each account's chats see, with status (no model call) |
| `npm run mcp-elicit` | An MCP server's form request reaches `onElicitation` and the answer reaches the server |
| `DUET_SELFTEST=1 npm start` | UI stage 1: pickers, slash menu, diffs, overview, shared folder, history, cap |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=2 npm start` | UI stage 2: restore after restart, rename, fork, history resume |
| `ANTHROPIC_API_KEY=dummy DUET_SELFTEST=1 DUET_SELFTEST_STAGE=checks npm start` | Stray key stripped, renderer isolation, rate-limit banners, background tasks, notifications, ten chats, idle sleep |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=logout npm start` | Logout and expiry (you sign back in when asked) |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=input npm start` | Question cards, overview hand-off, plan approval switching mode, deny with feedback, questions in a plain chat |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=render npm start` | Highlighted code with Copy, inline and display maths, money left as text, a Mermaid diagram, reply Copy, web images (PNG and SVG load, local-network and non-images stay links, the setting off), drafts surviving tab switches with the ✎ marker and the discard prompt, rearranging tabs by drag, tab menu and keyboard presets beside the message box, the context size and breakdown (one short Haiku reply, for the preset; needs the internet) |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=rewind npm start` | Up/Down recall, Retry, Rewind (files and conversation), Edit back to the first message, an edited message keeping its image |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=activity npm start` | The task checklist (live, and from history), a subagent's status under its call, a background shell's output and Stop |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=search npm start` | Ctrl+F in a chat, Export to Markdown, History search inside conversations |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=mcp npm start` | The MCP panel (status, tools, off and on), an MCP form answered and declined (a fixture server from `scripts/fixtures/`) |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=artifacts npm start` | HTML, SVG and React previews, the sandbox holding (no bridge, parent, storage or network), a real chat offering one |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=files npm start` | Pasted screenshot, pasted Explorer file, dropped PDF and Word document, images Claude reads, the turn's image gallery, local images in replies, history reload, plain-chat refusals (uses your clipboard) |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=split npm start` | Split view: the split button, dragging tabs between the sides (onto a tab and onto a side's conversation), Ctrl+F and new chats on the focused side, Ctrl+\, closing the split (no turns sent) |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=images npm start` | Copy image and Save image as… from the right-click menu and the full-size view: a PNG, an SVG (copied drawn as a PNG), a big local image by relative path (the original, not its preview), checked on the clipboard and on disk (uses your clipboard; no turns sent) |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=colours npm start` | Tab colours: picked from the tab menu for every tab in the folder (a subfolder's and a worktree's too), on the Overview's cards, automatic colours from Settings, None and Auto, a bypass tab's red edge, the colour following a renamed folder and showing on a new chat there (second account only; no turns sent) |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=updates npm start` | Settings shows the version and Check for updates, which in a dev run says only the installed app updates (no account needed) |
| `DUET_SELFTEST=1 DUET_SELFTEST_STAGE=move npm start` | Move chat to folder: a Haiku turn makes a project folder in a temp folder of projects, the button turns red naming it, the tab menu entry, moving there (history under the new folder, the same conversation remembered, Claude knowing its new folder, the shell running there, the note hidden from your words), and Keep it here |

Watch for SDK changes the code depends on, especially the undocumented `unifiedWindows` field on rate-limit events (live usage bars) and `background_tasks_changed` (card states). Since 0.1.7 also: the text of `TaskCreate` results ("Task #N created") and of background `Bash` results ("Output is being written to: …"), which the checklist and the Background panel read; `CLAUDE_CODE_ENABLE_TODO_TOOLS`, which turns the task list on; and AskUserQuestion's answer checks (`npm run user-input`).

## 4. Rebuild and smoke-test the installer

```bash
npm run dist
```

Install `dist\Duet Setup <version>.exe`, then run the installed app headless:

```powershell
& "$env:LOCALAPPDATA\Programs\Duet\Duet.exe" --smoke="$env:TEMP\duet-smoke.json"
```

`pass` must be `true`: the UI renders both accounts, the binary runs from `app.asar.unpacked` at the version the SDK names with a matching checksum, and a chat runs a shell command. Do the same once from a clean Windows user account after big changes.
