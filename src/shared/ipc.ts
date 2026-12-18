// The typed contract between the main process and the renderer. Types only: the renderer
// imports this file, so it must not pull in Node or the SDK. Nothing here carries
// environment variables, config folder paths or anything credential-adjacent.

/** A key in profiles.json. */
export type ProfileId = string;
export type CardState = "idle" | "working" | "needs_you" | "done" | "error";
export type LimitStatus = "allowed" | "allowed_warning" | "rejected";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type Mode = "default" | "acceptEdits" | "plan" | "auto" | "dontAsk" | "bypassPermissions";

export interface Defaults {
  model: string;
  effort: Effort;
  permissionMode: Mode;
}

export interface ProfileView {
  id: ProfileId;
  label: string;
  accent: string;
  defaultCwd: string;
  /** profiles.json defaults, overridden by the last choices made on this profile. */
  defaults: Defaults;
}

export interface ProfileStatusView {
  profileId: ProfileId;
  signedIn?: boolean;
  email?: string;
  organization?: string;
  plan?: string;
  /** Why chats on this profile can't send, if they can't. */
  blocked?: string;
}

export interface ModelOption {
  value: string;
  displayName: string;
  description: string;
  efforts?: Effort[];
  fastMode?: boolean;
  autoMode?: boolean;
}

export interface UsageWindowView {
  percent: number; // 0-100
  resetsAt?: number; // epoch ms
}

/** A usage limit the account is close to ("warning") or has hit ("limit"), and which one. */
export interface UsageAlert {
  level: "warning" | "limit";
  /** Which limit, for people: "5-hour", "weekly", "weekly Opus", "extra usage"… */
  label: string;
  /** How much of that limit is used, 0-100, when known. */
  percent?: number;
  /** When that limit resets (epoch ms); the alert lapses then. */
  resetsAt?: number;
  /** The top-bar bar it belongs to, if it's one of the two shown. */
  bar?: "session" | "weekly";
}

export interface UsageView {
  profileId: ProfileId;
  session?: UsageWindowView; // 5-hour window
  weekly?: UsageWindowView; // 7-day window
  /** Use activeAlert() from shared/helpers: an alert lapses at its reset time. */
  alert?: UsageAlert;
  overageInUse?: boolean;
  updatedAt: number;
}

export interface QuestionOptionView {
  label: string;
  description: string;
  /** Markdown shown when the option is focused (mockups, code). */
  preview?: string;
}

export interface QuestionView {
  question: string;
  /** A short chip label, up to about 12 characters. */
  header: string;
  options: QuestionOptionView[];
  multiSelect: boolean;
}

/**
 * What a card asks of the user. "tool": allow or deny a tool call. "questions": Claude's
 * multiple-choice questions (AskUserQuestion). "plan": approve Claude's plan (ExitPlanMode).
 */
export type PermissionAsk =
  | { kind: "tool" }
  | { kind: "questions"; questions: QuestionView[] }
  | { kind: "plan"; plan?: string; planFilePath?: string }
  /** An MCP server asking for input mid-call: a form, or a page to visit (sign-in). */
  | { kind: "elicitation"; serverName: string; message: string; mode: "form" | "url"; url?: string; fields: FormFieldView[] };

/** One field of an MCP server's form (from its JSON Schema). */
export interface FormFieldView {
  name: string;
  title: string;
  description?: string;
  type: "string" | "number" | "integer" | "boolean" | "enum";
  options?: { value: string; label: string }[];
  required: boolean;
  default?: string | number | boolean;
  min?: number;
  max?: number;
  /** "email", "uri", "date", "date-time" for strings. */
  format?: string;
}

/** An MCP server a chat's Claude Code connects to. */
export interface McpServerView {
  name: string;
  status: "connected" | "failed" | "needs-auth" | "pending" | "disabled";
  /** Where it's configured: user, project, local, claudeai (a claude.ai connector), … */
  scope?: string;
  error?: string;
  tools: string[];
}

export interface PermissionView {
  requestId: string;
  toolName: string;
  title?: string;
  summary: string;
  reason?: string;
  ask: PermissionAsk;
  /** What "Always allow" would do, when Claude Code offers it (rules and where they're saved). */
  alwaysAllow?: string;
}

