import type {
  Activity, AppSnapshot, AttachmentView, PresetUse, Block, ChatEvent, ChatView, MainEvent, ModelOption, PermissionView, ProfileId, ProfileStatusView, ProfileView, ProducedFile, Settings, TaskView, TodoView, UsageView,
} from "../../shared/ipc";

export type Item =
  | { type: "user"; id: string; text: string; attachments?: AttachmentView[]; preset?: PresetUse }
  /** Image files the turn made, shown as a gallery. */
  | { type: "files"; id: string; files: ProducedFile[] }
  | { type: "assistant"; messageId: string; blocks: Record<number, Block> }
  | { type: "permission"; request: PermissionView; resolved: boolean }
  | { type: "result"; isError: boolean; interrupted: boolean; subtype: string; equivalentApiCostUsd?: number; durationMs?: number }
  | { type: "notice"; level: "info" | "warn" | "error"; text: string }
  | { type: "summary"; text: string };

/** What a chat is doing now, and since when (both reset when the phase changes). */
export interface LiveActivity {
  activity: Activity;
  since: number;
  turnStart: number;
}

export interface ChatLog {
  items: Item[];
  toolResults: Record<string, { isError: boolean; text: string; images?: string[] }>;
  /** Claude's task list, latest. */
  todos?: TodoView[];
  /** Subagents and background shells of the live process. */
  tasks?: TaskView[];
}

export type View = "tabs" | "overview";
export type Filter = "all" | "needs_you" | "working" | "idle";
export type GroupBy = "project" | "account" | "none";

// A per-viewer convenience, so it lives in localStorage (which may be unavailable).
function savedGroupBy(): GroupBy {
  try {
    const v = localStorage.getItem("duet.groupBy");
    return v === "account" || v === "none" ? v : "project";
  } catch {
    return "project";
  }
}

/** Group label for a chat: "Chats" for plain chats, else its project. */
export const projectOf = (c: ChatView) => (c.kind === "chat" ? "Chats" : (c.project ?? "Other folders"));

export interface State {
  ready: boolean;
  appName: string;
  appVersion: string;
  profiles: ProfileView[];
  status: Partial<Record<ProfileId, ProfileStatusView>>;
  models: Partial<Record<ProfileId, ModelOption[]>>;
  usage: Partial<Record<ProfileId, UsageView>>;
  settings: Settings;
  chats: ChatView[];
  logs: Record<string, ChatLog>;
  activity: Record<string, LiveActivity>;
  /** The left pane's tab (the only pane's, when the window isn't split). */
  activeChatId?: string;
  /** Split view: the chats shown on the right, its open tab, and which side you're working in. */
  rightChatIds: string[];
  rightActiveChatId?: string;
  focusedPane: Pane;
  view: View;
  filter: Filter;
  groupBy: GroupBy;
  /** A newer Duet downloaded and waiting for a restart. */
  updateReady?: string;
}

export type Pane = "left" | "right";

/** The split as it was, so it comes back after a restart (chat ids last across restarts). */
function savedSplit(): Pick<State, "rightChatIds" | "rightActiveChatId"> {
  try {
    const v = JSON.parse(localStorage.getItem("duet.split") ?? "null") as { right?: unknown; active?: unknown } | null;
    const right = Array.isArray(v?.right) ? v.right.filter((x): x is string => typeof x === "string") : [];
    return { rightChatIds: right, rightActiveChatId: typeof v?.active === "string" ? v.active : undefined };
  } catch {
    return { rightChatIds: [] };
  }
}
export function saveSplit(right: string[], active: string | undefined): void {
  try {
    if (right.length) localStorage.setItem("duet.split", JSON.stringify({ right, active }));
    else localStorage.removeItem("duet.split");
  } catch {
    // storage unavailable: the split just won't survive a restart
  }
}

/** Which side a chat is on. */
export const paneOf = (s: Pick<State, "rightChatIds">, chatId: string): Pane => (s.rightChatIds.includes(chatId) ? "right" : "left");
/** A pane's chats, in tab order. */
export const paneChats = (s: Pick<State, "chats" | "rightChatIds">, pane: Pane): ChatView[] =>
  s.chats.filter((c) => paneOf(s, c.chatId) === pane);

/**
 * Keeps the split consistent: the right side holds only open chats, each side's open tab is one
 * of its own, and a side left with nothing closes the split (everything goes back to one pane).
 */
