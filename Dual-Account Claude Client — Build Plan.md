# Dual-Account Claude Client — Build Plan

Oct 15, 2026 · @Alex

## Goal and scope

Build a personal Electron desktop client for Windows that runs Claude Code sessions for two Claude accounts at the same time, each on its own subscription limits and in its own colour theme, with the model, effort and permission-mode controls of the official app. It is a front end over the official Claude Agent SDK and the unmodified Claude Code binary, and it never handles login tokens itself.

- **In scope:** chat and coding sessions for two profiles (Personal and Work) running side by side; a theme and account badge per profile; session history and resume per profile; the model, effort and permission-mode controls; always-visible session and weekly usage bars for both accounts; and an overview grid of every open chat.
- **Out of scope:** other users, any hosted or shared deployment, API key billing, and claude.ai web chat history. The SDK runs Claude Code sessions, which live in each profile's local config folder, not claude.ai conversations.
- **User:** Alex only, on his own Windows laptop.

## Terms of service guardrails

The client stays inside the current terms by being single-user and by never touching login tokens. Sign-in always runs through the official Claude Code login, and the client only points each session at the right config folder. Running the Agent SDK on a subscription is explicitly allowed: as of the 7 Oct 2026 update, the Agent SDK, `claude -p` and third-party apps can still use subscription limits ([help article](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)).

| Rule | What the terms say | How the client complies |
| --- | --- | --- |
| Personal use only | Subscription OAuth (Open Authorization) is for subscribers' ordinary use. Third-party developers may not offer Claude.ai login in their apps or route other users' requests through Free, Pro or Max credentials ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)) | One user, one machine. Never shared, hosted or distributed with login built in |
| Sign-in through Anthropic's own flow | Developers may not collect, store or intermediate Claude.ai credentials or session tokens ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)) | The client runs `claude auth login` in a terminal with the profile's `CLAUDE_CONFIG_DIR`. It never reads `.credentials.json` and never sets `CLAUDE_CODE_OAUTH_TOKEN` |
| Unmodified binary | Claude Code must run as published, with no authentication method removed ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)) | Uses the CLI (command-line interface) the SDK bundles. No patching, no header rewriting, no `ANTHROPIC_BASE_URL` proxy |
| Honest identification | Tools that misrepresent their identity to Anthropic's servers are prohibited ([login help page](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account)) | Sets `CLAUDE_AGENT_SDK_CLIENT_APP` to the client's own name. No user-agent overrides |
| Ordinary, individual usage | Advertised Pro and Max limits assume ordinary, individual use of Claude Code and the Agent SDK ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)) | Interactive sessions only. No round-the-clock unattended loops; stops on rate-limit events |
| Names and logos | Products can't use the Claude Code or Anthropic names or logos in their own name or logo ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)) | Own app name, icon and palette. The layout can feel familiar, but no Anthropic logos, wordmarks, fonts or copied artwork |
| Two sets of terms | Pro and Max fall under the Consumer Terms; Team falls under the Commercial Terms ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)) | Confirmed: Work's Claude admin allows the Team seat to be used from this custom client |

## Architecture

Each profile is a separate Claude Code process pointed at its own config folder, so logins, history and settings never mix. The client only chooses the folder and cleans the environment; Claude Code does the signing in.

&#91;embedded content: client architecture · two isolated profile stacks\]

Both stacks pass through the same guardrails, and each ends on its own account's limits.

