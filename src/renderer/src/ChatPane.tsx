import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  AttachmentView, ChatView, Effort, MissingFolder, Mode, ModelOption, PresetUse, ProfileStatusView, ProfileView, Settings, SlashCommandView, StageResult, TaskView, ToolDetail,
} from "../../shared/ipc";
import { DiffView } from "./Diff";
import { CopyButton, Markdown } from "./Markdown";
import { AttachmentChips, ChatIdContext, FileGallery, ResultImages } from "./Media";
import { PermissionCard } from "./PermissionCard";
import { BackgroundButton, SubagentBox, TASK_LIST_TOOLS, TodoPanel } from "./Activity";
import { FindBar } from "./Find";
import { ContextMeter } from "./Context";
import { PresetBox, PresetTag } from "./Preset";
import { updateDraft, useDraft } from "./drafts";
import { folderName } from "./NewChat";
import { McpButton } from "./Mcp";
import { ArtifactContext, ArtifactPanel, type Artifact } from "./Artifact";
import { ChatActionsContext, RewindDialog, UserMessageActions, useChatActions, type ChatActions } from "./Rewind";
import type { ChatLog, Item, LiveActivity } from "./store";

export { PermissionCard };

export const MODE_LABELS: Record<Mode, string> = {
  default: "Ask each time",
  acceptEdits: "Accept edits",
  plan: "Plan",
  auto: "Auto",
  dontAsk: "Don't ask",
  bypassPermissions: "Bypass permissions",
};
const ALL_EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_LABELS: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

type ToolResult = { isError: boolean; text: string; images?: string[] };

// Memoised, like ItemView below: a streaming reply re-renders the chat many times a second,
// and only the items that changed should redraw (a tool call's diff is costly to rebuild).
const ToolCall = memo(function ToolCall(props: { name: string; summary: string; detail?: ToolDetail; input?: string; result?: ToolResult; task?: TaskView; chatId: string }) {
  const { name, summary, detail, input, result, task } = props;
  return (
    <>
      <details className={`tool ${result?.isError ? "tool-error" : ""}`}>
        <summary>
          <span className="tool-name">{name}</span> <span className="tool-summary">{summary}</span>
          {!result && <span className="muted"> · running…</span>}
        </summary>
        {input && <pre className="tool-input">{input}</pre>}
        {detail && <DiffView detail={detail} />}
        {result && (!detail || result.isError) && <pre className="tool-result">{result.text || "(no output)"}</pre>}
      </details>
      {/* Images the tool returned stay in view, not folded away with its text. */}
      {result?.images && <ResultImages images={result.images} />}
      {/* A subagent or background shell this call started: its live status. */}
      {task && <SubagentBox task={task} chatId={props.chatId} />}
    </>
  );
});

/**
 * A summary of Claude's reasoning. Open and following along while it streams; folded away
 * once done (it remounts on `done`, so the open state resets).
 */
function ThinkingBlock(props: { text: string; done: boolean }) {
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!props.done && body.current) body.current.scrollTop = body.current.scrollHeight;
  });
  if (props.done && !props.text.trim()) return null; // reasoning that came with no summary
  return (
    <details className={`thinking ${props.done ? "done" : "live"}`} open={!props.done}>
      <summary>{props.done ? "Thought process" : <>Thinking<span className="dots" /></>}</summary>
      <div className="thinking-body" ref={body}>
        {props.text || <span className="muted">…</span>}
      </div>
    </details>
  );
}

