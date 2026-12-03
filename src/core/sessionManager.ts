import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  listSessions,
  query,
  type CanUseTool,
  type EffortLevel,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type ElicitationRequest,
  type ElicitationResult,
  type OnElicitation,
  type Query,
  type SDKMessage,
  type SDKSessionInfo,
} from "@anthropic-ai/claude-agent-sdk";
import type { AccountHelper } from "./accountHelper.js";
import { bundledClaudePath } from "./binary.js";
import { InputQueue, type UserContent } from "./inputQueue.js";
import type { ProfileManager } from "./profileManager.js";
import type { CardState, ChatKind, PermissionAnswer, ProfileId } from "../shared/ipc.js";
import { denial, planApproval, questionAnswer } from "./userInput.js";
import { fromRateLimit, type UsageReading } from "./usage.js";

/** Overview card states (derived from Claude Code's own session_state_changed events) and chat kinds. */
export type { CardState, ChatKind };

export interface OpenOptions {
  profileId: ProfileId;
  /** Reuse an existing chat identity, e.g. when a dormant chat resumes. */
  chatId?: string;
  cwd?: string;
  resume?: string;
  model?: string;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
  /** "chat": a plain conversation with no project, like the regular Claude app. */
  kind?: ChatKind;
}

// Plain chats: no files or shell, just web lookups and multiple-choice questions, and a
// conversational prompt in place of Claude Code's coding one. They also skip filesystem
// settings, so the coding-oriented user CLAUDE.md and project settings stay out of them.
// AskUserQuestion is offered but never pre-approved: only canUseTool can collect its answers.
const CHAT_TOOLS = ["WebSearch", "WebFetch", "AskUserQuestion"];
const CHAT_ALLOWED_TOOLS = ["WebSearch", "WebFetch"];
const CHAT_SYSTEM_PROMPT =
  "You are Claude, talking with the user in a desktop chat app. This conversation is not tied to any project " +
  "folder and you have no file or shell access. Answer directly and conversationally, using Markdown where it " +
  "helps. Use web search or fetch when current or external information would help, and say where it came from. " +
  "When something visual or interactive would help (a web page, a small app or game, a chart, an illustration), write it " +
  "as one complete, self-contained ```html code block, a React component with a default export in a ```jsx block (only " +
  "React and Tailwind classes are available; no other imports), or an ```svg block: the app shows these with a Preview " +
  "button that runs them in a sandbox. The sandbox has no network access, so put any data inline.";

export interface PermissionRequest {
  requestId: string;
  chatId: string;
  toolName: string;
  input: Record<string, unknown>;
  title?: string;
  decisionReason?: string;
  blockedPath?: string;
  /** Rules Claude Code offers so this tool isn't asked about again ("always allow"). */
  suggestions?: PermissionUpdate[];
  /** Set when this is an MCP server's request for input rather than a tool permission. */
  elicitation?: ElicitationRequest;
}

export type StopReason = { kind: "rate_limited"; resetsAt?: number } | { kind: "overage"; resetsAt?: number };

type ChatEvents = {
  message: [SDKMessage];
  state: [CardState];
  permission: [PermissionRequest];
  permissionResolved: [string];
  usage: [UsageReading];
  stopped: [StopReason];
  authFailed: [];
  closed: [];
};

/** One tab: one streaming-input query(), so model, effort and mode can change mid-session. */
export class ChatSession extends EventEmitter<ChatEvents> {
  readonly chatId: string;
  sessionId?: string;
  model?: string;
  effort?: EffortLevel;
  permissionMode: PermissionMode;
  fastMode = false;
  state: CardState = "idle";
  streaming = false;
  /** Whether the Claude Code process ended by itself (crashed or exited) rather than through close(). */
  exitedOnItsOwn = false;
  /** Whether the last finished turn ended because the user pressed Stop. */
  lastTurnInterrupted = false;
  lastActive = Date.now();

