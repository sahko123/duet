import { createContext, useContext, useEffect, useState } from "react";
import type { RewindPreview } from "../../shared/ipc";

/** What a message in the log can do, provided by its chat pane. */
export interface ChatActions {
  kind: "chat" | "code";
  /** True while a turn runs or waits on you: going back has to wait. */
  busy: boolean;
  /** Drop this message and what followed; it goes back in the composer to edit. */
  edit(messageId: string): void;
  /** Open the rewind dialog for this message (project chats). */
  rewind(messageId: string): void;
  /** Send the last message again in place of Claude's last reply. */
  retry(): void;
}

export const ChatActionsContext = createContext<ChatActions | undefined>(undefined);
export const useChatActions = () => useContext(ChatActionsContext);

/** Edit and Rewind on one of your messages. */
export function UserMessageActions(props: { messageId: string }) {
  const actions = useChatActions();
  if (!actions || actions.busy || !props.messageId) return null;
  return (
    <div className="msg-actions user-actions">
      <button className="small" title="Go back to this message and edit it; what came after is kept in history" onClick={() => actions.edit(props.messageId)}>
        Edit
      </button>
      {actions.kind === "code" && (
        <button className="small" title="Undo Claude's file changes and/or the conversation since this message" onClick={() => actions.rewind(props.messageId)}>
          Rewind…
        </button>
      )}
    </div>
  );
}

/**
 * Going back to before one of your messages in a project chat: shows which files Claude
 * changed since, then restores the code, the conversation, or both.
 */
export function RewindDialog(props: { chatId: string; messageId: string; onClose: () => void; onRestored: (text: string, attachments: import("../../shared/ipc").AttachmentView[], preset?: import("../../shared/ipc").PresetUse) => void }) {
  const [preview, setPreview] = useState<RewindPreview | null>();
  const [noCode, setNoCode] = useState<string>();
  const [error, setError] = useState<string>();
  const [working, setWorking] = useState(false);

  useEffect(() => {
    window.duet
      .previewRewind(props.chatId, props.messageId)
      .then((r) => (r.ok ? setPreview(r.preview ?? null) : (setPreview(null), setNoCode(r.error))))
      .catch((err: Error) => (setPreview(null), setNoCode(err.message)));
  }, [props.chatId, props.messageId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && props.onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.onClose]);

  const run = async (code: boolean, conversation: boolean) => {
    setWorking(true);
    setError(undefined);
    try {
      const r = await window.duet.rewind(props.chatId, props.messageId, { code, conversation });
      if (!r.ok) return setError(r.error);
      if (r.restored) props.onRestored(r.restored.text, r.restored.attachments, r.restored.preset);
      props.onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setWorking(false);
    }
  };

  const files = preview?.files ?? [];
  const hasCode = files.length > 0;
  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal rewind" role="dialog" aria-label="Rewind" onClick={(e) => e.stopPropagation()}>
        <h3>Rewind to before this message</h3>
        {preview === undefined ? (
          <p className="muted">Checking what Claude changed since…</p>
        ) : hasCode ? (
          <>
            <p>
              {files.length === 1 ? "1 file" : `${files.length} files`} would go back to how they were
              <span className="muted"> (+{preview!.insertions} −{preview!.deletions} lines)</span>:
            </p>
            <ul className="rewind-files">
              {files.slice(0, 12).map((f) => <li key={f} title={f}>{f}</li>)}
              {files.length > 12 && <li className="muted">and {files.length - 12} more</li>}
            </ul>
          </>
        ) : (
          <p className="muted">
            {noCode && /checkpoint/i.test(noCode)
              ? "Files can't be restored to before this message: no backup was taken then (messages sent before Duet 0.1.7 have none)."
              : noCode && !/nothing/i.test(noCode)
                ? noCode
                : "Claude hasn't edited any files since this message."}
          </p>
        )}
        <p className="muted rewind-note">Only edits Claude made with its file tools are restored, not changes from shell commands. The conversation you leave stays in History.</p>
        {error && <div className="permission-error">{error}</div>}
        <div className="permission-actions">
          {hasCode && <button className="primary" disabled={working} onClick={() => void run(true, true)}>Restore code and conversation</button>}
          <button className={hasCode ? "" : "primary"} disabled={working} onClick={() => void run(false, true)}>Conversation only</button>
          {hasCode && <button disabled={working} onClick={() => void run(true, false)}>Code only</button>}
          <button disabled={working} onClick={props.onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