const fmtSeconds = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`);
const fmtTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** One line saying what Claude is doing right now. */
export function activityLabel(live: LiveActivity | undefined, now: number): string {
  const a = live?.activity;
  if (!a) return "Working";
  const phaseSecs = live ? Math.max(0, Math.round((now - live.since) / 1000)) : 0;
  switch (a.phase) {
    case "thinking":
      return `Thinking${a.thinkingTokens ? ` · ~${fmtTokens(a.thinkingTokens)} tokens` : ""}`;
    case "tool":
      return `Running ${a.tool ?? "a tool"}${(a.toolSeconds ?? phaseSecs) >= 2 ? ` · ${fmtSeconds(a.toolSeconds ?? phaseSecs)}` : ""}`;
    case "writing":
      return "Writing";
    case "compacting":
      return "Compacting the conversation";
    default:
      return "Thinking";
  }
}

function ActivityLine(props: { live?: LiveActivity }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const total = props.live ? Math.round((now - props.live.turnStart) / 1000) : undefined;
  return (
    <div className="activity" role="status" aria-live="polite">
      <span className="spinner" />
      <span className="activity-text">{activityLabel(props.live, now)}<span className="dots" /></span>
      {total !== undefined && total >= 1 && <span className="muted activity-time">{fmtSeconds(total)}</span>}
    </div>
  );
}

function RetryButton() {
  const actions = useChatActions();
  if (!actions || actions.busy) return null;
  return <button className="small" title={actions.kind === "code" ? "Undo the last reply, including its file edits, and send your message again" : "Send your last message again for a new reply"} onClick={() => actions.retry()}>Retry</button>;
}

const ItemView = memo(function ItemView(props: { item: Item; toolResults: ChatLog["toolResults"]; chatId: string; lastReply?: boolean; tasks?: TaskView[] }) {
  const { item, toolResults, chatId } = props;
  switch (item.type) {
    case "user":
      return (
        <div className="msg user">
          <div className="user-wrap">
            <div className="bubble">
              {item.preset && <PresetTag preset={item.preset} />}
              {item.attachments && <AttachmentChips items={item.attachments} />}
              {item.text}
            </div>
            <UserMessageActions messageId={item.id} />
          </div>
        </div>
      );
    case "files":
      return <FileGallery files={item.files} />;
    case "assistant": {
      // Task-list calls are shown by the checklist, not one by one.
      const blocks = Object.entries(item.blocks)
        .sort(([a], [b]) => Number(a) - Number(b))
        .filter(([, b]) => b.type !== "tool_use" || !TASK_LIST_TOOLS.has(b.name));
      if (!blocks.length) return null;
      const hasText = blocks.some(([, b]) => b.type === "text" && b.text.trim());
      return (
        <div className="msg assistant">
          {blocks.map(([i, b]) =>
            b.type === "text" ? <Markdown key={i} text={b.text} />
            : b.type === "thinking" ? <ThinkingBlock key={`${i}-${b.done}`} text={b.text} done={b.done} />
            : (
              <ToolCall
                key={i}
                name={b.name}
                summary={b.summary}
                detail={b.detail}
                input={b.input}
                result={toolResults[b.id]}
                task={props.tasks?.find((t) => t.toolUseId === b.id)}
                chatId={chatId}
              />
            ),
          )}
          {(hasText || props.lastReply) && (
            <div className={`msg-actions ${props.lastReply ? "last" : ""}`}>
              {/* The reply as Claude wrote it (Markdown), its text blocks only. */}
              {hasText && <CopyButton text={() => blocks.flatMap(([, b]) => (b.type === "text" && b.text.trim() ? [b.text.trim()] : [])).join("\n\n")} />}
              {props.lastReply && <RetryButton />}
            </div>
          )}
        </div>
      );
    }
    case "permission":
      return <PermissionCard chatId={chatId} request={item.request} resolved={item.resolved} />;
    case "result":
      return (
        <div className={`result ${item.isError ? "error" : ""}`}>
          {/* An error can arrive with subtype "success" (e.g. "Not logged in"); never label that a success. */}
          {item.interrupted ? "Stopped" : item.isError ? `Turn failed${item.subtype !== "success" ? `: ${item.subtype}` : ""}` : "Done"}
          {item.durationMs !== undefined && ` · ${(item.durationMs / 1000).toFixed(1)} s`}
          {item.equivalentApiCostUsd !== undefined && (
            <span title="Client-side estimate of what this chat so far would cost on the API. Not a bill; usage comes from your plan.">
              {` · chat total ≈ $${item.equivalentApiCostUsd.toFixed(3)} equivalent API cost`}
            </span>
          )}
        </div>
      );
    case "notice":
      return <div className={`notice ${item.level}`}>{item.text}</div>;
    case "summary":
      return <div className="tool-summary-line">{item.text}</div>;
  }
});

function Controls(props: { chat: ChatView; models: ModelOption[]; settings: Settings; onError: (e?: string) => void }) {
  const { chat, models, settings, onError } = props;
  const run = async (p: Promise<{ ok: true } | { ok: false; error: string }>) => {
    try {
      const r = await p;
      onError(r.ok ? undefined : r.error);
    } catch (err) {
      onError((err as Error).message);
    }
  };
  // A restored chat may report a resolved id (claude-…) rather than an alias; keep it selectable.
  const current = models.find((m) => m.value === chat.model);
  const efforts = current?.efforts?.length ? current.efforts : ALL_EFFORTS;
  const modes = (Object.keys(MODE_LABELS) as Mode[]).filter(
    (m) => (m !== "bypassPermissions" || settings.allowBypass || chat.permissionMode === m) && (m !== "auto" || current?.autoMode !== false),
  );
  return (
    <div className="controls">
      <select title="Model" value={chat.model ?? ""} onChange={(e) => void run(window.duet.setModel(chat.chatId, e.target.value))}>
        {!current && chat.model && <option value={chat.model}>{chat.model}</option>}
        {models.map((m) => <option key={m.value} value={m.value} title={m.description}>{m.displayName}</option>)}
      </select>
      <select title="Effort (applies from the next turn)" value={chat.effort ?? "high"} onChange={(e) => void run(window.duet.setEffort(chat.chatId, e.target.value as Effort))}>
        {ALL_EFFORTS.map((e) => (
          <option key={e} value={e}>{EFFORT_LABELS[e]}{efforts.includes(e) ? "" : " (falls back)"}</option>
        ))}
      </select>
      {chat.kind === "code" && (
      <select
        title="Permission mode"
        className={chat.permissionMode === "bypassPermissions" ? "danger" : ""}
        value={chat.permissionMode}
        onChange={(e) => void run(window.duet.setPermissionMode(chat.chatId, e.target.value as Mode))}
      >
        {modes.map((m) => <option key={m} value={m}>{MODE_LABELS[m]}</option>)}
      </select>
      )}
      {current?.fastMode && (
        <label className="fast" title="Fast mode">
          <input type="checkbox" checked={chat.fastMode} onChange={(e) => void run(window.duet.setFastMode(chat.chatId, e.target.checked))} /> Fast
        </label>
      )}
    </div>
  );
}

function SlashMenu(props: { items: SlashCommandView[]; selected: number; onPick: (c: SlashCommandView) => void }) {
  if (!props.items.length) return null;
  return (
    <div className="slash-menu">
      {props.items.map((c, i) => (
        <div key={c.name} className={`slash-item ${i === props.selected ? "selected" : ""}`} onMouseDown={(e) => (e.preventDefault(), props.onPick(c))}>
          <span className="slash-name">/{c.name}</span>
          {c.argumentHint && <span className="muted"> {c.argumentHint}</span>}
          <span className="slash-desc muted">{c.description}</span>
        </div>
      ))}
    </div>
  );
}

type OnMissingFolder = (info: MissingFolder, retry: () => void) => void;

/** What the chat pane can ask of its composer. */
export interface ComposerHandle {
  /** Files dropped anywhere on the chat. */
  addFiles(files: File[]): void;
  /** A message taken back by a rewind, to edit and send again (replaces the draft). */
  restore(text: string, attachments: AttachmentView[], preset?: PresetUse): void;
  showError(message?: string): void;
}

const MAX_PASTE_BYTES = 40 * 1024 * 1024;

/** Base64 of a file's bytes, for pasted data that has no file on disk behind it. */
const toBase64 = (file: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error ?? new Error("could not read the pasted data"));
    reader.readAsDataURL(file);
  });

const pastedName = (f: File) => f.name || (f.type.startsWith("image/") ? `pasted-image.${f.type.slice(6).replace("jpeg", "jpg").replace(/\+.*/, "")}` : "pasted-file");

function Composer(props: {
  chat: ChatView;
  blocked?: string;
  models: ModelOption[];
  settings: Settings;
  onMissingFolder: OnMissingFolder;
  handle: React.MutableRefObject<ComposerHandle | undefined>;
  /** Your earlier messages in this chat, oldest first, for Up/Down recall. */
  history: string[];
  /** The side you're working in, of a split window: only it takes the cursor when its chat changes. */
  focused: boolean;
}) {
  const { chat, blocked } = props;
  // The draft lives in the drafts store, under this chat's id, not in the composer (remade on
  // every tab switch). Anything finishing after you've left this chat still lands in its draft.
  const chatId = chat.chatId;
  const { text, attachments, preset } = useDraft(chatId);
  const setText = (t: string) => updateDraft(chatId, (d) => ({ ...d, text: t }));
  const setAttachments = (change: (a: AttachmentView[]) => AttachmentView[]) => updateDraft(chatId, (d) => ({ ...d, attachments: change(d.attachments) }));
  // One error line, remembering who raised it: a control (model, effort, mode) that later
  // succeeds clears only its own error, never one about sending or attaching.
  const [errorState, setErrorState] = useState<{ text: string; fromControls: boolean }>();
  const error = errorState?.text;
  const setError = (text?: string) => setErrorState(text ? { text, fromControls: false } : undefined);
  const setControlsError = (text?: string) =>
    setErrorState((prev) => (text ? { text, fromControls: true } : prev?.fromControls ? undefined : prev));
  const [commands, setCommands] = useState<SlashCommandView[]>();
  const [selected, setSelected] = useState(0);
  // Where Up/Down recall is in `history` (its length: not recalling), and the draft it left.
  const recall = useRef({ index: props.history.length, draft: "" });
  useEffect(() => {
    recall.current = { index: props.history.length, draft: "" };
  }, [props.history.length]);
  const [staging, setStaging] = useState(0);
  const ref = useRef<HTMLTextAreaElement>(null);
  const sending = useRef(false); // a second Enter while the first send is in flight is ignored
  const busy = chat.state === "working" || chat.state === "needs_you";

  const absorb = (results: StageResult[]) => {
    const added = results.flatMap((r) => r.attachments);
    const errors = results.flatMap((r) => r.errors);
    if (added.length) setAttachments((a) => [...a, ...added]);
    setError(errors.length ? `Couldn't attach ${errors.join("; ")}` : undefined);
  };
  /** Files from a paste or drop: ones on disk go by path, pasted data (screenshots) by content. */
  async function addFiles(files: File[]) {
    if (!files.length) return;
    setStaging((n) => n + 1);
    try {
      const paths: string[] = [];
      const results: StageResult[] = [];
      for (const f of files) {
        const path = window.duet.pathForFile(f);
        if (path) paths.push(path);
        else if (f.size > MAX_PASTE_BYTES) results.push({ attachments: [], errors: [`${pastedName(f)}: over 40 MB`] });
        else results.push(await window.duet.stageData(chat.chatId, pastedName(f), f.type, await toBase64(f)));
      }
      if (paths.length) results.unshift(await window.duet.stageFiles(chat.chatId, paths));
      absorb(results);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setStaging((n) => n - 1);
      ref.current?.focus();
    }
  }
  props.handle.current = {
    addFiles: (files) => void addFiles(files),
    // Into this chat's draft, even if you've switched tabs while the rewind ran.
    // The preset it went with comes back too, for that one message, unless this chat already has one.
    restore: (restoredText, restoredFiles, restoredPreset) => {
      updateDraft(chatId, (d) => ({
        text: restoredText,
        attachments: restoredFiles,
        preset: d.preset ?? (restoredPreset ? { ...restoredPreset, every: false } : undefined),
      }));
      setError(undefined);
      setTimeout(() => {
        const ta = ref.current;
        if (ta) (ta.focus(), ta.setSelectionRange(ta.value.length, ta.value.length));
      });
    },
    showError: (message) => setError(message),
  };

  async function browse() {
    try {
      absorb([await window.duet.pickFiles(chat.chatId)]);
    } catch (err) {
      setError((err as Error).message);
    }
    ref.current?.focus();
  }

  // Back to a chat with a draft: the cursor goes at its end, ready to carry on typing. The other
  // side of a split window changing its chat (a tab dragged off it) leaves the cursor where it is.
  const focused = useRef(props.focused);
  focused.current = props.focused;
  useEffect(() => {
    const ta = ref.current;
    if (ta && focused.current) (ta.focus(), ta.setSelectionRange(ta.value.length, ta.value.length));
  }, [chat.chatId]);

  // Slash menu: only while the whole message is a single "/word" being typed.
  const slashQuery = /^\/(\S*)$/.exec(text)?.[1];
  useEffect(() => {
    if (slashQuery !== undefined && !commands) {
      window.duet
        .listCommands(chat.chatId)
        .then(setCommands)
        .catch(() => setCommands([]));
    }
  }, [slashQuery, commands, chat.chatId]);
  const matches = useMemo(
    () => (slashQuery === undefined ? [] : (commands ?? []).filter((c) => c.name.toLowerCase().startsWith(slashQuery.toLowerCase())).slice(0, 12)),
    [slashQuery, commands],
  );
  const sel = Math.min(selected, Math.max(0, matches.length - 1));

  const canSend = (!!text.trim() || attachments.length > 0) && !blocked && staging === 0;

  async function submit() {
    if (!canSend || sending.current) return;
    sending.current = true;
    try {
      const sentText = text;
      const sentIds = new Set(attachments.map((a) => a.id));
      const sentPreset = preset?.text.trim() ? preset : undefined;
      const res = await window.duet.send(chatId, sentText, [...sentIds], sentPreset && { ...(sentPreset.name ? { name: sentPreset.name } : {}), text: sentPreset.text });
      if (res.ok) {
        // Only what went: anything added to this chat's draft while it was sending stays.
        // A preset for the next message only is used up; one for every message stays.
        updateDraft(chatId, (d) => ({
          text: d.text === sentText ? "" : d.text,
          attachments: d.attachments.filter((a) => !sentIds.has(a.id)),
          preset: sentPreset && !sentPreset.every && d.preset === sentPreset ? undefined : d.preset,
        }));
        setError(undefined);
      } else if (res.missingFolder) {
        setError(undefined);
        props.onMissingFolder(res.missingFolder, () => void submit()); // sent once the folder is found
      } else setError(res.error);
    } finally {
      sending.current = false;
    }
  }

  const pick = (c: SlashCommandView) => {
    setText(`/${c.name} `);
    setSelected(0);
    ref.current?.focus();
  };

  return (
    <div className="composer">
      {(blocked || error) && <div className="composer-error">{blocked ? `Can't send: ${blocked}` : error}</div>}
      {(attachments.length > 0 || staging > 0) && (
        <div className="composer-attachments">
          <AttachmentChips items={attachments} onRemove={(id) => setAttachments((a) => a.filter((x) => x.id !== id))} />
          {staging > 0 && <span className="muted">Attaching…</span>}
        </div>
      )}
      <div className="composer-input">
        <SlashMenu items={matches} selected={sel} onPick={pick} />
        <textarea
          ref={ref}
          value={text}
          placeholder={blocked ? "Sending is blocked for this account" : "Message Claude (Enter to send, Shift+Enter for a new line, / for commands; paste or drop files)"}
          onChange={(e) => {
            setText(e.target.value);
            setSelected(0);
          }}
          onPaste={(e) => {
            // Files (copied in Explorer, or a screenshot) attach; text pastes as text.
            const files = [...e.clipboardData.files];
            if (files.length && !e.clipboardData.types.includes("text/plain")) {
              e.preventDefault();
              void addFiles(files);
            }
          }}
          onKeyDown={(e) => {
            if (matches.length) {
              if (e.key === "ArrowDown") return (e.preventDefault(), setSelected((sel + 1) % matches.length));
              if (e.key === "ArrowUp") return (e.preventDefault(), setSelected((sel - 1 + matches.length) % matches.length));
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) return (e.preventDefault(), pick(matches[sel]!));
            }
            // Up/Down walk through your earlier messages, like the terminal: Up only from the
            // first line, Down only from the last, so moving inside a long draft still works.
            const ta = e.currentTarget;
            const noMods = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;
            if (noMods && e.key === "ArrowUp" && !ta.value.slice(0, ta.selectionStart).includes("\n") && recall.current.index > 0) {
              e.preventDefault();
              if (recall.current.index === props.history.length) recall.current.draft = text;
              recall.current.index -= 1;
              setText(props.history[recall.current.index]!);
              return;
            }
            if (noMods && e.key === "ArrowDown" && !ta.value.slice(ta.selectionEnd).includes("\n") && recall.current.index < props.history.length) {
              e.preventDefault();
              recall.current.index += 1;
              setText(recall.current.index === props.history.length ? recall.current.draft : props.history[recall.current.index]!);
              return;
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
          rows={3}
        />
        {/* After the message box in the page (it comes first for focus and Tab); drawn to its left. */}
        <PresetBox chatId={chatId} preset={preset} />
      </div>
      <div className="composer-row">
        <Controls chat={chat} models={props.models} settings={props.settings} onError={setControlsError} />
        <ContextMeter chat={chat} />
        {chat.kind === "code" ? (
          <span className="chip muted cwd" title={chat.cwd}>{chat.cwd}</span>
        ) : (
          <span className="chip muted cwd" title="No project folder, no file or shell access; web search and fetch only">Chat · web only</span>
        )}
        <button
          className="attach"
          disabled={!!blocked}
          onClick={() => void browse()}
          title={chat.kind === "code" ? "Attach files: images, PDFs, Word documents, text, or any file by its path" : "Attach images, PDFs, Word documents or text files"}
        >
          Attach
        </button>
        {busy && <button onClick={() => void window.duet.interrupt(chat.chatId)}>Stop</button>}
        <button className="send" disabled={!canSend} onClick={() => void submit()}>Send</button>
      </div>
    </div>
  );
}

function Title({ chat }: { chat: ChatView }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(chat.title);
  if (!editing) {
    return (
      <span className="muted chat-title" title="Double-click to rename" onDoubleClick={() => (setValue(chat.title), setEditing(true))}>
        · {chat.title}
      </span>
    );
  }
  const done = (save: boolean) => {
    setEditing(false);
    if (save && value.trim() && value !== chat.title) void window.duet.renameChat(chat.chatId, value);
  };
  return (
    <input
      className="rename"
      autoFocus
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => done(true)}
      onKeyDown={(e) => (e.key === "Enter" ? done(true) : e.key === "Escape" ? done(false) : undefined)}
    />
  );
}