  private readonly input = new InputQueue();
  private readonly q: Query;
  /** Cards waiting on the user: tool permissions, and MCP servers' requests (`elicit`). */
  private readonly pending = new Map<string, { resolve: (r: PermissionResult) => void; request: PermissionRequest; elicit?: (r: ElicitationResult) => void }>();
  private claudeState: "idle" | "running" | "requires_action" = "idle";
  /** Live background tasks (shells, subagents) that count as activity; ambient watchers don't. */
  private backgroundTasks = 0;
  private lastResultError = false;
  private hadTurn = false;
  private closed = false;
  private userInterrupted = false;
  readonly allowBypass: boolean;

  constructor(
    readonly profileId: ProfileId,
    readonly cwd: string,
    env: Record<string, string | undefined>,
    opts: { chatId?: string; resume?: string; model: string; effort: EffortLevel; permissionMode: PermissionMode; allowBypass: boolean; kind?: ChatKind },
  ) {
    super();
    this.chatId = opts.chatId ?? randomUUID();
    this.allowBypass = opts.allowBypass;
    this.model = opts.model;
    this.effort = opts.effort;
    this.permissionMode = opts.permissionMode;
    this.sessionId = opts.resume;
    this.q = query({
      prompt: this.input,
      options: {
        cwd,
        // Project chats get Claude Code's task list, as the interactive CLI has it (current
        // models only get it there, or with this switch).
        env: opts.kind === "chat" ? env : { ...env, CLAUDE_CODE_ENABLE_TODO_TOOLS: "1" },
        pathToClaudeCodeExecutable: bundledClaudePath(),
        // One-line progress for subagents, shown under their call.
        agentProgressSummaries: true,
        model: opts.model,
        effort: opts.effort,
        permissionMode: opts.permissionMode, // always set; never left blank
        // Only makes bypass selectable for this process; the mode itself is still chosen explicitly.
        allowDangerouslySkipPermissions: opts.allowBypass,
        includePartialMessages: true,
        canUseTool: this.canUseTool,
        onElicitation: this.onElicitation,
        // Backups of files Claude edits, so a project chat can be rewound to any message.
        enableFileCheckpointing: opts.kind !== "chat",
        resume: opts.resume,
        // Readable summaries of Claude's reasoning, streamed as it thinks. Every current model
        // supports adaptive thinking except the old Haiku 4.5, which keeps its default.
        ...(/haiku-4-5/.test(opts.model) ? {} : { thinking: { type: "adaptive" as const, display: "summarized" as const } }),
        ...(opts.kind === "chat"
          ? { tools: CHAT_TOOLS, allowedTools: CHAT_ALLOWED_TOOLS, systemPrompt: CHAT_SYSTEM_PROMPT, settingSources: [] }
          : {}),
      },
    });
    void this.pump();
  }

  /** Text, or blocks when the message carries images, documents or attached files. */
  send(content: UserContent, uuid?: string): void {
    if (this.closed) throw new Error("chat is closed");
    this.lastActive = Date.now();
    this.hadTurn = true;
    this.lastResultError = false;
    this.input.push(content, uuid);
  }

  /** Applies from the next model call, even mid-turn. */
  async setModel(model: string): Promise<void> {
    await this.q.setModel(model);
    this.model = model;
  }

  /** Applies on the next turn. */
  async setEffort(effort: EffortLevel): Promise<void> {
    await this.q.applyFlagSettings({ effortLevel: effort });
    this.effort = effort;
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (mode === "bypassPermissions" && !this.allowBypass) throw new Error("Bypass mode is off in settings");
    await this.q.setPermissionMode(mode);
    this.permissionMode = mode;
  }

  async setFastMode(on: boolean): Promise<void> {
    await this.q.applyFlagSettings({ fastMode: on });
    this.fastMode = on;
  }

  interrupt(): Promise<unknown> {
    if (this.claudeState !== "idle") this.userInterrupted = true;
    return this.q.interrupt();
  }