function settle(s: State): State {
  if (!s.ready) return s; // the chat list isn't known yet: keep the saved split for the snapshot
  const ids = new Set(s.chats.map((c) => c.chatId));
  let right = s.rightChatIds.filter((id) => ids.has(id));
  let { activeChatId, rightActiveChatId, focusedPane } = s;
  const left = s.chats.filter((c) => !right.includes(c.chatId));
  if (right.length && !left.length) activeChatId = rightActiveChatId ?? right[0]; // the left emptied: the right's tab carries on
  if (!right.length || !left.length) {
    right = [];
    rightActiveChatId = undefined;
    focusedPane = "left";
  } else {
    if (!activeChatId || right.includes(activeChatId)) activeChatId = left[0]!.chatId;
    if (!rightActiveChatId || !right.includes(rightActiveChatId)) rightActiveChatId = s.chats.find((c) => right.includes(c.chatId))!.chatId;
  }
  return { ...s, rightChatIds: right, activeChatId, rightActiveChatId, focusedPane };
}

/** Shows a chat on whichever side it's on, and works in that side. */
function showChat(s: State, chatId: string | undefined): State {
  if (chatId && paneOf(s, chatId) === "right") return { ...s, rightActiveChatId: chatId, focusedPane: "right", view: "tabs" };
  return { ...s, activeChatId: chatId, focusedPane: "left", view: "tabs" };
}

/** Moves a chat to a side and shows it there; the side it left shows its neighbour. */
function moveToPane(s: State, chatId: string, pane: Pane): State {
  const from = paneOf(s, chatId);
  if (from === pane || !s.chats.some((c) => c.chatId === chatId)) return showChat(s, chatId);
  const before = paneChats(s, from).map((c) => c.chatId);
  const at = before.indexOf(chatId);
  const rest = before.filter((id) => id !== chatId);
  const neighbour = rest[Math.min(at, rest.length - 1)];
  const rightChatIds = pane === "right" ? [...s.rightChatIds, chatId] : s.rightChatIds.filter((id) => id !== chatId);
  const next: State = { ...s, rightChatIds };
  if (from === "left" && s.activeChatId === chatId) next.activeChatId = neighbour;
  if (from === "right" && s.rightActiveChatId === chatId) next.rightActiveChatId = neighbour;
  return settle(showChat(next, chatId));
}

export const initialState: State = {
  ready: false,
  appName: "",
  appVersion: "",
  profiles: [],
  status: {},
  models: {},
  usage: {},
  settings: { allowBypass: false, idleCloseMinutes: 30, maxLiveChats: 6, remoteImages: true, autoFolderColors: false },
  chats: [],
  logs: {},
  activity: {},
  ...savedSplit(),
  focusedPane: "left",
  view: "tabs",
  filter: "all",
  groupBy: savedGroupBy(),
};

export type Action =
  | { type: "snapshot"; snapshot: AppSnapshot }
  | { type: "events"; events: MainEvent[] }
  | { type: "activate"; chatId?: string }
  | { type: "opened"; chat: ChatView }
  | { type: "transcript"; chatId: string; events: ChatEvent[] }
  | { type: "view"; view: View }
  | { type: "filter"; filter: Filter }
  | { type: "groupBy"; groupBy: GroupBy }
  | { type: "settings"; settings: Settings }
  | { type: "movePane"; chatId: string; pane: Pane }
  | { type: "focusPane"; pane: Pane }
  | { type: "unsplit" };

const emptyLog = (): ChatLog => ({ items: [], toolResults: {} });

type AssistantItem = Extract<Item, { type: "assistant" }>;

/** Replaces one block of the message's assistant item (made if it isn't there yet), given what was there. */
function updateBlock(log: ChatLog, messageId: string, index: number, next: (prev: Block | undefined) => Block): ChatLog {
  const items = [...log.items];
  let i = items.findLastIndex((it) => it.type === "assistant" && it.messageId === messageId);
  if (i < 0) {
    items.push({ type: "assistant", messageId, blocks: {} });
    i = items.length - 1;
  }
  const item = items[i] as AssistantItem;
  items[i] = { ...item, blocks: { ...item.blocks, [index]: next(item.blocks[index]) } };
  return { ...log, items };
}