export function ChatPane(props: {
  chat: ChatView;
  profile: ProfileView;
  status?: ProfileStatusView;
  log?: ChatLog;
  models: ModelOption[];
  settings: Settings;
  activity?: LiveActivity;
  /** The side you're working in, of a split window (always, unsplit): keyboard shortcuts act here. */
  focused: boolean;
  onFork: (chatId: string) => void;
  /** Move to folder: opens the dialog for this chat. */
  onMoveChat: (chatId: string) => void;
  onMissingFolder: OnMissingFolder;
}) {
  const { chat, profile, status, log } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  // Follow new output unless the user has scrolled up to read.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
    updateJump();
  });

  // "Start of this reply": shown while the message that began the exchange you're reading has
  // scrolled out of view above (a long reply, read or still streaming); it takes you back to it.
  const [jump, setJump] = useState(false);
  const jumpTarget = useRef<HTMLElement>(undefined);
  function updateJump() {
    const el = scroller.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    // The exchange you're reading: the last one starting (at its line) by the top of the view.
    let target: HTMLElement | undefined;
    for (const m of el.querySelectorAll<HTMLElement>(".msg.user")) {
      const start = m.previousElementSibling instanceof HTMLHRElement ? m.previousElementSibling : m;
      if (start.getBoundingClientRect().top <= top + 40) target = m;
      else break;
    }
    jumpTarget.current = target;
    const show = !!target && target.getBoundingClientRect().bottom < top;
    setJump((was) => (was === show ? was : show));
  }
  const goToStart = () => {
    const el = scroller.current;
    const t = jumpTarget.current;
    if (!el || !t) return;
    const line = t.previousElementSibling instanceof HTMLHRElement ? t.previousElementSibling : t;
    stick.current = false;
    el.scrollTo({ top: el.scrollTop + line.getBoundingClientRect().top - el.getBoundingClientRect().top - 8, behavior: "smooth" });
  };

  // Files dropped anywhere on the chat go to its composer.
  const composer = useRef<ComposerHandle>(undefined);
  const [dragging, setDragging] = useState(false);
  const carriesFiles = (e: React.DragEvent) => e.dataTransfer.types.includes("Files");

  // Ctrl+F finds in this chat (the focused one, of a split window).
  const [finding, setFinding] = useState(false);
  const focused = props.focused;
  useEffect(() => {
    if (!focused) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFinding(true);
        // Already open: put the cursor back in it.
        scroller.current?.closest(".chat")?.querySelector<HTMLInputElement>(".find-bar input")?.select();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focused]);
  const [exportNote, setExportNote] = useState<string>();
  const exportChat = () => {
    window.duet
      .exportChat(chat.chatId)
      .then((r) => r && setExportNote(r.ok ? "Exported" : r.error))
      .catch((err: Error) => setExportNote(err.message))
      .finally(() => setTimeout(() => setExportNote(undefined), 2500));
  };

  // Going back: Edit and Rewind on your messages, Retry on the last reply.
  const [rewindAt, setRewindAt] = useState<string>();
  const busy = chat.state === "working" || chat.state === "needs_you";
  const actions = useMemo<ChatActions>(
    () => ({
      kind: chat.kind,
      busy,
      edit: (messageId) => {
        window.duet
          .rewind(chat.chatId, messageId, { code: false, conversation: true })
          .then((r) => {
            if (!r.ok) return composer.current?.showError(r.error);
            if (r.restored) composer.current?.restore(r.restored.text, r.restored.attachments, r.restored.preset);
          })
          .catch((err: Error) => composer.current?.showError(err.message));
      },
      rewind: (messageId) => setRewindAt(messageId),
      retry: () => {
        window.duet
          .retry(chat.chatId)
          .then((r) => !r.ok && composer.current?.showError(r.error))
          .catch((err: Error) => composer.current?.showError(err.message));
      },
    }),
    [chat.chatId, chat.kind, busy],
  );
  const lastReply = log ? log.items.findLastIndex((it) => it.type === "assistant") : -1;
  const history = useMemo(() => (log?.items ?? []).flatMap((it) => (it.type === "user" && it.text.trim() ? [it.text] : [])), [log?.items]);

  // The artifact previewed beside the conversation (from a code block's Preview).
  const [artifact, setArtifact] = useState<Artifact>();

  const bypass = chat.permissionMode === "bypassPermissions";
  return (
    <ChatIdContext.Provider value={chat.chatId}>
    <ChatActionsContext.Provider value={actions}>
    <ArtifactContext.Provider value={setArtifact}>
    <section
      className={`chat ${bypass ? "bypass" : ""} ${dragging ? "dragging" : ""} ${artifact ? "with-artifact" : ""}`}
      style={{ "--accent": bypass ? "var(--red)" : profile.accent } as React.CSSProperties}
      onDragOver={(e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (!carriesFiles(e)) return;
        e.preventDefault();
        setDragging(false);
        composer.current?.addFiles([...e.dataTransfer.files]);
      }}
    >
      {dragging && <div className="drop-hint">Drop to attach</div>}
      <div className="chat-head">
        <span className="dot" />
        <span>{profile.label}</span>
        <span className="head-project">{chat.kind === "chat" ? "Chat" : chat.project}</span>
        <Title key={chat.chatId + chat.title} chat={chat} />
        {bypass && <span className="state state-error">bypass on</span>}
        {!chat.live && <span className="state" title="The process sleeps until you send or reopen the chat">asleep</span>}
        <span className={`state state-${chat.state}`}>{chat.state.replace("_", " ")}</span>
        <BackgroundButton chatId={chat.chatId} tasks={log?.tasks ?? []} />
        <McpButton chatId={chat.chatId} live={chat.live} />
        <button className="small" onClick={() => setFinding(true)} title="Find in this chat (Ctrl+F)">Find</button>
        <button className="small" disabled={!chat.sessionId} onClick={exportChat} title="Save this conversation as a Markdown file">{exportNote ?? "Export"}</button>
        <button className="small" disabled={!chat.sessionId} onClick={() => props.onFork(chat.chatId)} title="Copy this conversation into a new chat">Fork</button>
        {chat.kind === "code" && (
          // Red once a turn has made a folder of its own here: the chat probably belongs in it.
          <button
            className={`small move-chat ${chat.folderHint ? "hint" : ""}`}
            disabled={busy}
            onClick={() => props.onMoveChat(chat.chatId)}
            title={
              chat.folderHint
                ? `This chat made ${chat.folderHint}. Move the chat there, so it works in that folder from now on`
                : "Move this chat to another folder: the conversation carries on there"
            }
          >
            {chat.folderHint ? `Move to ${folderName(chat.folderHint)}` : "Move chat…"}
          </button>
        )}
      </div>
      {finding && <FindBar root={scroller} onClose={() => setFinding(false)} />}
      <div className="chat-body">
      <div className="chat-main">
      <div
        className="messages"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          updateJump();
        }}
      >
        {!log?.items.length && <div className="empty muted">{chat.sessionId ? "Loading conversation…" : chat.kind === "chat" ? `New ${profile.label} chat` : `New ${profile.label} chat in ${chat.cwd}`}</div>}
        {log?.items.map((item, i) => (
          <Fragment key={i}>
            {/* A line between one exchange and the next: before each of your messages but the first. */}
            {item.type === "user" && i > 0 && <hr className="turn-divider" />}
            <ItemView item={item} toolResults={log.toolResults} chatId={chat.chatId} lastReply={i === lastReply} tasks={log.tasks} />
          </Fragment>
        ))}
        {/* From the moment you send (activity starts with your message), not only once Claude Code reports "working". */}
        {(chat.state === "working" || props.activity) && chat.state !== "needs_you" && <ActivityLine live={props.activity} />}
      </div>
      {jump && (
        <button className="jump-start" title="Back to your message that began this exchange" onClick={goToStart}>
          ↑ Start of this reply
        </button>
      )}
      {log?.todos && log.todos.length > 0 && <TodoPanel todos={log.todos} />}
      <Composer chat={chat} blocked={status?.blocked} models={props.models} settings={props.settings} onMissingFolder={props.onMissingFolder} handle={composer} history={history} focused={props.focused} />
      </div>
      {artifact && <ArtifactPanel artifact={artifact} onClose={() => setArtifact(undefined)} />}
      </div>
      {rewindAt && (
        <RewindDialog
          chatId={chat.chatId}
          messageId={rewindAt}
          onClose={() => setRewindAt(undefined)}
          onRestored={(text, files, preset) => composer.current?.restore(text, files, preset)}
        />
      )}
    </section>
    </ArtifactContext.Provider>
    </ChatActionsContext.Provider>
    </ChatIdContext.Provider>
  );
}