  /** Answer a permission card, from the tab or from its overview card. */
  answer(requestId: string, result: PermissionResult): void {
    const entry = this.pending.get(requestId);
    if (!entry) return; // already answered elsewhere
    this.pending.delete(requestId);
    entry.resolve(result);
    this.emit("permissionResolved", requestId);
    this.refreshState();
  }

  /** Turns what the user chose on a card into Claude Code's answer. */
  respond(requestId: string, a: PermissionAnswer): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    if (a.kind === "elicit" || entry.elicit) {
      if (a.kind !== "elicit" || !entry.elicit) throw new Error("This card is answered with its own form");
      this.pending.delete(requestId);
      entry.elicit(a.action === "accept" ? { action: "accept", content: a.content ?? {} } : { action: a.action });
      this.emit("permissionResolved", requestId);
      this.refreshState();
      return;
    }
    const request = entry.request;
    const { toolName, input } = request;
    // Claude Code takes these answers apart by tool; a mismatched one is a bug, not a deny.
    let result: PermissionResult;
    switch (a.kind) {
      case "allow":
        result = { behavior: "allow", updatedInput: input, ...(a.always && request.suggestions?.length ? { updatedPermissions: request.suggestions } : {}) };
        break;
      case "deny":
        result = denial(a.feedback, toolName === "AskUserQuestion" ? "The user dismissed the questions without answering." : "The user denied this action.");
        break;
      case "questions":
        if (toolName !== "AskUserQuestion") throw new Error("not a question");
        result = questionAnswer(input, a.answers);
        break;
      case "plan":
        if (toolName !== "ExitPlanMode") throw new Error("not a plan");
        if (a.mode === "bypassPermissions" && !this.allowBypass) throw new Error("Bypass mode is off in settings");
        result = planApproval(input, a.mode);
        break;
      case "keep_planning":
        result = denial(a.feedback, "The user wants to keep planning and has not approved the plan.");
        break;
      default:
        throw new Error("not an answer for this card");
    }
    this.answer(requestId, result);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const id of [...this.pending.keys()]) this.answer(id, { behavior: "deny", message: "Chat closed" });
    this.input.end();
    this.q.close();
    this.emit("closed");
  }

  mcpStatus() {
    return this.q.mcpServerStatus();
  }

  reconnectMcp(name: string) {
    return this.q.reconnectMcpServer(name);
  }

  toggleMcp(name: string, enabled: boolean) {
    return this.q.toggleMcpServer(name, enabled);
  }

  /** Stops a subagent or background shell. */
  stopTask(taskId: string): Promise<void> {
    return this.q.stopTask(taskId);
  }

  /** Puts files Claude's edits touched back as they were before a message (project chats). */
  rewindFiles(userMessageId: string, dryRun = false) {
    return this.q.rewindFiles(userMessageId, { dryRun });
  }

  /** "summary" answers from local estimates; "full" counts each part exactly (a token-count call, no model turn). */
  getContextUsage(detail: "summary" | "full" = "summary") {
    return this.q.getContextUsage({ detail });
  }

  supportedCommands() {
    return this.q.supportedCommands();
  }

  private canUseTool: CanUseTool = (toolName, input, options) =>
    new Promise<PermissionResult>((resolve) => {
      if (options.signal.aborted) return resolve({ behavior: "deny", message: "Request aborted" });
      const requestId = randomUUID();
      const request: PermissionRequest = {
        requestId,
        chatId: this.chatId,
        toolName,
        input,
        title: options.title,
        decisionReason: options.decisionReason,
        blockedPath: options.blockedPath,
        suggestions: options.suppressAlwaysAllowRule ? undefined : options.suggestions,
      };
      this.pending.set(requestId, { resolve, request });
      const onAbort = () => {
        if (this.pending.delete(requestId)) {
          resolve({ behavior: "deny", message: "Request aborted" });
          this.emit("permissionResolved", requestId);
          this.refreshState();
        }
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      this.emit("permission", request);
      this.refreshState();
    });

  /** An MCP server asks the user something mid-call: a card like a permission's. */
  private onElicitation: OnElicitation = (req, options) =>
    new Promise<ElicitationResult>((resolve) => {
      if (options.signal.aborted) return resolve({ action: "cancel" });
      const requestId = randomUUID();
      const request: PermissionRequest = { requestId, chatId: this.chatId, toolName: `MCP: ${req.serverName}`, input: {}, title: req.title, elicitation: req };
      // A plain deny (the chat closing) cancels it.
      this.pending.set(requestId, { resolve: () => resolve({ action: "cancel" }), request, elicit: resolve });
      options.signal.addEventListener(
        "abort",
        () => {
          if (this.pending.delete(requestId)) {
            resolve({ action: "cancel" });
            this.emit("permissionResolved", requestId);
            this.refreshState();
          }
        },
        { once: true },
      );
      this.emit("permission", request);
      this.refreshState();
    });

  private async pump(): Promise<void> {
    try {
      for await (const msg of this.q as AsyncIterable<SDKMessage>) {
        if (msg.session_id) this.sessionId = msg.session_id;
        this.lastActive = Date.now();
        this.handle(msg);
        this.emit("message", msg);
      }
    } catch {
      if (!this.closed) {
        this.lastResultError = true;
        this.refreshState();
      }
    } finally {
      // The process is gone (crashed, killed or exited). Close the chat so its owner sees it
      // ended, instead of sending into a queue no process reads.
      if (!this.closed) {
        this.exitedOnItsOwn = true;
        if (this.claudeState !== "idle" || this.pending.size) this.lastResultError = true;
        this.claudeState = "idle";
        this.streaming = false;
        this.backgroundTasks = 0;
        this.refreshState();
        this.close();
      }
    }
  }

  private handle(msg: SDKMessage): void {
    switch (msg.type) {
      case "system":
        if (msg.subtype === "session_state_changed") {
          this.claudeState = msg.state;
          this.streaming = msg.state === "running";
          this.refreshState();
        } else if (msg.subtype === "background_tasks_changed") {
          // A level signal with replace semantics. session_state_changed goes idle while a
          // background shell is still running, so this is what keeps the card "working".
          this.backgroundTasks = msg.tasks.filter((t) => !t.ambient).length;
          this.refreshState();
        } else if (msg.subtype === "init") {
          this.model = msg.model;
          this.permissionMode = msg.permissionMode;
        } else if (msg.subtype === "status" && msg.permissionMode) {
          // Claude Code changed mode itself, e.g. leaving plan mode once a plan is approved.
          this.permissionMode = msg.permissionMode;
        }
        break;
      case "result":
        // A turn the user stopped ends as an error result, but it isn't a failure.
        this.lastTurnInterrupted = this.userInterrupted;
        this.userInterrupted = false;
        this.lastResultError = msg.is_error && !this.lastTurnInterrupted;
        this.refreshState();
        break;
      case "assistant":
        if (msg.error === "authentication_failed") this.emit("authFailed");
        break;
      case "rate_limit_event": {
        const reading = fromRateLimit(this.profileId, msg.rate_limit_info);
        this.emit("usage", reading);
        // Stop cleanly on a hard limit; pause rather than spend usage credits.
        const reset = msg.rate_limit_info.resetsAt ? msg.rate_limit_info.resetsAt * 1000 : undefined;
        if (reading.status === "rejected") void this.stop({ kind: "rate_limited", resetsAt: reset });
        else if (reading.overageInUse) void this.stop({ kind: "overage", resetsAt: reset });
        break;
      }
    }
  }

  private async stop(reason: StopReason): Promise<void> {
    if (reason.kind === "rate_limited") this.lastResultError = true;
    await this.q.interrupt().catch(() => {});
    this.emit("stopped", reason);
    this.refreshState();
  }

  private refreshState(): void {
    const next: CardState =
      this.pending.size > 0 ? "needs_you"
      : this.claudeState === "running" || this.backgroundTasks > 0 ? "working"
      : this.lastResultError ? "error"
      : this.hadTurn ? "done"
      : "idle";
    if (next !== this.state) {
      this.state = next;
      this.emit("state", next);
    }
  }
}