function applyChatEvent(log: ChatLog, e: ChatEvent): ChatLog {
  switch (e.kind) {
    case "user":
      return {
        ...log,
        items: [...log.items, { type: "user", id: e.id, text: e.text, attachments: e.attachments, ...(e.preset ? { preset: e.preset } : {}) }],
        // A finished task list clears with your next message, as in Claude Code.
        todos: log.todos?.every((t) => t.status === "completed") ? undefined : log.todos,
      };
    case "files":
      return { ...log, items: [...log.items, { type: "files", id: e.id, files: e.files }] };
    case "todos":
      return { ...log, todos: e.todos };
    case "tasks":
      return { ...log, tasks: e.tasks };
    case "assistant_block":
      return updateBlock(log, e.messageId, e.index, () => e.block);
    case "assistant_delta":
      return updateBlock(log, e.messageId, e.index, (prev) => ({ type: "text", text: (prev?.type === "text" ? prev.text : "") + e.text }));
    case "thinking_delta":
      return updateBlock(log, e.messageId, e.index, (prev) => ({ type: "thinking", text: (prev?.type === "thinking" ? prev.text : "") + e.text, done: false }));
    case "tool_result":
      return { ...log, toolResults: { ...log.toolResults, [e.toolUseId]: { isError: e.isError, text: e.text, images: e.images } } };
    case "permission":
      return { ...log, items: [...log.items, { type: "permission", request: e.request, resolved: false }] };
    case "permission_resolved":
      return {
        ...log,
        items: log.items.map((it) => (it.type === "permission" && it.request.requestId === e.requestId ? { ...it, resolved: true } : it)),
      };
    case "result":
      return { ...log, items: [...log.items, { type: "result", isError: e.isError, interrupted: e.interrupted, subtype: e.subtype, equivalentApiCostUsd: e.equivalentApiCostUsd, durationMs: e.durationMs }] };
    case "notice":
      return { ...log, items: [...log.items, { type: "notice", level: e.level, text: e.text }] };
    case "tool_summary":
      return { ...log, items: [...log.items, { type: "summary", text: e.text }] };
    case "activity":
      return log; // kept beside the log, not in it
  }
}

function applyActivity(s: State, chatId: string, e: ChatEvent): State {
  const now = Date.now();
  const prev = s.activity[chatId];
  if (e.kind === "user") {
    return { ...s, activity: { ...s.activity, [chatId]: { activity: { phase: "requesting" }, since: now, turnStart: now } } };
  }
  if (e.kind !== "activity") return s;
  const a = e.activity;
  if (a.phase === "idle") {
    const { [chatId]: _done, ...rest } = s.activity;
    return { ...s, activity: rest };
  }
  // Token counts and tool heartbeats refine the current phase without restarting its clock.
  const same = prev && prev.activity.phase === a.phase && prev.activity.tool === a.tool;
  return {
    ...s,
    activity: { ...s.activity, [chatId]: { activity: same ? { ...prev.activity, ...a } : a, since: same ? prev.since : now, turnStart: prev?.turnStart ?? now } },
  };
}

/** Latest assistant text in a chat, for its overview card. */
export function previewOf(chat: ChatView, log?: ChatLog): string {
  if (log) {
    for (let i = log.items.length - 1; i >= 0; i--) {
      const it = log.items[i]!;
      if (it.type !== "assistant") continue;
      const texts = Object.entries(it.blocks)
        .sort(([a], [b]) => Number(a) - Number(b))
        .flatMap(([, b]) => (b.type === "text" ? [b.text] : b.type === "tool_use" ? [`▸ ${b.name} ${b.summary}`] : []));
      if (texts.length) return texts.join("\n").slice(-600);
    }
  }
  return chat.preview;
}