/** The user's answer to one question, keyed by question text in a QuestionsAnswer. */
export interface QuestionChoice {
  /** Option labels picked: one for single-select, any number for multi-select. */
  selected: string[];
  /** Typed in place of the options ("Other"). */
  other?: string;
  notes?: string;
}

/** How a card was answered, from the renderer. */
export type PermissionAnswer =
  | { kind: "allow"; always?: boolean }
  | { kind: "deny"; feedback?: string }
  | { kind: "questions"; answers: Record<string, QuestionChoice> }
  | { kind: "plan"; mode: Exclude<Mode, "plan"> }
  | { kind: "keep_planning"; feedback?: string }
  | { kind: "elicit"; action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean> };

/** From getContextUsage({ detail: "summary" }), refreshed after each turn. */
/** Standing instructions sent ahead of a message, from a saved preset (named) or typed for this chat. */
export interface PresetUse {
  name?: string;
  text: string;
}

export interface ContextView {
  percent: number;
  usedTokens: number;
  maxTokens: number;
}

/** What fills a chat's context window, as Claude Code's /context counts it. */
export interface ContextDetail extends ContextView {
  model: string;
  /** "used" fills the window; "free" is what's left; "buffer" is kept back for autocompact; "deferred" isn't loaded. */
  categories: { name: string; tokens: number; kind: "used" | "free" | "buffer" | "deferred" }[];
  memoryFiles: { path: string; type: string; tokens: number }[];
  /** The biggest MCP tools, and how many there are in all. */
  mcpTools: { name: string; server: string; tokens: number }[];
  mcpToolCount: number;
  skills?: { included: number; total: number; tokens: number };
}

/** "chat": a plain conversation with no project; "code": works in a folder. */
export type ChatKind = "chat" | "code";

export interface ChatView {
  chatId: string;
  profileId: ProfileId;
  kind: ChatKind;
  /** For code chats: the git repo's name, else the folder's (worktree suffixes removed). */
  project?: string;
  sessionId?: string;
  title: string;
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode: Mode;
  fastMode: boolean;
  state: CardState;
  streaming: boolean;
  /** False while the chat sleeps: the card stays, the Claude Code process doesn't. */
  live: boolean;
  /** Last assistant text, for cards whose log isn't loaded in the renderer. */
  preview: string;
  pending: PermissionView[];
  context?: ContextView;
  /**
   * A project chat: a folder one of its turns made directly in its own (a new project, most
   * likely), which the chat may want to move to. Cleared by moving or by "Keep it here".
   */
  folderHint?: string;
  /**
   * A project chat's tab colour, shared by every chat in the same project folder: one picked for
   * the folder (auto false), else its automatic one while that setting is on. None: the account's.
   */
  folderColor?: FolderColorView;
}

export interface FolderColorView {
  color: string;
  auto: boolean;
}

export interface Settings {
  allowBypass: boolean;
  idleCloseMinutes: number;
  maxLiveChats: number;
  /** Images a reply links from the web load into the chat (else they show as links). */
  remoteImages: boolean;
  /** Each project folder's tabs get a colour of their own without one being picked. */
  autoFolderColors: boolean;
}

export interface HistoryItem {
  sessionId: string;
  title: string;
  kind: ChatKind;
  project?: string;
  cwd?: string;
  gitBranch?: string;
  lastModified: number;
}

/** A saved conversation whose words match a history search. */
export interface SearchHit {
  profileId: ProfileId;
  sessionId: string;
  title: string;
  cwd?: string;
  lastModified: number;
  /** Who said the first match. */
  who: "you" | "claude";
  /** The first match with some words either side. */
  snippet: string;
  matches: number;
}

export interface SlashCommandView {
  name: string;
  description: string;
  argumentHint: string;
}

export type ToolDetail =
  | { kind: "edit"; path: string; edits: { oldText: string; newText: string }[] }
  | { kind: "write"; path: string; content: string };

export type Block =
  | { type: "text"; text: string }
  /** A summary of Claude's reasoning: streams in while `done` is false. */
  | { type: "thinking"; text: string; done: boolean }
  /** `input` is the full call (e.g. the whole command), shown when the tool call is expanded. */
  | { type: "tool_use"; id: string; name: string; summary: string; detail?: ToolDetail; input?: string };

