import { existsSync, mkdirSync } from "node:fs";
import type { EffortLevel, PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import type { ProfileManager } from "../core/profileManager.js";
import type { UserContent } from "../core/inputQueue.js";
import type { ChatSession, SessionManager } from "../core/sessionManager.js";
import type { CardState, ChatEvent, ChatKind, ChatView, ContextView, Defaults, FolderColorView, MainEvent, Mode, PermissionView, ProfileId, Settings } from "../shared/ipc.js";
import { withTimeout } from "../core/timeout.js";
import { isUnder, likelyProject, samePath, swapPrefix } from "./folders.js";
import type { ProjectOf } from "./projects.js";
import type { SavedChat, Store } from "./store.js";
import { permissionView, Translator } from "./translate.js";
import { claimOf } from "./fileOwner.js";
import { TurnFiles } from "./turnFiles.js";
import { TaskTracker } from "./tasks.js";

/** File tools whose output path may be an image worth showing when the turn ends. */
const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

const PREVIEW_CHARS = 600;
const SWEEP_MS = 60_000;
const CONTROL_TIMEOUT_MS = 10_000;
const MODES: Mode[] = ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"];

/** A chat card. It outlives its Claude Code process: idle chats sleep and resume on demand. */
export interface ChatRecord {
  chatId: string;
  profileId: ProfileId;
  kind: ChatKind;
  project?: string;
  /**
   * Project chats: the folder whose colour the tab shows, shared with every chat in the same
   * project (its git repo's main checkout, else its own folder). Unknown until first worked out.
   */
  home?: string;
  sessionId?: string;
  cwd: string;
  title: string;
  titled: boolean; // set from the first prompt, a rename or history
  model?: string;
  effort?: string;
  permissionMode: Mode;
  fastMode: boolean;
  state: CardState;
  preview: string;
  lastActive: number;
  pending: Map<string, PermissionView>;
  context?: ContextView;
  live?: ChatSession;
  /** Watches for images the running turn makes (project chats only). */
  turnFiles?: TurnFiles;
  /** Subagents and background shells of the live process. */
  tasks?: TaskTracker;
  /** A folder one of its turns made that the chat may want to move to (project chats). */
  folderHint?: string;
  /** Moved to another folder since Claude last heard: the next message tells it. */
  moved?: { from: string; to: string };
}

export type NotifyKind = "needs_you" | "done" | "error";

/** A project chat's folder is gone (renamed, moved or deleted), so its process can't start there. */
export class MissingFolderError extends Error {
  constructor(readonly cwd: string) {
    super(`The folder ${cwd} no longer exists`);
  }
}

interface Deps {
  profiles: ProfileManager;
  sessions: SessionManager;
  store: Store;
  emit: (e: MainEvent) => void;
  notify: (rec: ChatRecord, kind: NotifyKind) => void;
  defaults: (id: ProfileId) => Defaults;
  remember: (id: ProfileId, patch: Partial<Defaults>) => void;
  settings: () => Settings;
  /** The colour a project folder's tabs show, if any. */
  folderColor: (home: string) => FolderColorView | undefined;
  /** Lets the renderer open or reveal a file it has been shown. */
  allowFile: (path: string) => void;
}

/** Running a turn or waiting on the user: such a chat is never put to sleep or moved. */
export const isBusy = (r: Pick<ChatRecord, "state">) => r.state === "working" || r.state === "needs_you";
const busy = isBusy;

/** A folder that is being moved: no chat may start inside it until the move is done. */
export class FolderMovingError extends Error {
  constructor(readonly cwd: string) {
    super("This chat's project folder is being moved. Try again in a moment.");
  }
}

/** Ahead of the first message after a move, since Claude's idea of its folder came from the old one. */
export function withMoveNote(content: UserContent, m: { from: string; to: string }): UserContent {
  const note = {
    type: "text" as const,
    // Starts with "<", so reading the conversation back leaves it out of what you typed.
    text:
      `<working-folder-moved from="${m.from}" to="${m.to}">\n` +
      `The user moved this chat to another folder. Your working folder is now ${m.to} (it was ${m.from}): ` +
      `the shell starts there, relative paths resolve from there, and CLAUDE.md and project settings come from there. ` +
      `Wherever this conversation or your environment details give the working directory as ${m.from}, that is out of date.\n` +
      `</working-folder-moved>`,
  };
  return typeof content === "string" ? [note, { type: "text", text: content }] : [note, ...content];
}

const validMove = (v: unknown): v is { from: string; to: string } =>
  !!v && typeof (v as { from?: unknown }).from === "string" && typeof (v as { to?: unknown }).to === "string";

/** A context size from open-chats.json, if it is one. */
function savedContext(v: unknown): ContextView | undefined {
  const c = v as Partial<ContextView> | undefined;
  const ok = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  return c && ok(c.percent) && ok(c.usedTokens) && ok(c.maxTokens) && c.maxTokens! > 0 ? { percent: c.percent!, usedTokens: c.usedTokens!, maxTokens: c.maxTokens! } : undefined;
}

export class ChatRegistry {
  private readonly records = new Map<string, ChatRecord>();
  private readonly sweeper: NodeJS.Timeout;
  /** Folders mid-move (see freeze), with how many operations froze each. */
  private readonly frozen = new Map<string, number>();

  constructor(private readonly d: Deps) {
    this.sweeper = setInterval(() => this.sweep(), SWEEP_MS);
  }

  // ---- reading ---------------------------------------------------------------

  get(chatId: unknown): ChatRecord | undefined {
    return typeof chatId === "string" ? this.records.get(chatId) : undefined;
  }

  all(): ChatRecord[] {
    return [...this.records.values()];
  }

  findBySession(sessionId: string): ChatRecord | undefined {
    return this.all().find((r) => r.sessionId === sessionId);
  }

  /** Open chats on either account already using this folder. */
  usingFolder(cwd: string): ChatRecord[] {
    return this.all().filter((r) => r.kind === "code" && samePath(r.cwd, cwd));
  }

  view(r: ChatRecord): ChatView {
    return {
      chatId: r.chatId,
      profileId: r.profileId,
      kind: r.kind,
      project: r.project,
      sessionId: r.sessionId,
      title: r.title,
      cwd: r.cwd,
      model: r.model,
      effort: r.effort,
      permissionMode: r.permissionMode,
      fastMode: r.fastMode,
      state: r.state,
      streaming: !!r.live?.streaming,
      live: !!r.live,
      preview: r.preview,
      pending: [...r.pending.values()],
      context: r.context,
      // Gone again (deleted, or moved by hand): nothing to offer.
      folderHint: r.folderHint && existsSync(r.folderHint) ? r.folderHint : undefined,
      folderColor: r.kind === "code" && r.home ? this.d.folderColor(r.home) : undefined,
    };
  }

  views(): ChatView[] {
    return this.all().map((r) => this.view(r));
  }

  /** The project folders of the open project chats whose folder is known. */
  homes(): string[] {
    return this.all().flatMap((r) => (r.kind === "code" && r.home ? [r.home] : []));
  }

  /** Project chats working in `folder` or anywhere inside it. */
  under(folder: string): ChatRecord[] {
    return this.all().filter((r) => r.kind === "code" && isUnder(r.cwd, folder));
  }

  // ---- lifecycle -------------------------------------------------------------

  /**
   * No chat may start in `folder` (or inside it) until thaw(): it is being moved or removed.
   * Each freeze needs its own thaw, so two overlapping operations can't lift each other's.
   */
  freeze(folder: string): void {
    const key = folder.toLowerCase();
    this.frozen.set(key, (this.frozen.get(key) ?? 0) + 1);
  }

  thaw(folder: string): void {
    const key = folder.toLowerCase();
    const left = (this.frozen.get(key) ?? 1) - 1;
    if (left > 0) this.frozen.set(key, left);
    else this.frozen.delete(key);
  }

  /**
   * Cards from the last run come back asleep; each resumes when opened. Entries that don't look
   * like a saved chat, or belong to a profile no longer in profiles.json, are dropped.
   */
  restore(saved: unknown): void {
    if (!Array.isArray(saved)) return;
    const known = new Set(this.d.profiles.all().map((p) => p.id));
    for (const s of saved as SavedChat[]) {
      const valid = s && typeof s.chatId === "string" && typeof s.cwd === "string" && typeof s.title === "string" && known.has(s.profileId);
      if (!valid) {
        console.warn("[chats] dropping a saved chat that can't be restored:", s?.chatId ?? s);
        continue;
      }
      this.records.set(s.chatId, {
        ...s,
        kind: s.kind === "chat" ? "chat" : "code",
        permissionMode: MODES.includes(s.permissionMode) && s.permissionMode !== "bypassPermissions" ? s.permissionMode : "default",
        fastMode: s.fastMode === true,
        preview: typeof s.preview === "string" ? s.preview : "",
        lastActive: typeof s.lastActive === "number" ? s.lastActive : 0,
        context: savedContext(s.context),
        home: typeof s.home === "string" ? s.home : undefined,
        folderHint: typeof s.folderHint === "string" ? s.folderHint : undefined,
        moved: validMove(s.moved) ? { from: s.moved.from, to: s.moved.to } : undefined,
        titled: true,
        state: "idle",
        pending: new Map(),
      });
    }
  }

  /** A new card with a live process. */
  create(profileId: ProfileId, cwd: string, opts: { resume?: string; title?: string; kind?: ChatKind; project?: ProjectOf } = {}): ChatRecord {
    const defaults = this.d.defaults(profileId);
    const kind = opts.kind ?? "code";
    const rec: ChatRecord = {
      chatId: crypto.randomUUID(),
      profileId,
      kind,
      project: kind === "code" ? opts.project?.name : undefined,
      home: kind === "code" ? opts.project?.home : undefined,
      sessionId: opts.resume,
      cwd,
      title: opts.title ?? "New chat",
      titled: !!opts.title,
      model: defaults.model,
      effort: defaults.effort,
      // A chat's only tools are pre-approved web lookups, so its mode never matters.
      permissionMode: kind === "chat" ? "default" : defaults.permissionMode,
      fastMode: false,
      state: "idle",
      preview: "",
      lastActive: Date.now(),
      pending: new Map(),
    };
    this.start(rec); // throws on a guardrail failure, before the card exists
    this.records.set(rec.chatId, rec);
    this.changed(rec);
    return rec;
  }

  /**
   * The chat now works in `to`; its history has already moved there. It must be asleep. Claude
   * is told with the next message (see takeMoved): its idea of the folder came from the old one.
   */
  relocate(rec: ChatRecord, to: string, project: ProjectOf): void {
    const from = rec.moved?.from ?? rec.cwd; // moved twice before a message: Claude still knows the first
    rec.cwd = to;
    rec.project = project.name;
    rec.home = project.home; // another folder's chat now: its tab takes that folder's colour
    rec.folderHint = undefined;
    rec.moved = rec.sessionId && !samePath(from, to) ? { from, to } : undefined; // a new chat just starts there
    rec.context = undefined; // other CLAUDE.md files and settings now: measured again when it starts
    this.changed(rec);
  }

  /** "Keep it here". */
  dismissFolderHint(rec: ChatRecord): void {
    if (!rec.folderHint) return;
    rec.folderHint = undefined;
    this.changed(rec);
  }

  /** A move Claude hasn't been told about, taken for the message about to be sent. */
  takeMoved(rec: ChatRecord): { from: string; to: string } | undefined {
    const moved = rec.moved;
    if (!moved) return undefined;
    rec.moved = undefined;
    this.persist();
    return moved;
  }

  /** The chat's process, starting it again with `resume` if it was asleep. */
  ensureLive(rec: ChatRecord): ChatSession {
    rec.lastActive = Date.now();
    if (rec.live) return rec.live;
    this.start(rec);
    this.changed(rec);
    return rec.live!;
  }

  /**
   * Points the card at another saved conversation (a rewound fork), or a fresh one when
   * `sessionId` is undefined. The process restarts on the next send.
   */
  switchSession(rec: ChatRecord, sessionId: string | undefined): void {
    if (busy(rec)) throw new Error("Wait for this turn to finish first");
    this.sleep(rec);
    rec.sessionId = sessionId;
    rec.context = undefined;
    rec.preview = "";
    this.changed(rec);
  }

  /** Called on send: a project chat starts noticing the images this turn makes. */
  beginTurn(rec: ChatRecord): void {
    if (rec.kind !== "code" || rec.turnFiles) return;
    // A file the watcher sees is judged against the chats working at that moment, so two chats
    // in one folder (or one inside another's) don't each show what the other made.
    rec.turnFiles = new TurnFiles(rec.cwd, (path) =>
      claimOf(path, rec.cwd, this.all().filter((r) => r !== rec && r.turnFiles).map((r) => r.cwd)),
    );
  }

  private endTurnFiles(rec: ChatRecord): void {
    rec.turnFiles?.stop();
    rec.turnFiles = undefined;
  }

  /** Close the process but keep the card. */
  sleep(rec: ChatRecord): void {
    this.endTurnFiles(rec);
    const chat = rec.live;
    if (!chat) return;
    rec.live = undefined;
    if (busy(rec)) rec.state = "idle";
    // Its permission cards can't be answered any more.
    for (const requestId of rec.pending.keys()) this.d.emit({ type: "chat", chatId: rec.chatId, event: { kind: "permission_resolved", requestId } });
    rec.pending.clear();
    chat.close();
    this.changed(rec);
  }

  /** The user rearranged the tabs. The order is the records' own, so it is also what's saved and restored. */
  reorder(chatIds: string[]): void {
    const wanted = chatIds.filter((id, i) => this.records.has(id) && chatIds.indexOf(id) === i);
    const rest = [...this.records.keys()].filter((id) => !wanted.includes(id));
    const order = [...wanted, ...rest];
    if (order.every((id, i) => id === [...this.records.keys()][i])) return;
    const recs = order.map((id) => this.records.get(id)!);
    this.records.clear();
    for (const r of recs) this.records.set(r.chatId, r);
    this.d.emit({ type: "chatOrder", chatIds: order });
    this.persist();
  }

  /** The user closed the card. */
  remove(rec: ChatRecord): void {
    this.endTurnFiles(rec);
    this.records.delete(rec.chatId);
    const chat = rec.live;
    rec.live = undefined;
    chat?.close();
    this.d.emit({ type: "chatClosed", chatId: rec.chatId });
    this.persist();
  }

  /** On quit: remember every card, then stop all processes. */
  shutdown(): void {
    clearInterval(this.sweeper);
    this.d.store.saveChatsNow(this.saved());
    for (const r of this.all()) r.live?.close();
  }

  // ---- controls --------------------------------------------------------------

  async setModel(rec: ChatRecord, model: string): Promise<void> {
    await rec.live?.setModel(model);
    rec.model = model;
    this.d.remember(rec.profileId, { model });
    this.changed(rec);
    this.measureContext(rec); // another model can have another window
  }

  async setEffort(rec: ChatRecord, effort: EffortLevel): Promise<void> {
    await rec.live?.setEffort(effort);
    rec.effort = effort;
    this.d.remember(rec.profileId, { effort });
    this.changed(rec);
  }

  async setPermissionMode(rec: ChatRecord, mode: Mode): Promise<void> {
    if (mode === "bypassPermissions") {
      if (!this.d.settings().allowBypass) throw new Error("Bypass mode is off in settings");
      // A process started before bypass was allowed can't switch to it; restart it with resume.
      if (rec.live && !rec.live.allowBypass) {
        if (busy(rec)) throw new Error("Wait for this turn to finish before switching to bypass");
        this.sleep(rec);
      }
    }
    await rec.live?.setPermissionMode(mode as PermissionMode);
    rec.permissionMode = mode;
    if (mode !== "bypassPermissions") this.d.remember(rec.profileId, { permissionMode: mode }); // never the default
    this.changed(rec);
  }

  async setFastMode(rec: ChatRecord, on: boolean): Promise<void> {
    await rec.live?.setFastMode(on);
    rec.fastMode = on;
    this.changed(rec);
  }

  /** The cap was lowered: sleep the longest-idle chats until it fits (busy ones keep running). */
  applyCap(): void {
    const max = this.d.settings().maxLiveChats;
    const sleepable = this.all().filter((r) => r.live && !busy(r)).sort((a, b) => a.lastActive - b.lastActive);
    let live = this.all().filter((r) => r.live).length;
    while (live > max && sleepable.length) (this.sleep(sleepable.shift()!), live--);
  }

  /**
   * Bypass was switched off in settings: no chat may stay in it. A chat whose process doesn't
   * take the change is stopped (even mid-turn) and comes back in the default mode.
   */
  async leaveBypass(): Promise<void> {
    for (const r of this.all()) {
      if (r.permissionMode !== "bypassPermissions") continue;
      try {
        if (r.live) await withTimeout(r.live.setPermissionMode("default"), CONTROL_TIMEOUT_MS, "setPermissionMode");
      } catch (err) {
        console.warn(`[chat ${r.chatId}] couldn't leave bypass, stopping it:`, (err as Error).message);
        this.sleep(r);
      }
      r.permissionMode = "default"; // the remembered default stays as it was
      this.changed(r);
    }
  }

  /** After a re-login: restart the account's idle chats so they use the new login. */
  restartIdle(profileId: ProfileId): void {
    for (const r of this.all()) if (r.profileId === profileId && r.live && !busy(r)) this.sleep(r);
  }

  rename(rec: ChatRecord, title: string): void {
    rec.title = title;
    rec.titled = true;
    this.changed(rec);
  }

  /** The folder `from` is now at `to`: every chat in it follows. They must be asleep. */
  moveFolder(from: string, to: string): ChatRecord[] {
    const moved = this.under(from);
    for (const rec of moved) {
      rec.cwd = swapPrefix(rec.cwd, from, to);
      if (rec.home && isUnder(rec.home, from)) rec.home = swapPrefix(rec.home, from, to);
      if (rec.folderHint && isUnder(rec.folderHint, from)) rec.folderHint = swapPrefix(rec.folderHint, from, to);
      if (rec.moved && isUnder(rec.moved.to, from)) rec.moved = { ...rec.moved, to: swapPrefix(rec.moved.to, from, to) };
      this.changed(rec);
    }
    return moved;
  }

  setProject(rec: ChatRecord, project: ProjectOf): void {
    if (rec.project === project.name && rec.home === project.home) return;
    rec.project = project.name;
    rec.home = project.home;
    this.changed(rec);
  }

  /** A folder's colour changed (every folder's, with none given): its chats' tabs show it. */
  recolor(home?: string): void {
    for (const r of this.all()) {
      if (r.kind === "code" && r.home && (!home || samePath(r.home, home))) this.d.emit({ type: "chatUpdated", chat: this.view(r) });
    }
  }

  noteFirstPrompt(rec: ChatRecord, text: string): void {
    if (!rec.titled) this.rename(rec, text.trim().split("\n")[0]!.slice(0, 60));
  }

  // ---- internals -------------------------------------------------------------

  private start(rec: ChatRecord): void {
    for (const f of this.frozen.keys()) if (isUnder(rec.cwd, f)) throw new FolderMovingError(rec.cwd);
    // A plain chat's folder is Duet's own and can simply be made again.
    if (rec.kind === "chat") mkdirSync(rec.cwd, { recursive: true });
    else if (!existsSync(rec.cwd)) throw new MissingFolderError(rec.cwd);
    const chat = this.d.sessions.open({
      chatId: rec.chatId,
      profileId: rec.profileId,
      kind: rec.kind,
      cwd: rec.cwd,
      resume: rec.sessionId,
      model: rec.model,
      effort: rec.effort as EffortLevel | undefined,
      permissionMode: rec.permissionMode as PermissionMode,
    });
    rec.live = chat;
    this.attach(rec, chat);
    this.measureContext(rec); // before the first message too: a new chat already holds the system prompt and tools
    this.enforceCap(rec); // only once the new process is running, so a refused start sleeps nothing
    if (rec.fastMode) void chat.setFastMode(true).catch(() => {});
  }

  /** Asks the live process how full its context window is, and shows it on the card. */
  private measureContext(rec: ChatRecord): void {
    const chat = rec.live;
    if (!chat) return;
    void withTimeout(chat.getContextUsage("summary"), 30_000, "context usage")
      .then((u) => rec.live === chat && this.noteContext(rec, u))
      .catch(() => {}); // the meter keeps its last value
  }

  /** A context measurement (a summary, or the full count the breakdown asked for). */
  noteContext(rec: ChatRecord, u: { percentage: number; totalTokens: number; maxTokens: number }): void {
    rec.context = { percent: u.percentage, usedTokens: u.totalTokens, maxTokens: u.maxTokens };
    this.changed(rec);
  }

  /** Over the live-process cap: put the longest-idle chats to sleep, never one that's busy. */
  private enforceCap(except: ChatRecord): void {
    const max = this.d.settings().maxLiveChats;
    const live = this.all().filter((r) => r.live && r !== except);
    const sleepable = live.filter((r) => !busy(r)).sort((a, b) => a.lastActive - b.lastActive);
    for (let count = live.length; count >= max && sleepable.length; count--) this.sleep(sleepable.shift()!);
  }

  private sweep(): void {
    const limit = this.d.settings().idleCloseMinutes * 60_000;
    if (limit <= 0) return;
    for (const r of this.all()) if (r.live && !busy(r) && Date.now() - r.lastActive > limit) this.sleep(r);
  }

  private attach(rec: ChatRecord, chat: ChatSession): void {
    const translator = new Translator();
    const send = (event: ChatEvent) => this.d.emit({ type: "chat", chatId: rec.chatId, event });
    const mine = () => rec.live === chat; // ignore a process that has been replaced
    const texts = new Map<string, string>();
    let lastTextKey: string | undefined;
    // A new process has no tasks yet (an earlier one's ended with it).
    const tasks = new TaskTracker();
    rec.tasks = tasks;
    send({ kind: "tasks", tasks: [] });

    chat.on("message", (msg) => {
      if (!mine()) return;
      rec.lastActive = Date.now();
      if (chat.sessionId && chat.sessionId !== rec.sessionId) {
        rec.sessionId = chat.sessionId;
        this.persist();
      }
      const changedTasks = tasks.update(msg);
      if (changedTasks) send({ kind: "tasks", tasks: changedTasks });
      if (msg.type === "assistant" && rec.turnFiles) {
        for (const b of msg.message.content) {
          if (b.type !== "tool_use") continue;
          rec.turnFiles.mention(b.input);
          if (FILE_TOOLS.has(b.name)) {
            const input = (b.input ?? {}) as Record<string, unknown>;
            rec.turnFiles.note(input.file_path ?? input.notebook_path);
          }
        }
      }
      if (msg.type === "result" && rec.turnFiles) {
        const files = rec.turnFiles;
        rec.turnFiles = undefined;
        this.noteNewFolders(rec, files.newFolders());
        void files.collect().then((found) => {
          if (!found.length || !mine()) return;
          for (const f of found) this.d.allowFile(f.path);
          send({ kind: "files", id: crypto.randomUUID(), files: found });
        });
      }
      for (const event of translator.translate(msg, chat.lastTurnInterrupted)) {
        if (event.kind === "assistant_delta") {
          lastTextKey = `${event.messageId}:${event.index}`;
          texts.set(lastTextKey, (texts.get(lastTextKey) ?? "") + event.text);
        } else if (event.kind === "assistant_block" && event.block.type === "text") {
          lastTextKey = `${event.messageId}:${event.index}`;
          texts.set(lastTextKey, event.block.text);
        } else if (event.kind === "result" && lastTextKey) {
          rec.preview = (texts.get(lastTextKey) ?? "").slice(-PREVIEW_CHARS);
          texts.clear();
        }
        send(event);
      }
      if (msg.type === "system" && msg.subtype === "init") {
        rec.model ??= msg.model;
        // The mode Claude Code actually started in is the truth the tab must show.
        if (msg.permissionMode !== rec.permissionMode) {
          console.warn(`[chat ${rec.chatId}] started in ${msg.permissionMode}, expected ${rec.permissionMode}`);
          rec.permissionMode = msg.permissionMode as Mode;
        }
        this.changed(rec);
      }
      // Claude Code changed mode by itself, e.g. after a plan was approved: the tab follows.
      // Not remembered as the account's default, unlike a mode the user picks.
      if (msg.type === "system" && msg.subtype === "status" && msg.permissionMode && msg.permissionMode !== rec.permissionMode) {
        rec.permissionMode = msg.permissionMode as Mode;
        this.changed(rec);
      }
      if (msg.type === "result") {
        this.changed(rec);
        this.measureContext(rec);
      }
    });

    chat.on("state", (state) => {
      if (!mine()) return;
      const prev = rec.state;
      rec.state = state;
      if (state !== prev && (state === "needs_you" || state === "done" || state === "error")) this.d.notify(rec, state);
      this.changed(rec);
    });

    chat.on("permission", (p) => {
      if (!mine()) return;
      const view: PermissionView = permissionView(p);
      rec.pending.set(p.requestId, view);
      send({ kind: "permission", request: view });
      this.changed(rec);
    });

    chat.on("permissionResolved", (requestId) => {
      if (!mine()) return;
      rec.pending.delete(requestId);
      send({ kind: "permission_resolved", requestId });
      this.changed(rec);
    });

    chat.on("stopped", (r) => {
      if (!mine()) return;
      const when = r.resetsAt ? ` until ${new Date(r.resetsAt).toLocaleTimeString()}` : "";
      send({ kind: "notice", level: "error", text: r.kind === "rate_limited" ? `Usage limit reached; stopped${when}.` : `Paused: this turn would draw on usage credits${when}.` });
    });

    chat.on("authFailed", () => mine() && send({ kind: "notice", level: "error", text: "This account's login has expired. Sign in again from the top bar." }));

    chat.on("closed", () => {
      if (!mine()) return;
      this.endTurnFiles(rec);
      rec.live = undefined; // the process ended on its own
      if (busy(rec)) rec.state = "error";
      for (const requestId of rec.pending.keys()) send({ kind: "permission_resolved", requestId });
      rec.pending.clear();
      if (chat.exitedOnItsOwn) {
        send({ kind: "activity", activity: { phase: "idle" } });
        send({ kind: "notice", level: "error", text: "Claude Code stopped unexpectedly. Send again to restart this chat where it left off." });
      }
      this.changed(rec);
    });
  }

  /** A turn made folders in the chat's own: one that looks like a project is offered as somewhere to move the chat. */
  private noteNewFolders(rec: ChatRecord, made: string[]): void {
    const pick = likelyProject(rec.cwd, made);
    if (!pick || (rec.folderHint && samePath(rec.folderHint, pick))) return;
    rec.folderHint = pick;
    this.changed(rec);
  }

  private changed(rec: ChatRecord): void {
    if (this.records.has(rec.chatId)) {
      this.d.emit({ type: "chatUpdated", chat: this.view(rec) });
      this.persist();
    }
  }

  private persist(): void {
    this.d.store.saveChats(() => this.saved());
  }

  private saved(): SavedChat[] {
    return this.all().map((r) => ({
      chatId: r.chatId,
      profileId: r.profileId,
      kind: r.kind,
      project: r.project,
      home: r.home,
      sessionId: r.sessionId,
      cwd: r.cwd,
      title: r.title,
      model: r.model,
      effort: r.effort,
      permissionMode: r.permissionMode === "bypassPermissions" ? "default" : r.permissionMode, // never restore into bypass
      fastMode: r.fastMode,
      preview: r.preview,
      lastActive: r.lastActive,
      context: r.context,
      folderHint: r.folderHint,
      moved: r.moved,
    }));
  }
}