type ManagerEvents = {
  opened: [ChatSession];
  closed: [ChatSession];
  usage: [UsageReading];
  permission: [PermissionRequest];
};

export class SessionManager extends EventEmitter<ManagerEvents> {
  private readonly chats = new Map<string, ChatSession>();
  private historyLock: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly profiles: ProfileManager,
    private readonly helpers: Map<ProfileId, AccountHelper>,
    private opts: { allowBypass: boolean } = { allowBypass: false },
  ) {
    super();
  }

  /** Applies to chats started from now on. */
  setAllowBypass(allow: boolean): void {
    this.opts = { ...this.opts, allowBypass: allow };
  }

  /** Runs the guardrails, then starts the Claude Code process for one chat. */
  open(o: OpenOptions): ChatSession {
    const profile = this.profiles.get(o.profileId);
    this.profiles.reaudit(o.profileId);
    const blocked = this.profiles.blockReason(o.profileId);
    if (blocked) throw new Error(`${profile.label}: ${blocked}`);
    if (this.profiles.getStatus(o.profileId).signedIn !== true) throw new Error(`${profile.label}: account not verified yet`);

    const permissionMode = o.permissionMode ?? profile.defaults.permissionMode;
    if (permissionMode === "bypassPermissions" && !this.opts.allowBypass) {
      throw new Error("Bypass mode is off in settings");
    }

    const chat = new ChatSession(o.profileId, o.cwd ?? profile.defaultCwd, this.profiles.env(o.profileId), {
      chatId: o.chatId,
      resume: o.resume,
      kind: o.kind,
      model: o.model ?? profile.defaults.model,
      effort: o.effort ?? profile.defaults.effort,
      permissionMode,
      allowBypass: this.opts.allowBypass,
    });
    this.wire(chat);
    this.chats.set(chat.chatId, chat);
    this.emit("opened", chat);
    return chat;
  }

  get(chatId: string): ChatSession | undefined {
    return this.chats.get(chatId);
  }

  all(): ChatSession[] {
    return [...this.chats.values()];
  }

  closeAll(): void {
    for (const chat of this.all()) chat.close();
  }

  /**
   * Runs one of the SDK's session-file helpers (listSessions, getSessionMessages,
   * renameSession, forkSession, …) against a profile's folder. They take no env option
   * and read CLAUDE_CONFIG_DIR from this process, so calls are serialised around the swap.
   */
  withProfileFiles<T>(profileId: ProfileId, fn: () => Promise<T>): Promise<T> {
    const run = this.historyLock.then(async () => {
      const saved = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = this.profiles.get(profileId).configDir;
      try {
        return await fn();
      } finally {
        if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = saved;
      }
    });
    this.historyLock = run.catch(() => {});
    return run;
  }

  listHistory(profileId: ProfileId, dir?: string, limit?: number): Promise<SDKSessionInfo[]> {
    return this.withProfileFiles(profileId, () => listSessions({ dir, limit, includeProgrammatic: true }));
  }

  private wire(chat: ChatSession): void {
    // Looked up on each use: a re-login replaces the account's helper.
    const helper = () => this.helpers.get(chat.profileId);
    const updateStreaming = () =>
      helper()?.setStreaming(this.all().some((c) => c.profileId === chat.profileId && c.streaming));
    chat.on("state", (state) => {
      updateStreaming();
      if (state === "done" || state === "error") helper()?.afterTurn();
    });
    chat.on("usage", (r) => this.emit("usage", r));
    chat.on("permission", (p) => this.emit("permission", p));
    chat.on("authFailed", () => this.profiles.markSignedOut(chat.profileId));
    chat.on("closed", () => {
      this.chats.delete(chat.chatId);
      updateStreaming();
      this.emit("closed", chat);
    });
  }
}