/** "image" goes to Claude as an image, "pdf" as a document, "doc" (Word) and "text" as text; "file" by its path. */
export type AttachmentKind = "image" | "pdf" | "doc" | "text" | "file";

/** A file attached to a message: staged in the composer, then shown on the sent message. */
export interface AttachmentView {
  /** Staging id, used to send it; empty on messages rebuilt from history. */
  id: string;
  name: string;
  kind: AttachmentKind;
  size?: number;
  /** Where it is on disk (pasted data is saved under Duet's own folder first). */
  path?: string;
  /** A data: URL to show for images. */
  thumb?: string;
}

/** What rewinding a project chat's files to before a message would change. */
export interface RewindPreview {
  files: string[];
  insertions: number;
  deletions: number;
}

export type RewindResult =
  | {
      ok: true;
      /** From previewRewind: the files that would go back. */
      preview?: RewindPreview;
      /** From a conversation rewind: the message, to edit and send again. */
      restored?: { text: string; attachments: AttachmentView[]; preset?: PresetUse };
    }
  | { ok: false; error: string; missingFolder?: MissingFolder };

export interface StageResult {
  attachments: AttachmentView[];
  /** One line per file that can't be attached, saying why. */
  errors: string[];
}

/** What an artifact preview renders: an HTML page, an SVG, or a React component. */
export type ArtifactKind = "html" | "svg" | "react";

/** One item of Claude's task list (TaskCreate/TaskUpdate, or TodoWrite on older models). */
export interface TodoView {
  id: string;
  subject: string;
  status: "pending" | "in_progress" | "completed";
  /** What Claude shows while it works on it ("Running the tests"). */
  activeForm?: string;
}

/** Work Claude Code runs beside the conversation: a subagent, or a shell in the background. */
export interface TaskView {
  taskId: string;
  /** The tool call that started it (Agent, Bash), to show it under that call. */
  toolUseId?: string;
  /** "local_agent", "local_bash", … */
  type: string;
  description: string;
  subagentType?: string;
  status: "running" | "completed" | "failed" | "stopped";
  backgrounded: boolean;
  /** The latest one-line progress: a summary, or the tool it last used. */
  progress?: string;
  toolUses?: number;
  tokens?: number;
  startedAt: number;
  endedAt?: number;
  /** The final summary, once it ends. */
  summary?: string;
  /** Whether its output can be read (shells). */
  hasOutput: boolean;
}

export interface TaskOutput {
  text: string;
  truncated: boolean;
}

/** An image file created or changed during a turn. */
export interface ProducedFile {
  path: string;
  name: string;
  size: number;
  /** A data: URL; missing when the file is too big to preview. */
  preview?: string;
}

export type ChatEvent =
  | { kind: "user"; id: string; text: string; attachments?: AttachmentView[]; preset?: PresetUse }
  // An assistant message is a list of blocks ordered by `index`: text streams in as deltas,
  // tool calls (and text that was never streamed) arrive whole.
  | { kind: "assistant_delta"; messageId: string; index: number; text: string }
  | { kind: "assistant_block"; messageId: string; index: number; block: Block }
  | { kind: "thinking_delta"; messageId: string; index: number; text: string }
  /** What Claude is doing right now; ephemeral, never stored in the conversation. */
  | { kind: "activity"; activity: Activity }
  /** Claude Code's one-line summary of a run of tool calls. */
  | { kind: "tool_summary"; text: string }
  /** `images`: data: URLs of images the tool returned (e.g. Read on a picture). */
  | { kind: "tool_result"; toolUseId: string; isError: boolean; text: string; images?: string[] }
  /** Image files the turn created or changed, found when it ends. */
  | { kind: "files"; id: string; files: ProducedFile[] }
  /** Claude's task list, whole, each time it changes. */
  | { kind: "todos"; todos: TodoView[] }
  /** Subagents and background shells of this process, whole, each time one changes. */
  | { kind: "tasks"; tasks: TaskView[] }
  | { kind: "permission"; request: PermissionView }
  | { kind: "permission_resolved"; requestId: string }
  | { kind: "result"; isError: boolean; interrupted: boolean; subtype: string; equivalentApiCostUsd?: number; durationMs?: number }
  | { kind: "notice"; level: "info" | "warn" | "error"; text: string };