function applyEvent(s: State, e: MainEvent): State {
  switch (e.type) {
    case "profileStatus":
      return { ...s, status: { ...s.status, [e.status.profileId]: e.status } };
    case "profiles":
      return { ...s, profiles: e.profiles };
    case "models":
      return { ...s, models: { ...s.models, [e.profileId]: e.models } };
    case "usage":
      return { ...s, usage: { ...s.usage, [e.usage.profileId]: e.usage } };
    case "settings":
      return { ...s, settings: e.settings };
    case "chatUpdated": {
      const exists = s.chats.some((c) => c.chatId === e.chat.chatId);
      const chats = exists ? s.chats.map((c) => (c.chatId === e.chat.chatId ? e.chat : c)) : [...s.chats, e.chat];
      // Drop the activity only when the chat stops working (stopped, failed, put to sleep), not on
      // updates that arrive before Claude Code has even reported the turn as started.
      const was = s.chats.find((c) => c.chatId === e.chat.chatId)?.state;
      const stopped = was === "working" && e.chat.state !== "working" && e.chat.state !== "needs_you";
      if (!stopped || !s.activity[e.chat.chatId]) return { ...s, chats };
      const { [e.chat.chatId]: _settled, ...activity } = s.activity;
      return { ...s, chats, activity };
    }
    case "chatClosed": {
      // The tab beside it on its own side takes its place.
      const side = paneChats(s, paneOf(s, e.chatId)).map((c) => c.chatId);
      const idx = side.indexOf(e.chatId);
      const rest = side.filter((id) => id !== e.chatId);
      const neighbour = rest[Math.min(idx, rest.length - 1)];
      const chats = s.chats.filter((c) => c.chatId !== e.chatId);
      const { [e.chatId]: _gone, ...logs } = s.logs;
      const { [e.chatId]: _idle, ...activity } = s.activity;
      const activeChatId = s.activeChatId === e.chatId ? neighbour : s.activeChatId;
      const rightActiveChatId = s.rightActiveChatId === e.chatId ? neighbour : s.rightActiveChatId;
      return settle({ ...s, chats, logs, activity, activeChatId, rightActiveChatId });
    }
    case "chatOrder": {
      const pos = new Map(e.chatIds.map((id, i) => [id, i]));
      const at = (c: ChatView) => pos.get(c.chatId) ?? Number.MAX_SAFE_INTEGER;
      return { ...s, chats: [...s.chats].sort((a, b) => at(a) - at(b)) };
    }
    case "focusChat":
      return showChat(s, e.chatId);
    case "chatReset": {
      // Rewound: the conversation is now what came before the chosen message.
      const { [e.chatId]: _idle, ...activity } = s.activity;
      return { ...s, activity, logs: { ...s.logs, [e.chatId]: e.events.reduce(applyChatEvent, emptyLog()) } };
    }
    case "updateReady":
      return { ...s, updateReady: e.version };
    case "chat": {
      const next = applyActivity(s, e.chatId, e.event);
      if (e.event.kind === "activity") return next;
      return { ...next, logs: { ...next.logs, [e.chatId]: applyChatEvent(next.logs[e.chatId] ?? emptyLog(), e.event) } };
    }
  }
}

export function reducer(s: State, a: Action): State {
  switch (a.type) {
    case "snapshot": {
      const { snapshot: snap } = a;
      return settle({
        ...s,
        ready: true,
        appName: snap.appName,
        appVersion: snap.appVersion,
        profiles: snap.profiles,
        status: Object.fromEntries(snap.status.map((x) => [x.profileId, x])),
        models: snap.models,
        usage: Object.fromEntries(snap.usage.map((x) => [x.profileId, x])),
        settings: snap.settings,
        updateReady: snap.updateReady,
        chats: snap.chats,
        activeChatId: s.activeChatId ?? snap.chats.find((c) => !s.rightChatIds.includes(c.chatId))?.chatId,
        // Restored chats show up as cards first.
        view: snap.chats.length > 1 ? "overview" : s.view,
      });
    }
    case "events":
      return a.events.reduce(applyEvent, s);
    case "activate":
      return showChat(s, a.chatId);
    case "opened": {
      // A new chat opens on the side you're working in.
      const exists = s.chats.some((c) => c.chatId === a.chat.chatId);
      const chats = exists ? s.chats : [...s.chats, a.chat];
      const intoRight = !exists && s.focusedPane === "right" && s.rightChatIds.length > 0;
      return showChat({ ...s, chats, rightChatIds: intoRight ? [...s.rightChatIds, a.chat.chatId] : s.rightChatIds }, a.chat.chatId);
    }
    case "movePane":
      return moveToPane(s, a.chatId, a.pane);
    case "focusPane":
      return s.focusedPane === a.pane || (a.pane === "right" && !s.rightChatIds.length) ? s : { ...s, focusedPane: a.pane };
    case "unsplit":
      return { ...s, rightChatIds: [], rightActiveChatId: undefined, focusedPane: "left" };
    case "transcript": {
      // Only fill an empty log: anything already streamed in is newer.
      if (s.logs[a.chatId]?.items.length) return s;
      return { ...s, logs: { ...s.logs, [a.chatId]: a.events.reduce(applyChatEvent, emptyLog()) } };
    }
    case "view":
      return { ...s, view: a.view };
    case "filter":
      return { ...s, filter: a.filter };
    case "groupBy":
      try {
        localStorage.setItem("duet.groupBy", a.groupBy);
      } catch {
        // storage unavailable: the choice just won't survive a restart
      }
      return { ...s, groupBy: a.groupBy };
    case "settings":
      return { ...s, settings: a.settings };
  }
}
