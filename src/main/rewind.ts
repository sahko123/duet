// Going back in a chat: restoring the files Claude edited since one of your messages, and
// dropping that message and everything after it (to edit it, or to retry the last one).
// The conversation part forks the saved session up to just before the message and points
// the card at the fork, so the earlier branch stays in history.
import { forkSession, getSessionMessages, type SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { SessionManager } from "../core/sessionManager.js";
import type { AttachmentView, MainEvent, PresetUse, RewindResult } from "../shared/ipc.js";
import type { Attachments } from "./attachments.js";
import { isBusy, type ChatRecord, type ChatRegistry } from "./chats.js";
import { transcriptToEvents } from "./translate.js";

interface Deps {
  chats: ChatRegistry;
  sessions: SessionManager;
  attachments: Attachments;
  emit: (e: MainEvent) => void;
}

/** A message the user typed (not a tool result or one of Claude Code's own wrappers). */
function isPrompt(m: SessionMessage): boolean {
  if (m.type !== "user" || m.parent_tool_use_id) return false;
  const content = (m.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return !content.trimStart().startsWith("<");
  return Array.isArray(content) && content.some((b: { type?: string; text?: string }) => (b.type === "text" && !!b.text && !b.text.trimStart().startsWith("<")) || b.type === "image" || b.type === "document" || (b.type === "text" && !!b.text?.startsWith("<attached-file")));
}

export class Rewinder {
  constructor(private readonly d: Deps) {}

  private messages(rec: ChatRecord): Promise<SessionMessage[]> {
    const sessionId = rec.sessionId;
    if (!sessionId) return Promise.resolve([]);
    return this.d.sessions.withProfileFiles(rec.profileId, () => getSessionMessages(sessionId, { dir: rec.cwd }));
  }

  /** What restoring files to before `messageId` would change; nothing is touched. */
  async preview(rec: ChatRecord, messageId: string): Promise<RewindResult> {
    if (rec.kind !== "code") return { ok: false, error: "Only project chats have files to restore" };
    const res = await this.d.chats.ensureLive(rec).rewindFiles(messageId, true);
    if (!res.canRewind) return { ok: false, error: res.error ?? "There's nothing to restore for this message" };
    return { ok: true, preview: { files: res.filesChanged ?? [], insertions: res.insertions ?? 0, deletions: res.deletions ?? 0 } };
  }

  async rewind(rec: ChatRecord, messageId: string, what: { code: boolean; conversation: boolean }): Promise<RewindResult> {
    if (isBusy(rec)) return { ok: false, error: "Wait for this turn to finish first" };
    if (!what.code && !what.conversation) return { ok: false, error: "Nothing to rewind" };
    // Files first: their backups belong to this session, not to the fork made below.
    if (what.code) {
      if (rec.kind !== "code") return { ok: false, error: "Only project chats have files to restore" };
      const res = await this.d.chats.ensureLive(rec).rewindFiles(messageId);
      if (!res.canRewind) return { ok: false, error: res.error ?? "These files can't be restored" };
    }
    if (!what.conversation) return { ok: true };
    const messages = await this.messages(rec);
    const at = messages.findIndex((m) => m.uuid === messageId);
    if (at < 0) return { ok: false, error: "That message isn't in the saved conversation" };
    const restored = await this.d.attachments.restage(rec.chatId, rec.kind, (messages[at]!.message as { content?: unknown }).content);
    await this.cutBefore(rec, messages, at);
    return { ok: true, restored };
  }

  /** Your last message again, in place of Claude's reply to it (files are left as they are). */
  async retry(rec: ChatRecord, send: (content: unknown, shown: { text: string; attachments?: AttachmentView[]; preset?: PresetUse }) => void): Promise<RewindResult> {
    if (isBusy(rec)) return { ok: false, error: "Wait for this turn to finish first" };
    const messages = await this.messages(rec);
    const at = messages.findLastIndex(isPrompt);
    if (at < 0) return { ok: false, error: "There's no message to retry" };
    // In a project chat the retry starts from the same files as the first attempt: the
    // reply's edits are undone first (a message with no checkpoint just keeps its files).
    if (rec.kind === "code") await this.d.chats.ensureLive(rec).rewindFiles(messages[at]!.uuid).catch(() => undefined);
    const content = (messages[at]!.message as { content?: unknown }).content;
    // What the message looked like, for the log (its images as thumbnails, files as chips).
    const shown = transcriptToEvents([messages[at]!]).find((e) => e.kind === "user");
    await this.cutBefore(rec, messages, at);
    send(content, { text: shown?.kind === "user" ? shown.text : "", attachments: shown?.kind === "user" ? shown.attachments : undefined, preset: shown?.kind === "user" ? shown.preset : undefined });
    return { ok: true };
  }

  /** Points the card at the conversation up to just before message `at`, and shows that. */
  private async cutBefore(rec: ChatRecord, messages: SessionMessage[], at: number): Promise<void> {
    const kept = messages.slice(0, at);
    const sessionId = rec.sessionId!;
    let next: string | undefined;
    let shown: SessionMessage[] = [];
    if (kept.some(isPrompt)) {
      const last = kept.at(-1)!;
      const forkId = (await this.d.sessions.withProfileFiles(rec.profileId, () => forkSession(sessionId, { dir: rec.cwd, upToMessageId: last.uuid, title: rec.title }))).sessionId;
      next = forkId;
      // The fork's messages carry their own ids: the log must use those to go back again.
      shown = await this.d.sessions.withProfileFiles(rec.profileId, () => getSessionMessages(forkId, { dir: rec.cwd }));
    }
    this.d.chats.switchSession(rec, next); // undefined: it was the first message, start afresh
    this.d.emit({ type: "chatReset", chatId: rec.chatId, events: transcriptToEvents(shown) });
  }
}