export interface Activity {
  phase: "requesting" | "thinking" | "writing" | "tool" | "compacting" | "idle";
  tool?: string;
  /** Live estimate of thinking tokens in the current block. */
  thinkingTokens?: number;
  /** Seconds a tool has been running, from Claude Code's progress heartbeats. */
  toolSeconds?: number;
}

export type MainEvent =
  | { type: "profileStatus"; status: ProfileStatusView }
  | { type: "profiles"; profiles: ProfileView[] }
  | { type: "models"; profileId: ProfileId; models: ModelOption[] }
  | { type: "usage"; usage: UsageView }
  | { type: "settings"; settings: Settings }
  | { type: "chatUpdated"; chat: ChatView }
  | { type: "chatClosed"; chatId: string }
  /** The tabs were rearranged: every open chat's id, in tab order. */
  | { type: "chatOrder"; chatIds: string[] }
  | { type: "focusChat"; chatId: string }
  | { type: "chat"; chatId: string; event: ChatEvent }
  /** The chat's conversation was rewound: its log is replaced by these events. */
  | { type: "chatReset"; chatId: string; events: ChatEvent[] }
  /** A newer Duet has been downloaded and installs on restart (or next quit). */
  | { type: "updateReady"; version: string };

/** What Settings' "Check for updates" found. */
export type UpdateCheck =
  /** A copy that doesn't update itself: a dev or test run. */
  | { state: "off" }
  | { state: "latest"; version: string }
  /** A newer version found; it downloads in the background, then the banner offers it. */
  | { state: "downloading"; version: string }
  /** Downloaded, waiting for Restart to update (or the next quit). */
  | { state: "ready"; version: string }
  | { state: "error"; error: string };

export interface AppSnapshot {
  appName: string;
  /** This copy's version, e.g. "0.2.5". */
  appVersion: string;
  profiles: ProfileView[];
  status: ProfileStatusView[];
  models: Partial<Record<ProfileId, ModelOption[]>>;
  usage: UsageView[];
  chats: ChatView[];
  settings: Settings;
  /** A downloaded newer version waiting to be installed. */
  updateReady?: string;
}

/** A project folder that no longer exists where a chat or session expects it. */
export interface MissingFolder {
  /** The folder that was needed. */
  path: string;
  /** The topmost part of that path that's gone: the folder to look for. */
  missing: string;
  /** The deepest part still there, where the folder picker starts. */
  existingParent?: string;
  /** Open chats inside the missing folder. */
  chats: number;
}

export type Result = { ok: true } | { ok: false; error: string; missingFolder?: MissingFolder };

/** A project's folder (its git checkout, else the chat's own folder), for renaming or moving it. */
export interface ProjectFolderView {
  root: string;
  name: string;
  exists: boolean;
  /** Titles of open chats inside it, which follow it. */
  chats: string[];
  /** Those of them running a turn right now, which must finish before it can move. */
  busy: string[];
}

/** A project's folder now lives somewhere else; its chats and history followed. null: cancelled. */
export type MoveResult =
  | { ok: true; from: string; to: string; chats: number; sessions: number; /** Where the asked-for path is now. */ path?: string }
  | { ok: false; error: string }
  | null;

export interface OpenRequest {
  /** Defaults to "code". A chat has no folder, so pickFolder, cwd and onConflict don't apply. */
  kind?: ChatKind;
  pickFolder?: boolean;
  cwd?: string;
  /** How to proceed when another live chat already works in the folder. */
  onConflict?: "worktree" | "proceed";
}

export type OpenResult =
  | { chat: ChatView }
  | { error: string }
  | { conflict: { cwd: string; chatTitles: string[]; canWorktree: boolean } }
  | { missingFolder: MissingFolder }
  | null; // folder picker cancelled

