# Headless checks

Command-line checks that run without the app. Run them from the project folder in a plain terminal (not one started by Claude, whose `CLAUDE_*` variables `cleanEnv` would strip anyway).

1. `npm run doctor` — checks the toolchain, the pinned binary, the environment, the settings audit and the shared CLAUDE.md, plus whether each profile is signed in. No model calls.
2. `npm run login -- personal`, then `npm run login -- work` — each opens Anthropic's own login in a new window, pointed at that profile's folder. Then run `npm run doctor` again.
3. `npm run account` — `accountInfo()`, `supportedModels()`, two `/usage` probes 45 s apart (`--gap=90` to change), and whether usage credits are off.
4. `npm run concurrent` — one Haiku prompt per account at the same time; checks rate-limit utilisation, `session_state_changed`, the shared CLAUDE.md, and `listSessions()` per folder.
5. `npm run apikey-takeover -- personal` — injects a dummy, invalid `ANTHROPIC_API_KEY` to confirm a stray key takes over (nothing is billed).
6. `npm run guardrails` — the settings audit refuses a bad profile, the code never touches credentials or reroutes traffic, and requests carry Duet's own client name.
7. `npm run folders` — moving a project's history to a renamed or moved folder, in a throwaway config folder (no account or model calls): the SDK must find each session in its new place.
8. `npm run user-input` — Claude's multiple-choice questions and plan approval against the real CLI (a few Haiku turns on one account, `personal` unless named): answers, notes and typed answers must reach Claude, and approving a plan must leave plan mode.
9. `npm run attachments` — an image, a PDF and a text file sent with a message must reach Claude in a project chat and a plain chat, and reading an image must return an image block (a few Haiku turns, `personal` unless named).
10. `npm run docx` — Duet's Word reader, no model: a built .docx must read as the expected text, and real .docx files under Documents, Downloads and Desktop must read (or fail with a plain reason), with no markup left over. Prints only counts and error messages.
11. `npm run rewind` — rewinding against the real CLI: our message ids are kept, file checkpoints restore (after a restart and in a fork too), and a fork stops just before a message.
12. `npm run activity -- personal --todo` — what Claude Code sends while it works: the task-list tool with the todo switch on, subagent `task_*` events, and a background shell's id, output file and Stop. Prints a digest; the raw log goes to `results/activity.json`.
13. `npm run file-owner` — which chat a new image belongs to when several are working (one in another's subfolder, two in one folder), no app or account.
14. `npm run presets` — the preset block sent ahead of a message round-trips, and a conversation read back shows the preset beside your words, never in them (no app or account).
15. `npm run mcp` — the MCP servers each account's chats see, and their status (no model call). `npm run mcp-elicit` — a fixture MCP server (`fixtures/elicit-server.mjs`) asks for a form; the answer must reach it.
16. `npm run folder-colors` — tab colours per project folder (no app or account): a picked colour is kept across a restart, automatic colours differ from the open folders' and stay with their folder, colours follow a renamed folder, a damaged or hand-edited file can't break anything, prefs from an older Duet turn automatic colours off, and a worktree or subfolder shares its repo's colour.
17. `npm run doctor` once more — the binary hash must be unchanged (no self-update).

`common.ts` and `probe.ts` are shared helpers. Raw results land in `scripts/results/` and sessions run in `scripts/.scratch/` (both git-ignored).

Pass: both accounts answer at the same time, each on its own email, with no API key involved.