- **Renderer (UI):** React app in a sandboxed renderer. Talks to the main process only through typed IPC (inter-process communication) channels; it never sees environment variables, config paths or credentials. Claude's output can carry text from web pages and files, so the renderer shows it as sanitised markdown with no raw HTML, under a strict Content Security Policy (CSP) and with Electron's renderer `sandbox` on, so injected script (cross-site scripting, XSS) can't run.
- **ProfileManager (main process):** loads `profiles.json`, audits each folder's `settings.json`, builds a clean environment per profile, and opens the official login for a profile when asked.
- **SessionManager (main process):** one `query()` per tab in streaming-input mode, which is what lets model, effort and permission mode change mid-session. Streams messages to the renderer, relays permission prompts, and forwards rate-limit events. Phase 0 checks whether `listSessions()` and the other history helpers follow the profile's folder or need a per-profile helper process.
- **AccountHelper (main process):** one hidden session per account, started with `persistSession: false`. At startup it supplies `accountInfo()` and `supportedModels()`; after that it sends `/usage` on a timer for the usage bars. It never runs a chat.
- **Guardrails:** the billing and account checks below, run before the first prompt of every session.
- **Packaging:** the SDK ships the Claude Code binary as a platform package. With electron-builder, keep it outside the asar archive (`asarUnpack`) or point `pathToClaudeCodeExecutable` at it, so the packaged app can launch it.

The core of a session in TypeScript. Note that the TypeScript SDK's `env` option replaces the child's environment rather than merging into it, so the app builds a clean copy per session without touching its own `process.env`:

```typescript
import { query, type Options, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

const BLOCKED = new Set([
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
]);

function cleanEnv(profile: Profile): Record<string, string | undefined> {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !BLOCKED.has(name)),
  );
  return {
    ...inherited,
    CLAUDE_CONFIG_DIR: profile.configDir,
    CLAUDE_AGENT_SDK_CLIENT_APP: "<your-app-name>/0.1",
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",   // card states come from Claude Code
  };
}

export function startSession(profile: Profile, input: AsyncIterable<SDKUserMessage>, resumeId?: string) {
  const options: Options = {
    cwd: profile.defaultCwd,
    env: cleanEnv(profile),                 // replaces the child env entirely
    model: profile.defaults.model,
    effort: profile.defaults.effort,
    permissionMode: profile.defaults.permissionMode, // always set; never left blank
    includePartialMessages: true,
    canUseTool: askInRenderer,               // IPC to the permission card
    resume: resumeId,                        // reopening a chat after idle close or restart
  };
  return query({ prompt: input, options });  // streaming input: setters work mid-session
}
```

## Billing guardrails