/** What the preload exposes as window.duet. Each method maps to one IPC channel. */
export interface DuetApi {
  getState(): Promise<AppSnapshot>;
  openChat(profileId: ProfileId, req: OpenRequest): Promise<OpenResult>;
  activateChat(chatId: string): Promise<Result>;
  loadTranscript(chatId: string): Promise<ChatEvent[]>;
  /** `attachments`: staging ids from stageFiles, stageData or pickFiles. */
  /** Sends a message; `preset` goes ahead of it as standing instructions. */
  send(chatId: string, text: string, attachments?: string[], preset?: PresetUse): Promise<Result>;
  /** Readies files on disk to attach to a message in this chat. */
  stageFiles(chatId: string, paths: string[]): Promise<StageResult>;
  /** Readies pasted data (no file behind it) to attach; it is saved under Duet's folder. */
  stageData(chatId: string, name: string, mediaType: string, base64: string): Promise<StageResult>;
  /** The system file picker, then stageFiles. */
  pickFiles(chatId: string): Promise<StageResult>;
  /** Opens an image or PDF Duet has shown, in its default app. */
  openFile(path: string): Promise<Result>;
  showInFolder(path: string): Promise<Result>;
  /** Puts an image Duet shows on the clipboard: its original file or web image when it has one. */
  copyImage(image: ImageRef): Promise<Result>;
  /** Saves an image Duet shows where you choose (null if cancelled): the original when it has one. */
  saveImage(image: ImageRef): Promise<Result | null>;
  /**
   * An image a reply refers to (a web address, or a path or file: URL relative to the chat's folder),
   * as a data: URL; a local one also gives the file it is, for Open, Show in folder, Copy and Save.
   */
  loadImage(chatId: string, src: string): Promise<{ url: string; path?: string } | null>;
  interrupt(chatId: string): Promise<Result>;
  closeChat(chatId: string): Promise<Result>;
  /** Puts the tabs in this order (ids missing from it keep their place at the end). */
  reorderChats(chatIds: string[]): Promise<Result>;
  /** The breakdown of a chat's context window (wakes a sleeping chat to count it). */
  contextDetail(chatId: string): Promise<{ ok: true; detail: ContextDetail } | { ok: false; error: string }>;
  answerPermission(chatId: string, requestId: string, answer: PermissionAnswer): Promise<Result>;
  setModel(chatId: string, model: string): Promise<Result>;
  setEffort(chatId: string, effort: Effort): Promise<Result>;
  setPermissionMode(chatId: string, mode: Mode): Promise<Result>;
  setFastMode(chatId: string, on: boolean): Promise<Result>;
  listCommands(chatId: string): Promise<SlashCommandView[]>;
  renameChat(chatId: string, title: string): Promise<Result>;
  forkChat(chatId: string): Promise<OpenResult>;
  listHistory(profileId: ProfileId): Promise<HistoryItem[]>;
  resumeHistory(profileId: ProfileId, sessionId: string): Promise<OpenResult>;
  /** Asks where a missing folder went, then moves everything that used it there. */
  locateFolder(missing: MissingFolder): Promise<MoveResult>;
  projectFolder(chatId: string): Promise<ProjectFolderView | undefined>;
  /** Renames the chat's project folder on disk; its chats and history follow. */
  renameProjectFolder(chatId: string, name: string): Promise<MoveResult>;
  /** Points the chat's project at another folder (files aren't moved); its chats and history follow. */
  changeProjectFolder(chatId: string): Promise<MoveResult>;
  /**
   * Moves one project chat to work in another folder: to its folderHint when `toHint`, else
   * where you choose. Its conversation carries on there; other chats and files stay put.
   */
  moveChat(chatId: string, toHint: boolean): Promise<MoveResult>;
  /** "Keep it here": forgets the chat's folderHint. */
  dismissFolderHint(chatId: string): Promise<Result>;
  /** Removes the Duet worktree a chat works in (after asking), closing its chats. Refuses if it has uncommitted changes. */
  removeWorktree(chatId: string): Promise<Result | null>;
  setSettings(patch: Partial<Settings>): Promise<Settings>;
  /**
   * Colours the tabs of every chat in this chat's project folder, kept for the folder across
   * restarts and updates: a "#rrggbb" colour, "none" for no colour even while automatic colours
   * are on, or null to go back to the default (automatic, or none).
   */
  setFolderColor(chatId: string, color: string | null): Promise<Result>;
  login(profileId: ProfileId): Promise<Result>;
  openExternal(url: string): Promise<Result>;
  /** What restoring a project chat's files to before this message would change (nothing is changed). */
  previewRewind(chatId: string, messageId: string): Promise<RewindResult>;
  /**
   * Goes back to before one of your messages: `code` restores the files Claude edited since,
   * `conversation` drops it and everything after (the earlier branch stays in history) and
   * returns the message so it can be edited and sent again.
   */
  rewind(chatId: string, messageId: string, what: { code: boolean; conversation: boolean }): Promise<RewindResult>;
  /** Sends your last message again in place of Claude's last reply. */
  retry(chatId: string): Promise<Result>;
  /** Saved conversations (both accounts) whose messages contain `query`, newest first. */
  searchHistory(query: string): Promise<SearchHit[]>;
  /** Saves the chat's conversation as a Markdown file (asks where); null if cancelled. */
  exportChat(chatId: string): Promise<Result | null>;
  /** Serves an artifact for the sandboxed preview frame; returns the URL to load. */
  artifactUrl(kind: ArtifactKind, source: string): Promise<string>;
  /** Saves an artifact's source as a file (asks where); null if cancelled. */
  saveArtifact(name: string, source: string): Promise<Result | null>;
  /** The chat's MCP servers; null while its Claude Code process isn't running. */
  mcpStatus(chatId: string): Promise<McpServerView[] | null>;
  mcpAction(chatId: string, server: string, action: "reconnect" | "enable" | "disable"): Promise<Result>;
  /** The end of a background shell's output. */
  taskOutput(chatId: string, taskId: string): Promise<TaskOutput | null>;
  /** Stops a subagent or background shell. */
  stopTask(chatId: string, taskId: string): Promise<Result>;
  /** Puts text on the clipboard (the renderer has no clipboard permission of its own). */
  copyText(text: string): Promise<Result>;
  /** Stops the chats, installs the downloaded update and starts the new version. */
  installUpdate(): Promise<Result>;
  /** Checks GitHub for a newer Duet now; a newer one starts downloading. */
  checkForUpdates(): Promise<UpdateCheck>;
  onEvent(listener: (event: MainEvent) => void): () => void;
  /** The path of a dropped or pasted file, or "" when it has none (e.g. a screenshot). */
  pathForFile(file: File): string;
}

