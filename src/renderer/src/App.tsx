import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { activeAlert, describeAlert, inDuetWorktree } from "../../shared/helpers";
import type { ChatView, MainEvent, MissingFolder, MoveResult, OpenRequest, OpenResult, ProfileId, ProjectFolderView } from "../../shared/ipc";
import { ChatPane } from "./ChatPane";
import { getDraft, pruneDrafts, saveDraftsNow, useDraftIds, type Draft } from "./drafts";
import { FolderColorRow } from "./FolderColor";
import { ContextMenu, folderName, NewChatMenu, newChatOptions, sameFolderRequest, type MenuItem, type MenuRow } from "./NewChat";
import { Overview } from "./Overview";
import { HistorySidebar, SettingsPanel } from "./Sidebar";
import { initialState, paneChats, paneOf, reducer, saveSplit, type Action, type Pane } from "./store";
import { TopBar } from "./TopBar";

/**
 * A chat on screen (in either pane) wakes its process (resuming a sleeping chat) and, after a
 * restart, loads the conversation so far from its transcript.
 */
function useShownChat(chat: ChatView | undefined, loaded: boolean, activate: (chatId: string) => void, dispatch: React.Dispatch<Action>) {
  const id = chat?.chatId;
  const needsTranscript = !!chat?.sessionId && !loaded;
  const cwd = chat?.cwd;
  useEffect(() => {
    if (id) activate(id);
  }, [id, activate]);
  useEffect(() => {
    if (!id || !needsTranscript) return;
    window.duet
      .loadTranscript(id)
      .then((events) => dispatch({ type: "transcript", chatId: id, events }))
      // Shown in the conversation, which also ends its "Loading conversation…".
      .catch((err) =>
        dispatch({ type: "transcript", chatId: id, events: [{ kind: "notice", level: "error", text: `Couldn't load the earlier conversation: ${messageOf(err)}` }] }),
      );
  }, [id, needsTranscript, cwd, dispatch]); // a chat whose folder moved finds its history in the new place
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

interface Conflict {
  profileId: ProfileId;
  cwd: string;
  chatTitles: string[];
  canWorktree: boolean;
}

/** A folder that's gone, and what to do again once it's found (given where the needed path is now). */
interface Missing {
  info: MissingFolder;
  retry?: (path: string) => void;
  working?: boolean;
  error?: string;
}

/** Renaming a project's folder on disk, or pointing the project at another folder. */
/** The Move chat to folder dialog. */
interface MoveChatEdit {
  chatId: string;
  working?: boolean;
  error?: string;
}

interface FolderEdit {
  mode: "rename" | "change";
  chatId: string;
  folder: ProjectFolderView;
  name: string;
  working?: boolean;
  error?: string;
}

/** A working chat's tab: eight ticks fading round, in the account colour. */
function Throbber() {
  return (
    <span className="throbber" role="img" aria-label="Working">
      {Array.from({ length: 8 }, (_, i) => <i key={i} />)}
    </span>
  );
}

/** The drag data type of a tab being moved (so files dragged in are never mistaken for one). */
const TAB_DRAG = "application/x-duet-tab";

/** A draft's first line, or what it carries when it's only files. */
const draftSummary = (d: Draft) => {
  const line = d.text.trim().split("\n")[0]!;
  return line ? (line.length > 200 ? `${line.slice(0, 200)}…` : line) : plural(d.attachments.length, "attached file");
};
const plural =(n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
// Events are applied once per frame; a minimized window gets no frames, so a timer flushes them too.
const FLUSH_FALLBACK_MS = 250;
const parentOf = (p: string) => p.replace(/[\\/][^\\/]*[\\/]?$/, "");

function moveSummary(r: Extract<MoveResult, { ok: true }>): string {
  if (r.from === r.to) return `${r.to} is back where it was.`;
  return `Now using ${r.to}: updated ${plural(r.chats, "open chat")} and ${plural(r.sessions, "saved session")}.`;
}

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [error, setError] = useState<string>();
  const [startError, setStartError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [conflict, setConflict] = useState<Conflict>();
  const [missing, setMissing] = useState<Missing>();
  const [folderEdit, setFolderEdit] = useState<FolderEdit>();
  const [moveEdit, setMoveEdit] = useState<MoveChatEdit>();
  const [showHistory, setShowHistory] = useState(false);
  const [historyKey, setHistoryKey] = useState(0);
  const [showSettings, setShowSettings] = useState(false);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; chat: ChatView }>();
  const now = useNow(15_000);

  useEffect(() => {
    // Stream deltas arrive many times a second; apply them once per frame (or per timer tick
    // while the window is minimized and gets no frames), so the queue never piles up.
    let queue: MainEvent[] = [];
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      frame = 0;
      timer = undefined;
      const events = queue;
      queue = [];
      if (events.length) dispatch({ type: "events", events });
    };
    const off = window.duet.onEvent((e) => {
      queue.push(e);
      if (timer) return;
      frame = requestAnimationFrame(flush);
      timer = setTimeout(flush, FLUSH_FALLBACK_MS);
    });
    window.duet
      .getState()
      .then((snapshot) => dispatch({ type: "snapshot", snapshot }))
      .catch((err) => setStartError(messageOf(err)));
    // Anything that slipped through without its own handling still gets said.
    const unhandled = (e: PromiseRejectionEvent) => {
      console.error("[renderer] unhandled:", e.reason);
      setError(messageOf(e.reason));
    };
    window.addEventListener("unhandledrejection", unhandled);
    return () => {
      off();
      window.removeEventListener("unhandledrejection", unhandled);
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, []);

  // Split view: chats on the right have their own tabs and their own open chat. The side you last
  // clicked or typed in is "focused": new chats open there and the tab shortcuts act on it.
  const split = state.rightChatIds.length > 0;
  const leftChats = split ? paneChats(state, "left") : state.chats;
  const rightChats = split ? paneChats(state, "right") : [];
  const leftChat = leftChats.find((c) => c.chatId === state.activeChatId);
  const rightChat = split ? rightChats.find((c) => c.chatId === state.rightActiveChatId) : undefined;
  const focusedPane: Pane = split ? state.focusedPane : "left";
  const active = focusedPane === "right" ? rightChat : leftChat;
  const activeId = state.view === "tabs" ? active?.chatId : undefined;
  const sideOf = (id: string) => (split ? paneChats(state, paneOf(state, id)) : state.chats);
  useEffect(() => {
    if (state.ready) saveSplit(state.rightChatIds, state.rightActiveChatId);
  }, [state.ready, state.rightChatIds, state.rightActiveChatId]);

  // Unsent messages, per chat: kept across tab switches and restarts, dropped when the chat closes.
  const drafts = useDraftIds();
  useEffect(() => {
    if (state.ready) pruneDrafts(state.chats.map((c) => c.chatId));
  }, [state.ready, state.chats]);
  // Rearranging tabs: by dragging, from the tab menu, or Ctrl+Shift+PageUp/PageDown. The window
  // shows the new order at once; the main process keeps it (and saves it for the next start).
  // A drag is over a tab (`over`, landing before or `after` it), the empty end of a side's tab strip
  // (`end`), or a side's conversation (`zone`, which moves it there, or splits the window).
  const [tabDrag, setTabDrag] = useState<{ id: string; over?: string; after?: boolean; end?: Pane; zone?: Pane }>();
  const setOrder = (ids: string[]) => {
    dispatch({ type: "events", events: [{ type: "chatOrder", chatIds: ids }] });
    window.duet.reorderChats(ids).catch((err) => setError(messageOf(err)));
  };
  const moveTab = (id: string, target: string, after: boolean) => {
    if (id === target) return;
    const ids = state.chats.map((c) => c.chatId).filter((x) => x !== id);
    const at = ids.indexOf(target);
    if (at < 0) return;
    ids.splice(after ? at + 1 : at, 0, id);
    setOrder(ids);
  };
  // Left or right past its neighbour on its own side.
  const shiftTab = (id: string, by: -1 | 1) => {
    const side = sideOf(id).map((c) => c.chatId);
    const other = side[side.indexOf(id) + by];
    if (!side.includes(id) || !other) return;
    const ids = state.chats.map((c) => c.chatId);
    const [from, to] = [ids.indexOf(id), ids.indexOf(other)];
    [ids[from], ids[to]] = [ids[to]!, ids[from]!];
    setOrder(ids);
  };
  // Onto a side: beside a tab there, or after its last tab. Onto the right of an unsplit window splits it.
  const dropOn = (id: string, pane: Pane, target?: string, after = true) => {
    if ((split ? paneOf(state, id) : "left") !== pane) dispatch({ type: "movePane", chatId: id, pane });
    const last = (split ? paneChats(state, pane) : pane === "left" ? state.chats : []).filter((c) => c.chatId !== id).at(-1);
    const to = target ?? last?.chatId;
    if (to) moveTab(id, to, target ? after : true);
  };
  const otherPane = (id: string): Pane => (split && paneOf(state, id) === "right" ? "left" : "right");
  const shiftActive = useRef(shiftTab);
  shiftActive.current = shiftTab;
  // Splitting needs another tab to leave behind on the left.
  const canMove = () => split || state.chats.length > 1;
  const toOtherSide = (id: string) => canMove() && dropOn(id, otherPane(id));
  const splitActive = useRef(toOtherSide);
  splitActive.current = toOtherSide;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!activeId) return;
      // Ctrl+\ sends the open tab to the other side (splitting the window if it isn't).
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key === "\\") {
        e.preventDefault();
        return splitActive.current(activeId);
      }
      if (!(e.ctrlKey && e.shiftKey) || (e.key !== "PageUp" && e.key !== "PageDown")) return;
      e.preventDefault();
      shiftActive.current(activeId, e.key === "PageUp" ? -1 : 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeId]);

  // Closing a chat with an unsent message asks first; anything else closes at once.
  const [closing, setClosing] = useState<ChatView>();
  const requestClose = (c: ChatView) => (drafts.has(c.chatId) ? setClosing(c) : void window.duet.closeChat(c.chatId));
  useEffect(() => {
    window.addEventListener("beforeunload", saveDraftsNow);
    return () => window.removeEventListener("beforeunload", saveDraftsNow);
  }, []);

  // A chat whose folder has gone asks where it went instead of failing.
  const activate = useCallback((chatId: string) => {
    window.duet
      .activateChat(chatId)
      .then((r) => {
        if (!r.ok && r.missingFolder) {
          setError(undefined);
          setMissing({ info: r.missingFolder, retry: () => activate(chatId) });
        } else setError(r.ok ? undefined : r.error);
      })
      .catch((err) => setError(messageOf(err)));
  }, []);
  const tabsShown = state.view === "tabs";
  useShownChat(tabsShown ? leftChat : undefined, !!(leftChat && state.logs[leftChat.chatId]?.items.length), activate, dispatch);
  useShownChat(tabsShown ? rightChat : undefined, !!(rightChat && state.logs[rightChat.chatId]?.items.length), activate, dispatch);

  const handleOpen = useCallback((res: OpenResult, profileId?: ProfileId, retry?: (path: string) => void) => {
    if (!res) return;
    if ("error" in res) setError(res.error);
    else if ("conflict" in res) setConflict({ profileId: profileId!, ...res.conflict });
    else if ("missingFolder" in res) setMissing({ info: res.missingFolder, retry });
    else {
      setError(undefined);
      dispatch({ type: "opened", chat: res.chat });
    }
  }, []);

  const newChat = useCallback(
    async (profileId: ProfileId, req: OpenRequest = {}): Promise<void> =>
      handleOpen(await window.duet.openChat(profileId, req), profileId, (path) => void newChat(profileId, { ...req, cwd: path, pickFolder: false })),
    [handleOpen],
  );
  const resume = useCallback(
    async (profileId: ProfileId, sessionId: string): Promise<void> =>
      handleOpen(await window.duet.resumeHistory(profileId, sessionId), profileId, () => void resume(profileId, sessionId)),
    [handleOpen],
  );
  const fork = useCallback(
    async (chatId: string, profileId: ProfileId): Promise<void> =>
      handleOpen(await window.duet.forkChat(chatId), profileId, () => void fork(chatId, profileId)),
    [handleOpen],
  );

  const afterMove = (r: Extract<MoveResult, { ok: true }>) => {
    setError(undefined);
    setNotice(moveSummary(r));
    setHistoryKey((k) => k + 1); // history lists the sessions under their new folder
  };

  const locate = async (m: Missing) => {
    setMissing({ ...m, working: true, error: undefined });
    const r = await window.duet.locateFolder(m.info);
    if (!r) return setMissing({ ...m, working: false });
    if (!r.ok) return setMissing({ ...m, working: false, error: r.error });
    setMissing(undefined);
    afterMove(r);
    m.retry?.(r.path ?? m.info.path);
  };

  const editFolder = async (mode: FolderEdit["mode"], c: ChatView) => {
    const folder = await window.duet.projectFolder(c.chatId).catch((err) => void setError(messageOf(err)));
    if (!folder) return;
    // Gone already: nothing to rename, only somewhere to find.
    if (!folder.exists) return setMissing({ info: { path: folder.root, missing: folder.root, chats: folder.chats.length } });
    setFolderEdit({ mode, chatId: c.chatId, folder, name: folder.name });
  };

  const dropWorktree = async (c: ChatView) => {
    const r = await window.duet.removeWorktree(c.chatId);
    if (!r) return; // cancelled
    if (r.ok) setNotice(`Removed the worktree ${folderName(c.cwd)}.`);
    else setError(r.error);
  };

  const applyFolderEdit = async (f: FolderEdit) => {
    setFolderEdit({ ...f, working: true, error: undefined });
    const r = f.mode === "rename" ? await window.duet.renameProjectFolder(f.chatId, f.name) : await window.duet.changeProjectFolder(f.chatId);
    if (!r) return setFolderEdit(f.mode === "rename" ? undefined : { ...f, working: false }); // no change, or the picker was cancelled
    if (!r.ok) return setFolderEdit({ ...f, working: false, error: r.error });
    setFolderEdit(undefined);
    afterMove(r);
  };

  // Move chat to folder: to the folder it made (toHint), or one you choose.
  const applyMoveChat = async (m: MoveChatEdit, toHint: boolean) => {
    setMoveEdit({ ...m, working: true, error: undefined });
    const r = await window.duet.moveChat(m.chatId, toHint).catch((err): MoveResult => ({ ok: false, error: messageOf(err) }));
    if (!r) return setMoveEdit({ ...m, working: false }); // the picker was cancelled
    if (!r.ok) return setMoveEdit({ ...m, working: false, error: r.error });
    setMoveEdit(undefined);
    setError(undefined);
    setNotice(`The chat now works in ${r.to}.`);
    setHistoryKey((k) => k + 1); // history lists the conversation under its new folder
  };
  const keepHere = (m: MoveChatEdit) => {
    void window.duet.dismissFolderHint(m.chatId).catch((err) => setError(messageOf(err)));
    setMoveEdit(undefined);
  };
  const moving = moveEdit && state.chats.find((c) => c.chatId === moveEdit.chatId);

  const profileOf = (id: ProfileId) => state.profiles.find((p) => p.id === id)!;

  // A colour for every tab in the chat's project folder (null: back to the default).
  const pickColor = (c: ChatView, color: string | null) => {
    setTabMenu(undefined);
    window.duet
      .setFolderColor(c.chatId, color)
      .then((r) => !r.ok && setError(r.error))
      .catch((err) => setError(messageOf(err)));
  };

  // Right-click on a tab: another chat in its folder, on its own account first.
  const tabMenuItems = (c: ChatView): (MenuItem | MenuRow)[] => [
    ...[profileOf(c.profileId), ...state.profiles.filter((p) => p.id !== c.profileId)].map((p) => ({
      label: c.kind === "code" ? `New ${p.label} chat in ${folderName(c.cwd)}` : `New ${p.label} chat`,
      hint: c.kind === "code" ? c.cwd : "No project folder",
      accent: p.accent,
      onClick: () => void newChat(p.id, sameFolderRequest(c)),
    })),
    ...(c.kind === "code"
      ? [
          {
            label: "Folder colour",
            row: (
              <FolderColorRow
                project={c.project ?? folderName(c.cwd)}
                current={c.folderColor}
                auto={state.settings.autoFolderColors}
                onPick={(color) => pickColor(c, color)}
              />
            ),
          },
          { label: "Move chat to folder…", hint: "This chat carries on in another folder; other chats and files stay", onClick: () => setMoveEdit({ chatId: c.chatId }) },
          { label: "Rename project folder…", hint: "Renames it on disk; chats, history and tab colour follow", onClick: () => void editFolder("rename", c) },
          { label: "Change project folder…", hint: "Point the project at another folder", onClick: () => void editFolder("change", c) },
        ]
      : []),
    ...(c.kind === "code" && inDuetWorktree(c.cwd)
      ? [{ label: "Remove worktree…", hint: "Deletes this git worktree and closes its chats; refuses if it has uncommitted changes", onClick: () => void dropWorktree(c) }]
      : []),
    ...(sideOf(c.chatId)[0]?.chatId !== c.chatId ? [{ label: "Move tab left", hint: "Ctrl+Shift+PageUp, or drag the tab", onClick: () => shiftTab(c.chatId, -1) }] : []),
    ...(sideOf(c.chatId).at(-1)?.chatId !== c.chatId ? [{ label: "Move tab right", hint: "Ctrl+Shift+PageDown, or drag the tab", onClick: () => shiftTab(c.chatId, 1) }] : []),
    ...(canMove()
      ? [
          otherPane(c.chatId) === "right"
            ? { label: split ? "Move to the right side" : "Open in split view", hint: "Ctrl+\\, or drag the tab to the right half", onClick: () => toOtherSide(c.chatId) }
            : { label: "Move to the left side", hint: "Ctrl+\\, or drag the tab across", onClick: () => toOtherSide(c.chatId) },
        ]
      : []),
    { label: "Close chat", onClick: () => requestClose(c) },
  ];
  const working = state.chats.filter((c) => c.state === "working").length;
  // "Signed out" already shows in the top bar with its Sign in button; everything else gets a banner.
  const banners = state.profiles.filter((p) => state.status[p.id]?.blocked && state.status[p.id]?.blocked !== "signed out");
  const limitBanners = state.profiles.flatMap((p) => {
    const u = state.usage[p.id];
    if (u?.overageInUse) return [{ p, tone: "red", text: `${p.label} is drawing on usage credits. Its chats pause instead of spending them.` }];
    // Which limit, with its own figure and reset; it goes once that limit resets or a newer reading clears it.
    const a = activeAlert(u, now);
    if (!a) return [];
    const resets = a.resetsAt ? ` Resets ${new Date(a.resetsAt).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}.` : "";
    return a.level === "limit"
      ? [{ p, tone: "red", text: `${p.label} has reached ${describeAlert(a)}; its chats are stopped.${resets}` }]
      : [{ p, tone: "amber", text: `${p.label} is close to ${describeAlert(a)}.${resets}` }];
  });

  const dragOfTab = (e: React.DragEvent) => !!tabDrag && e.dataTransfer.types.includes(TAB_DRAG);
  // One side's tabs (the only side's, unsplit). Dropping a tab from the other side moves it here.
  const tabStrip = (side: Pane, chats: ChatView[]) => (
    <nav
      className={`tabs ${tabDrag?.end === side ? "drop-end" : ""}`}
      data-pane={side}
      onDragOver={(e) => {
        if (!dragOfTab(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        if (tabDrag!.end !== side || tabDrag!.over) setTabDrag({ id: tabDrag!.id, end: side });
      }}
      onDragLeave={(e) => {
        if (tabDrag?.end === side && !e.currentTarget.contains(e.relatedTarget as Node)) setTabDrag({ id: tabDrag.id });
      }}
      onDrop={(e) => {
        const id = e.dataTransfer.getData(TAB_DRAG);
        if (!id) return;
        e.preventDefault();
        dropOn(id, side);
        setTabDrag(undefined);
      }}
    >
          {chats.map((c) => {
            const p = profileOf(c.profileId);
            const bypass = c.permissionMode === "bypassPermissions";
            const color = c.folderColor?.color;
            const dropSide = tabDrag && tabDrag.over === c.chatId && tabDrag.id !== c.chatId ? (tabDrag.after ? "drop-after" : "drop-before") : "";
            return (
              <div
                key={c.chatId}
                data-chat-id={c.chatId}
                className={`tab ${c.chatId === (side === "right" ? state.rightActiveChatId : state.activeChatId) ? "active" : ""} ${c.live ? "" : "asleep"} ${state.status[c.profileId]?.signedIn === false ? "signed-out" : ""} ${drafts.has(c.chatId) ? "has-draft" : ""} ${tabDrag?.id === c.chatId ? "dragging" : ""} ${dropSide} ${color ? "coloured" : ""} ${bypass ? "bypass" : ""}`}
                // Its account's colour (red in bypass mode) for the dot; its project folder's, if it has one, for the tab.
                style={{ "--accent": bypass ? "var(--red)" : p.accent, ...(color ? { "--folder": color } : {}) } as React.CSSProperties}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData(TAB_DRAG, c.chatId);
                  e.dataTransfer.effectAllowed = "move";
                  setTabDrag({ id: c.chatId });
                }}
                onDragOver={(e) => {
                  if (!dragOfTab(e)) return;
                  e.preventDefault();
                  e.stopPropagation(); // the strip's own "after the last tab" doesn't apply
                  e.dataTransfer.dropEffect = "move";
                  const r = e.currentTarget.getBoundingClientRect();
                  const after = e.clientX > r.left + r.width / 2;
                  if (tabDrag!.over !== c.chatId || tabDrag!.after !== after) setTabDrag({ id: tabDrag!.id, over: c.chatId, after });
                }}
                onDrop={(e) => {
                  const id = e.dataTransfer.getData(TAB_DRAG);
                  if (!id) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const r = e.currentTarget.getBoundingClientRect();
                  dropOn(id, side, c.chatId, e.clientX > r.left + r.width / 2);
                  setTabDrag(undefined);
                }}
                onDragEnd={() => setTabDrag(undefined)}
                onClick={() => dispatch({ type: "activate", chatId: c.chatId })}
                onContextMenu={(e) => (e.preventDefault(), setTabMenu({ x: e.clientX, y: e.clientY, chat: c }))}
                title={`${p.label} · ${c.kind === "chat" ? "Chat" : c.cwd}${c.live ? "" : " · asleep"}${drafts.has(c.chatId) ? " · unsent message" : ""}`}
              >
                {c.state === "working" ? <Throbber /> : <span className={`state-dot state-${c.state}`} />}
                {c.kind === "code" && c.project && <span className="tab-project">{c.project}</span>}
                <span className="tab-title">{c.title}</span>
                {drafts.has(c.chatId) && <span className="tab-draft" aria-label="Unsent message">✎</span>}
                <button
                  className="tab-close"
                  aria-label="Close chat"
                  onClick={(e) => {
                    e.stopPropagation();
                    requestClose(c);
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}
          <div className="tab-new">
            {split && side === "right" ? (
              <button className="split-close" title="Close split view: these tabs go back to the left" onClick={() => dispatch({ type: "unsplit" })}>
                ✕
              </button>
            ) : (
              !split && (
                <button
                  className="split-button"
                  disabled={!canMove() || !active}
                  title={canMove() ? "Open this tab on the right, beside another (Ctrl+\, or drag a tab to the right half)" : "Open another chat to split the window"}
                  onClick={() => active && toOtherSide(active.chatId)}
                >
                  ◫
                </button>
              )
            )}
            {state.profiles.map((p) => <NewChatMenu key={p.id} profile={p} current={side === focusedPane ? active : side === "left" ? leftChat : rightChat} onOpen={newChat} />)}
          </div>
        </nav>
  );

  // Dragging a tab over a side's conversation: drop it to move it there (on the right of an unsplit
  // window, that splits it). Only a tab from elsewhere: dropping one where it already is does nothing.
  const dropZone = (side: Pane) => {
    if (!tabDrag || (split ? paneOf(state, tabDrag.id) === side : side === "left")) return null;
    return (
      <div
        className={`pane-drop ${split ? "" : "half"} ${tabDrag.zone === side ? "over" : ""}`}
        onDragOver={(e) => {
          if (!dragOfTab(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          if (tabDrag.zone !== side) setTabDrag({ id: tabDrag.id, zone: side });
        }}
        onDragLeave={() => tabDrag.zone === side && setTabDrag({ id: tabDrag.id })}
        onDrop={(e) => {
          const id = e.dataTransfer.getData(TAB_DRAG);
          if (!id) return;
          e.preventDefault();
          dropOn(id, side);
          setTabDrag(undefined);
        }}
      >
        <span>{split ? `Move to the ${side} side` : "Open on the right"}</span>
      </div>
    );
  };

  const pane = (side: Pane, chat: ChatView | undefined) => (
    <div
      className={`pane ${split && side === focusedPane ? "focused" : ""}`}
      data-pane={side}
      onMouseDownCapture={() => split && side !== focusedPane && dispatch({ type: "focusPane", pane: side })}
      onFocusCapture={() => split && side !== focusedPane && dispatch({ type: "focusPane", pane: side })}
    >
      {split && tabStrip(side, side === "left" ? leftChats : rightChats)}
      <div className="pane-body">
        {chat ? (
          <ChatPane
            key={chat.chatId}
            chat={chat}
            profile={profileOf(chat.profileId)}
            status={state.status[chat.profileId]}
            log={state.logs[chat.chatId]}
            models={state.models[chat.profileId] ?? []}
            settings={state.settings}
            activity={state.activity[chat.chatId]}
            focused={side === focusedPane}
            onFork={(chatId) => void fork(chatId, chat.profileId)}
            onMoveChat={(chatId) => setMoveEdit({ chatId })}
            onMissingFolder={(info, retry) => setMissing({ info, retry })}
          />
        ) : (
          <div className="start">
            {state.profiles.map((p) => (
              <div key={p.id} className="start-card" style={{ "--accent": p.accent } as React.CSSProperties} data-profile={p.id}>
                <div className="start-head"><span className="dot" /> {p.label}</div>
                {newChatOptions(p).map((o) => (
                  <button key={o.kind} data-kind={o.kind} onClick={() => void newChat(p.id, o.req)}>
                    <span>{o.label}</span>
                    <span className="muted small-text">{o.hint}</span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}
        {dropZone(side)}
      </div>
    </div>
  );

  if (!state.ready) {
    return (
      <div className="loading">
        {startError ? <p className="modal-error">Couldn't start: {startError}</p> : "Starting…"}
      </div>
    );
  }

  return (
    <div className="app" onClick={() => setShowSettings(false)}>
      <TopBar appName={state.appName} profiles={state.profiles} status={state.status} usage={state.usage} now={now}>
        <div className="view-toggle">
          <button className={state.view === "tabs" ? "active" : ""} onClick={() => dispatch({ type: "view", view: "tabs" })}>Tabs</button>
          <button className={state.view === "overview" ? "active" : ""} onClick={() => dispatch({ type: "view", view: "overview" })}>
            Overview
            {state.chats.some((c) => c.state === "needs_you") && <span className="badge">{state.chats.filter((c) => c.state === "needs_you").length}</span>}
          </button>
        </div>
        <button className={showHistory ? "active" : ""} onClick={() => (setShowHistory((v) => !v), setHistoryKey((k) => k + 1))}>History</button>
        <span className="settings-anchor">
          <button aria-label="Settings" onClick={(e) => (e.stopPropagation(), setShowSettings((v) => !v))}>⚙</button>
          {showSettings && (
            <SettingsPanel
              settings={state.settings}
              version={state.appVersion}
              updateReady={state.updateReady}
              onChange={(settings) => dispatch({ type: "settings", settings })}
              onClose={() => setShowSettings(false)}
            />
          )}
        </span>
      </TopBar>
      {banners.map((p) => (
        <div key={p.id} className="banner red">
          {p.label}: {state.status[p.id]!.blocked}. Chats on this account can't send.
        </div>
      ))}
      {limitBanners.map((b) => (
        <div key={b.p.id} className={`banner ${b.tone}`} data-profile={b.p.id}>{b.text}</div>
      ))}
      {error && <div className="banner red" onClick={() => setError(undefined)}>{error}</div>}
      {notice && <div className="banner info" title="Click to dismiss" onClick={() => setNotice(undefined)}>{notice}</div>}
      {state.updateReady && (
        <div className="banner update">
          Duet {state.updateReady} is ready to install.
          {working > 0 && ` Restarting stops ${working === 1 ? "the chat that's" : `the ${working} chats`} working.`}{" "}
          <button
            onClick={() =>
              void window.duet.installUpdate().then((r) => {
                if (!r.ok) setError(r.error);
              })
            }
          >
            Restart to update
          </button>{" "}
          <span className="hint">Or it installs next time you quit.</span>
        </div>
      )}

      {state.view === "tabs" && !split && tabStrip("left", leftChats)}
      {tabMenu && <ContextMenu x={tabMenu.x} y={tabMenu.y} items={tabMenuItems(tabMenu.chat)} onClose={() => setTabMenu(undefined)} />}

      <main className="body">
        {showHistory && (
          <HistorySidebar
            profiles={state.profiles}
            refreshKey={historyKey}
            onNew={(id, req) => void newChat(id, req)}
            onResume={(profileId, sessionId) => void resume(profileId, sessionId)}
          />
        )}
        {state.view === "overview" ? (
          <Overview
            chats={state.chats}
            logs={state.logs}
            activity={state.activity}
            profiles={state.profiles}
            status={state.status}
            filter={state.filter}
            groupBy={state.groupBy}
            onFilter={(filter) => dispatch({ type: "filter", filter })}
            onGroupBy={(groupBy) => dispatch({ type: "groupBy", groupBy })}
            onOpen={(chatId) => dispatch({ type: "activate", chatId })}
            onNew={(id, req) => void newChat(id, req)}
          />
        ) : (
          <div className={`panes ${split ? "split" : ""}`}>
            {pane("left", leftChat)}
            {split && pane("right", rightChat)}
          </div>
        )}
      </main>

      {closing && (
        <div className="modal-backdrop" onKeyDown={(e) => e.key === "Escape" && setClosing(undefined)}>
          <div className="modal" data-modal="discard-draft">
            <h3>Discard your unsent message?</h3>
            <p className="muted">{closing.title}</p>
            <blockquote className="draft-quote">{draftSummary(getDraft(closing.chatId))}</blockquote>
            <div className="modal-actions">
              <button className="danger" onClick={() => (setClosing(undefined), void window.duet.closeChat(closing.chatId))}>Discard and close</button>
              <button autoFocus onClick={() => setClosing(undefined)}>Keep chat</button>
            </div>
          </div>
        </div>
      )}

      {conflict && (
        <div className="modal-backdrop">
          <div className="modal">
            <h3>This folder is already in use</h3>
            <p className="muted">{conflict.cwd}</p>
            <ul>{conflict.chatTitles.map((t) => <li key={t}>{t}</li>)}</ul>
            <p>Two chats editing the same checkout can overwrite each other's changes.</p>
            <div className="modal-actions">
              {conflict.canWorktree && (
                <button className="primary" onClick={() => (setConflict(undefined), void newChat(conflict.profileId, { cwd: conflict.cwd, onConflict: "worktree" }))}>
                  New git worktree
                </button>
              )}
              <button onClick={() => (setConflict(undefined), void newChat(conflict.profileId, { cwd: conflict.cwd, onConflict: "proceed" }))}>Use this folder anyway</button>
              <button onClick={() => setConflict(undefined)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {missing && (
        <div className="modal-backdrop">
          <div className="modal" data-modal="missing-folder">
            <h3>Folder not found</h3>
            <p className="path">{missing.info.missing}</p>
            <p>
              This folder has been renamed, moved or deleted. Find where it is now and Duet will move
              {missing.info.chats ? ` ${plural(missing.info.chats, "open chat")} and` : ""} its saved history there.
            </p>
            {missing.info.path !== missing.info.missing && <p className="muted small-text">Needed for {missing.info.path}</p>}
            {missing.error && <p className="modal-error">{missing.error}</p>}
            <div className="modal-actions">
              <button className="primary" disabled={missing.working} onClick={() => void locate(missing)}>Find folder…</button>
              <button disabled={missing.working} onClick={() => setMissing(undefined)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {moveEdit && moving && (
        <div className="modal-backdrop">
          <div className="modal" data-modal="move-chat" onKeyDown={(e) => e.key === "Escape" && !moveEdit.working && setMoveEdit(undefined)}>
            <h3>Move chat to another folder</h3>
            <p className="path">{moving.cwd}</p>
            {moving.folderHint ? (
              <>
                <p>This chat made a new folder, <b>{folderName(moving.folderHint)}</b>. Move the chat there?</p>
                <p className="path">{moving.folderHint}</p>
              </>
            ) : (
              <p>Choose the folder this chat works in from now on.</p>
            )}
            <p className="muted small-text">
              The conversation carries on in the new folder, and Claude is told it moved. The tab, the project name, CLAUDE.md and
              settings follow the new folder. No files are moved, and other chats in {folderName(moving.cwd)} stay where they are.
            </p>
            {(moving.state === "working" || moving.state === "needs_you") && <p className="modal-error">This chat is busy: let it finish first.</p>}
            {moveEdit.error && <p className="modal-error">{moveEdit.error}</p>}
            <div className="modal-actions">
              {moving.folderHint ? (
                <>
                  <button className="primary" autoFocus disabled={moveEdit.working} onClick={() => void applyMoveChat(moveEdit, true)}>
                    Move to {folderName(moving.folderHint)}
                  </button>
                  <button disabled={moveEdit.working} onClick={() => void applyMoveChat(moveEdit, false)}>Choose another…</button>
                  <button disabled={moveEdit.working} onClick={() => keepHere(moveEdit)} title="Stop suggesting this folder for this chat">Keep it here</button>
                </>
              ) : (
                <button className="primary" autoFocus disabled={moveEdit.working} onClick={() => void applyMoveChat(moveEdit, false)}>Choose folder…</button>
              )}
              <button disabled={moveEdit.working} onClick={() => setMoveEdit(undefined)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {folderEdit && (
        <div className="modal-backdrop">
          <form
            className="modal"
            data-modal="folder-edit"
            onSubmit={(e) => (e.preventDefault(), void applyFolderEdit(folderEdit))}
            onKeyDown={(e) => e.key === "Escape" && !folderEdit.working && setFolderEdit(undefined)}
          >
            <h3>{folderEdit.mode === "rename" ? "Rename project folder" : "Change project folder"}</h3>
            <p className="path">{folderEdit.folder.root}</p>
            {folderEdit.mode === "rename" ? (
              <>
                <input
                  className="folder-name"
                  autoFocus
                  spellCheck={false}
                  value={folderEdit.name}
                  onChange={(e) => setFolderEdit({ ...folderEdit, name: e.target.value, error: undefined })}
                />
                <p className="muted small-text">Renames the folder on disk to {parentOf(folderEdit.folder.root)}\{folderEdit.name.trim()}</p>
              </>
            ) : (
              <p>Point this project at a different folder, for example one you moved yourself. Nothing on disk is moved or copied.</p>
            )}
            <p>
              {folderEdit.folder.chats.length
                ? `These chats and the project's saved history follow it: ${folderEdit.folder.chats.join(", ")}.`
                : "The project's saved history follows it."}
              {" "}Running chats in it are put to sleep first.
            </p>
            {folderEdit.folder.busy.length > 0 && (
              <p className="modal-error">Busy right now, so let these finish first: {folderEdit.folder.busy.join(", ")}</p>
            )}
            {folderEdit.error && <p className="modal-error">{folderEdit.error}</p>}
            <div className="modal-actions">
              <button
                type="submit"
                className="primary"
                autoFocus={folderEdit.mode === "change"}
                disabled={folderEdit.working || (folderEdit.mode === "rename" && (!folderEdit.name.trim() || folderEdit.name.trim() === folderEdit.folder.name))}
              >
                {folderEdit.mode === "rename" ? "Rename" : "Choose folder…"}
              </button>
              <button type="button" disabled={folderEdit.working} onClick={() => setFolderEdit(undefined)}>Cancel</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