Usage stays on plan limits only if no API key ever reaches a session and usage credits stay off on both accounts. If `ANTHROPIC_API_KEY` is set, Claude Code uses it instead of the subscription even when logged in, and in non-interactive mode (which the SDK uses) it always wins ([env vars reference](https://code.claude.com/docs/en/env-vars)).

1. **Build a clean environment per session.** In the TypeScript SDK the `env` option replaces the child process's environment instead of merging with it ([TypeScript SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript)). The app copies `process.env`, drops `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN` and the Bedrock, Vertex and Foundry provider switches, then adds the profile's `CLAUDE_CONFIG_DIR`.
2. **Audit each profile's settings file.** A `settings.json` `env` block overrides the shell. At startup, read `settings.json` in each config folder and refuse to start that profile if it sets an API key, an auth token or an `apiKeyHelper`.
3. **Keep usage credits off.** With usage credits on, work continues past the plan limits at pay-as-you-go rates until the spend limit ([usage credits article](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans)). Check Settings > Usage on the personal account. On the Team seat, extra usage is the admin's setting.
4. **Watch rate-limit events.** The SDK emits a rate-limit event with a status (`allowed`, `allowed_warning`, `rejected`), the reset time, utilisation and an overage status ([Python SDK reference](https://code.claude.com/docs/en/agent-sdk/python)). Show an amber banner on a warning, stop cleanly on `rejected`, and pause the session if overage is in use.
5. **Treat cost figures as estimates.** `total_cost_usd` and `maxBudgetUsd` are client-side estimates, not a bill. Label them "equivalent API cost" in the UI.

The monthly API credits now included with Max and Team plans are a separate pool, and they don't cover usage credits in Claude or Claude Code ([usage credits article](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans)). The client never touches them because it never uses an API key.

## Stack choice

Decision: Electron with the TypeScript Agent SDK. The TypeScript SDK is the better fit for an app that mirrors Claude Code's controls: it can change model, permission mode and settings mid-session (`setModel()`, `setPermissionMode()`, `applyFlagSettings()`), and it exposes `supportedModels()` and `accountInfo()` for the pickers and the account check. `applyFlagSettings()` has no Python equivalent ([TypeScript SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript)).

| Layer | Choice | Why |
| --- | --- | --- |
| Shell | Electron + electron-builder | Web UI with a native Windows installer |
| UI | React + TypeScript + Vite | Mature pieces for chat, markdown, code highlighting and diff views |
| Agent | `@anthropic-ai/claude-agent-sdk` in the main process | Bundles a native Claude Code binary for the platform; the SDK version tracks the Claude Code version |
| IPC (inter-process communication) | `contextBridge` with typed channels, `contextIsolation` on, `nodeIntegration` off | The renderer never sees the environment, config paths or anything credential-adjacent |
| Storage | `profiles.json` plus a small store for UI preferences | No secrets stored anywhere in the app |

Pin the SDK version and re-run the test checklist before each upgrade. Because the SDK ships Claude Code inside it, an SDK upgrade is also a Claude Code upgrade, provided the bundled Claude Code doesn't update itself in between; Phase 0 checks this. The broad off switch, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, also stops the feature-flag fetching some features need, so look for a narrower updater setting first.

## Features and per-account theming

Everything that differs between the two accounts lives in one `profiles.json`, so the colours, folders, expected email and default controls can't drift apart. It holds no secrets. The accents only need to tell the two accounts apart, so any two distinct colours work; the diagrams here use placeholder colours.

```json
{
  "personal": {
    "label": "Personal",
    "expectEmail": "<your personal email>",
    "configDir": "C:\\Users\\Alex\\.claude",
    "accent": "#4A7BD0",
    "defaultCwd": "C:\\Users\\Alex\\projects",
    "defaults": { "model": "opus", "effort": "high", "permissionMode": "default" }
  },
  "work": {
    "label": "Work",
    "expectEmail": "<your work email>",
    "configDir": "C:\\Users\\Alex\\.claude-work",
    "accent": "#3FA36B",
    "defaultCwd": "C:\\Users\\Alex\\work",
    "defaults": { "model": "opus", "effort": "high", "permissionMode": "default" }
  }
}
```

- **Familiar layout.** Session sidebar grouped by profile, conversation in the middle, composer at the bottom with the model, effort and mode pickers, collapsible tool calls, inline permission cards and a diff view. Your own name, icon and colours throughout.
- **Tabs per session, coloured by profile.** Each tab's strip, title bar tint and send button use that profile's accent.
- **Account badge and check.** At startup, each account's helper session calls `accountInfo()`, and the top bar shows who's signed in. If it doesn't match `expectEmail`, that account gets a red banner and its chats can't send.
- **Streaming chat view.** Partial messages stream in, with a stop button that calls `interrupt()`.
- **Slash-command menu.** Typing `/` lists what `supportedCommands()` returns for that session.
- **History per profile.** List, resume, rename and fork sessions from that profile's folder only.
- **Login and expiry.** The login button runs `claude auth login` in a terminal with the profile's `CLAUDE_CONFIG_DIR`, so you sign in through Anthropic's own flow. When any session on a profile reports an `authentication_failed` error, the profile is marked signed out in the top bar and on its cards, with the login button right there.
- **Usage and context strip.** The usage bars described below, plus a context meter from `getContextUsage({ detail: "summary" })`, which avoids extra token-counting requests.

## Controls: model, effort and permission mode

Each tab's composer carries the same three pickers as Claude Code, and every one can change mid-session because sessions run in streaming-input mode ([TypeScript SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript)).

| Control | Choices shown | Set at start | Change mid-session |
| --- | --- | --- | --- |
| Model | Whatever `supportedModels()` returns for that account; no hard-coded model IDs | `model` | `setModel()`; applies from the next model call, even mid-turn |
| Effort | Low, medium, high, extra high (`xhigh`), max | `effort` | `applyFlagSettings({ effortLevel })`; applies on the next turn |
| Permission mode | Ask each time (`default`), accept edits, plan, auto, don't ask | `permissionMode` | `setPermissionMode()` |
| Fast mode | On or off, when the account allows it | `settings: { fastMode }` | `applyFlagSettings({ fastMode })` |

- **"Manual" and "auto".** Manual is `default`, where every risky action comes to you as a permission card. Auto is `auto`, where a model classifier reviews actions such as shell commands and network requests.
- **Always set the mode explicitly.** If `permissionMode` is left out, the session can start in auto mode ([TypeScript SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript)). Each profile stores its default.
- **Bypass stays hidden.** `bypassPermissions` also needs `allowDangerouslySkipPermissions`. Keep it behind a settings toggle, and turn the tab red while it's on.
- **Effort falls back gracefully.** `xhigh` falls back to `high` on models that don't support it ([Python SDK reference](https://code.claude.com/docs/en/agent-sdk/python)), so the picker can show the full list.
- **Remember choices per profile.** The last model, effort and mode a profile used become its defaults for new tabs.

## Usage bars

The top bar shows usage for both accounts at all times, in the overview and in the tab view: a thick bar for the 5-hour session window and a thin one for the weekly window, the same two figures as Claude's own usage page. Usage belongs to the account and is shared with claude.ai, the desktop app and your phone, so every chat on one account draws from the same bars.

&#91;embedded content: top-bar usage bars · session and weekly windows\]

No single SDK feed gives continuous usage, so three sources are layered, from fastest to most trustworthy:

| Source | What it gives | How often | Caveat |
| --- | --- | --- | --- |
| Rate-limit events | Status, reset time and window type; utilisation only sometimes | On every API response in that profile's sessions, so several times a minute while Claude works | Reports say utilisation is left out while the status is `allowed` ([GitHub issue](https://claudeissues.com/issue/41185-rate-limit-event-include-utilization-in-allowed-status)). Phase 0 checks the current SDK |
| `/usage` probe | A structured `usage_report` for the account | Starting values to tune: every 20 s while a tab is streaming, every 60 s when idle, and once after each turn | Needs a claude.ai login on a plan that isn't billed by usage ([TypeScript SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript)) |
| Local estimate | Fill between real readings, from tokens streamed in this app | Every streamed chunk | Optional, after launch. An estimate only; drawn lighter and replaced by the next real reading |

- **Account helper session.** One per profile, started with `persistSession: false` and used to send `/usage`, never inside a chat tab. At startup it also supplies `accountInfo()` and `supportedModels()`, so the top bar shows who's signed in and the pickers are filled before any chat exists. `/usage` is a local command that bypasses the query loop ([Python SDK reference](https://code.claude.com/docs/en/agent-sdk/python)), so it shouldn't spend model usage; Phase 0 confirms the bars stay still when only the helper runs.
- **Estimate calibration.** Optional, after launch. Divide the change in utilisation between two real readings by the tokens this app streamed in that interval, per model, and use that rate to advance the bar until the next reading. Usage from other devices only appears at the next probe.
- **Pace marker.** A tick at the share of the window that has already elapsed, worked out from the reset time. Fill ahead of the tick means you'll run out before the reset, which matters most with several chats running at once.
- **Colours and countdown.** Profile accent normally, amber from `allowed_warning`, red at `rejected` or when the estimate passes 100 %, with the reset countdown beside each bar.
- **Smooth but polite.** Readings arrive in steps, so the renderer tweens to each new value over a few hundred milliseconds. Keep polling at the suggested rates rather than faster; the terms assume ordinary, individual use.
- **One scale.** Rate-limit events report utilisation as a 0 to 1 fraction ([Elixir SDK docs](https://hex.pm/packages/claude_code/0.36.4/files/lib/claude_code/message/rate_limit_event.ex)), while Claude Code's status line uses 0 to 100 ([status line guide](https://wmedia.es/en/tips/claude-code-usage-limit-status-line)). Convert once, in the main process.

## Overview grid

Alongside the tab view, an Overview shows every open chat as a small page card, like Word's document picker, with both accounts' usage bars fixed in the top bar in either view. You switch between the two views with a toggle, and clicking a card opens that chat as a tab.

&#91;embedded content: overview grid · usage bars on top, one page card per chat\]

The strip on each card is the account colour; a thick amber border marks a chat waiting on you.

- **Card contents.** Session title, account strip, model and mode, a state label, and a live, shrunken preview of the latest assistant output.
- **States from Claude Code itself.** Sessions start with `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`, so the stream carries `session_state_changed` messages with the session's state ([env vars reference](https://code.claude.com/docs/en/env-vars)). A chat whose reply has finished but whose background subagents or tasks are still running stays working instead of flipping to done. Needs you is an open `canUseTool` request, answered in place on the card. Error is a failed result or a `rejected` rate limit, done means finished with nothing left running, and idle is everything else.
- **Filters.** All, needs you, working and idle, with counts, so blocked chats are one click away.
- **Shared folders.** When a new chat would work in a folder another live chat is already using, on either account, the client warns first. It offers to start the new chat in its own git worktree, a separate checkout of the same repo, so the two can't overwrite each other's edits.
- **Survives restarts.** The app stores each open chat's account, session ID, folder and title. On launch the overview brings the cards back, and each chat's process starts again with `resume` only when you open it.
- **Notifications.** When a chat starts needing you, finishes or fails while the window isn't focused, a Windows notification names the chat and account; clicking it opens that chat.
- **Light on resources.** Each live chat is its own Claude Code process; a prewarmed spare alone holds roughly 230 to 260 MB ([TypeScript SDK reference](https://code.claude.com/docs/en/agent-sdk/typescript)). Chats idle longer than a set time are closed with `close()` and resumed with `resume` when you open them, so the card stays but the process doesn't. A cap on live processes closes the longest-idle chat first when a new one opens; Phase 1 measures real memory per process to set it.
- **Throttled previews.** Previews redraw a few times a second at most, so a grid full of streaming chats stays smooth.
- **New chat card.** The last card starts a chat on either account, using that profile's default model, effort and mode.

## Shared instructions (CLAUDE.md)

One master file holds the instructions both accounts follow, and each profile's own CLAUDE.md is a short stub that imports it. A CLAUDE.md can pull in other files with `@path` imports, including home-directory and absolute paths, and imports in user-level CLAUDE.md files load without the external-import approval prompt ([memory docs](https://code.claude.com/docs/en/memory)).

```text
C:\Users\Alex\claude-shared\CLAUDE.md      <- the one file you edit
C:\Users\Alex\.claude\CLAUDE.md            <- personal stub
C:\Users\Alex\.claude-work\CLAUDE.md     <- Work stub
```

Each stub:

```markdown
@~/claude-shared/CLAUDE.md

## This account only
- Notes that apply to this account alone, if any
```

- **Project CLAUDE.md files are already shared** because they live in the repo, so this only matters for your user-level instructions.
- **Stub rather than symlink.** A symlink also works, but on Windows creating one needs Administrator rights or Developer Mode, and a stub leaves room for per-account lines.
- **Keep `settingSources` at its default** (or include `"user"`), otherwise the SDK skips the user-level CLAUDE.md.
- **Auto memory stays per account.** It lives under each config folder's `projects/` directory, which keeps Work notes out of the personal account. `autoMemoryDirectory` can point both at one folder, but separate is the safer default.
- **Phase 0 check:** run `/context` in each profile and confirm the shared file is listed under Memory files.

## Phased milestones

Phase 0 is the gate: if two config folders don't give two independent logins on Windows, the rest of the plan changes.

1. **Phase 0: prove isolation (no UI).** Two terminals, a different `CLAUDE_CONFIG_DIR` in each, one account signed in to each. Check that:
   - both accounts answer `claude -p` at the same time, and `/status` shows the right account in each
   - each login is stored inside its own folder, and a stray `ANTHROPIC_API_KEY` really does take over
   - `/context` lists the shared CLAUDE.md in both
   - `accountInfo()`, called from a tiny Node script, returns the fields the account check needs
   - rate-limit events carry utilisation, `/usage` returns a report on both accounts, and the probe alone doesn't use any
   - `listSessions()` follows each profile's folder
   - the bundled binary finds a shell: Git Bash on the PATH, or set via `CLAUDE_CODE_GIT_BASH_PATH`
   - the bundled Claude Code doesn't update itself behind a pinned SDK
   - Exit: both accounts answer at the same time, each on its own email, with no API key involved.
2. **Phase 1: headless core.** Node and TypeScript only: `ProfileManager` (loads `profiles.json`, builds clean environments, audits settings files), `AccountHelper` (one hidden session per account for `accountInfo()`, `supportedModels()` and `/usage`) and `SessionManager` (one streaming-input `query()` per session).
   - Exit: one Node process runs a Personal and an Work session concurrently, both helpers report the right account and a usage reading, and `setModel()` works mid-session.
3. **Phase 2: Electron shell.** Main, preload and renderer; typed IPC; profile-coloured tabs; streaming chat view; stop button; login button; always-visible usage bars for both accounts, fed by the `/usage` probe and rate-limit events.
   - Exit: usable day to day for chat on both accounts.
4. **Phase 3: controls and coding.** Model, effort and mode pickers; slash-command menu; permission cards; tool-call and diff rendering; session list with resume; the overview grid with live previews, state filters and in-place permission answers; the shared-folder warning with its worktree offer; restoring open chats after a restart; Windows notifications.
   - Exit: a real coding task on an Work repo finishes inside the client, with a model and mode switch along the way.
5. **Phase 4: guardrails and usage.** Expired-login handling, optional usage estimate between readings, rate-limit banner, stop on `rejected`, overage pause, account-mismatch block, settings audit at every launch, context meter.
   - Exit: every checklist item except the packaged-build checks passes.
6. **Phase 5: polish and packaging.** Own name and icon, electron-builder Windows installer with the Claude Code binary unpacked from the asar archive, pinned SDK version, a note to re-read the terms pages on each upgrade.
   - Exit: the packaged build installs and runs from a clean Windows user account, and the full checklist passes.

## Testing and verification checklist

Run everything except the packaged-build checks at the end of Phase 4, the full list at the end of Phase 5, and the full list again before every SDK upgrade.

- [ ] Each profile's session reports the expected account through `accountInfo()`
- [ ] With `ANTHROPIC_API_KEY` set in the Windows user environment, the child environment leaves it out and the session still runs on the subscription
- [ ] A profile whose `settings.json` sets an API key or `apiKeyHelper` refuses to start
- [ ] Two sessions on different profiles stream at the same time with no cross-talk
- [ ] Logging out of one profile leaves the other signed in
- [ ] An expired login marks that profile signed out in the top bar and on its cards, and the login button restores it
- [ ] The top bar shows each signed-in account and the pickers are filled before any chat is opened
- [ ] Model, effort and mode changes take effect mid-session and show on the tab
- [ ] A new session starts in the profile's chosen mode, never in auto by accident
- [ ] Bypass mode can't be selected unless the settings toggle is on
- [ ] Usage bars for both accounts stay visible in both the overview and the tab view
- [ ] The bars update after each `/usage` reading and on rate-limit events while Claude works
- [ ] Usage spent on claude.ai or the phone shows up on the bars at the next probe
- [ ] The probe session alone doesn't move the bars
- [ ] Overview cards follow `session_state_changed`, including a chat that stays working while background tasks run after its reply
- [ ] Allowing or denying from a card resolves the same request the tab would show
- [ ] Starting a second chat in a folder that's already in use warns first and can open a worktree instead
- [ ] Closing and reopening the app brings back every card, and each chat resumes when opened
- [ ] A chat that needs you, finishes or fails while the window is in the background raises a Windows notification that opens it
- [ ] An idle chat's process closes after the set time and resumes cleanly when its card is opened
- [ ] Opening a chat past the live-process cap closes the longest-idle one first
- [ ] Ten streaming chats in the overview stay smooth
- [ ] Assistant output containing HTML or script renders as inert text
- [ ] A rate-limit warning shows the amber banner; `rejected` stops the session cleanly with the reset time
- [ ] Usage credits are confirmed off in Settings > Usage on the personal account
- [ ] A code search finds no reads of `.credentials.json`, no `CLAUDE_CODE_OAUTH_TOKEN` and no `ANTHROPIC_BASE_URL`
- [ ] The renderer has no access to Node, the environment or config paths
- [ ] The User-Agent identifies the client by its own name
- [ ] Packaged build: launches the bundled Claude Code binary and runs a shell command on a clean Windows account
- [ ] Packaged build: Claude Code stays at the version the pinned SDK ships

## Risks and open questions

The biggest risk is the terms moving, not the code. The subscription rules for SDK use changed twice in 2026: a separate SDK credit pool was announced, then paused on 15 Jun, and monthly API credits were added on 7 Oct ([help article](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)).

- **Terms change.** Re-read the help article and the [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance) on every SDK upgrade, and before using the client for anything beyond personal use.
- **Look-alike UI.** A familiar layout is fine; Anthropic's name, logos, fonts or copied artwork are not. Keep the client visibly your own.
- **Login expiry.** Some users report subscription logins expiring after roughly 8 hours ([GitHub issue](https://github.com/anthropics/claude-code/issues/72017)). The client catches the `authentication_failed` error and offers the login button, without handling tokens itself.
- **Untrusted output.** Claude's replies can quote web pages and files written by others. Sanitised rendering, a strict CSP and the renderer sandbox keep that text inert.
- **Memory.** Every live chat is a separate Claude Code process, plus one account helper session per account. The live-process cap and idle closing keep this bounded; Phase 1 sets the numbers from measurements.
- **Shell on Windows.** Claude Code on Windows looks for Git Bash, and `CLAUDE_CODE_GIT_BASH_PATH` points it at one that isn't on the PATH ([env vars reference](https://code.claude.com/docs/en/env-vars)). Phase 0 and the clean-install test confirm it works.
- **SDK churn.** The SDK moves with every Claude Code release; pinning the version and re-running the checklist keeps upgrades deliberate.
- **Credential storage on Windows.** Phase 0 confirms each config folder really holds its own login; if not, the profile model needs rethinking before Phase 1.

Open questions:

- Which fields does `accountInfo()` return? Phase 0 answers this; the account check depends on it.
- Does `/usage` return a `usage_report` for the Work Team seat? If that seat is billed by usage, the report is left out, and its bars have to rely on rate-limit events alone.

## Sources

- [Legal and compliance, Claude Code docs](https://code.claude.com/docs/en/legal-and-compliance)
- [Use the Claude Agent SDK with your Claude plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
- [Log in to your Claude account](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account)
- [Environment variables, Claude Code docs](https://code.claude.com/docs/en/env-vars)
- [Agent SDK reference, TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript)
- [Agent SDK reference, Python](https://code.claude.com/docs/en/agent-sdk/python)
- [How Claude remembers your project (CLAUDE.md and imports)](https://code.claude.com/docs/en/memory)
- [Manage usage credits for paid Claude plans](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans)
- [GitHub issue: subscription login expiry](https://github.com/anthropics/claude-code/issues/72017)
- [GitHub issue: utilisation missing from rate-limit events at "allowed"](https://claudeissues.com/issue/41185-rate-limit-event-include-utilization-in-allowed-status)
- [Elixir Agent SDK docs: rate-limit event fields](https://hex.pm/packages/claude_code/0.36.4/files/lib/claude_code/message/rate_limit_event.ex)
- [Status line usage bars guide](https://wmedia.es/en/tips/claude-code-usage-limit-status-line)