/**
 * An image on screen, for copying or saving. `src` is the data: URL shown; `path` (a file Duet has
 * shown) or `href` (a web image) is the full-size original; `png` is the shown image drawn as a PNG,
 * for the clipboard when nothing better can be read (SVG, WebP, GIF).
 */
export interface ImageRef {
  src: string;
  name?: string;
  path?: string;
  href?: string;
  png?: string;
}

/** Bridge methods that run in the preload, not over IPC. */
export type LocalApi = "onEvent" | "pathForFile";

export const INVOKE_CHANNELS = [
  "getState", "openChat", "activateChat", "loadTranscript", "send", "interrupt", "closeChat", "reorderChats", "contextDetail",
  "answerPermission", "setModel", "setEffort", "setPermissionMode", "setFastMode", "listCommands",
  "renameChat", "forkChat", "listHistory", "resumeHistory", "locateFolder", "projectFolder", "renameProjectFolder",
  "changeProjectFolder", "moveChat", "dismissFolderHint", "removeWorktree", "setSettings", "setFolderColor", "login", "openExternal",
  "stageFiles", "stageData", "pickFiles", "openFile", "showInFolder", "copyImage", "saveImage", "loadImage", "copyText",
  "previewRewind", "rewind", "retry", "taskOutput", "stopTask", "searchHistory", "exportChat", "mcpStatus", "mcpAction", "artifactUrl", "saveArtifact",
  "installUpdate", "checkForUpdates",
] as const satisfies readonly Exclude<keyof DuetApi, LocalApi>[];

export const EVENT_CHANNEL = "duet:event";
export const invokeChannel = (name: (typeof INVOKE_CHANNELS)[number]) => `duet:${name}`;
