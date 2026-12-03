// Full-text search over both accounts' saved conversations, and Markdown export of one.
// Search keeps a text index per session, rebuilt only for sessions that changed since.
import { getSessionMessages, type SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { SessionManager } from "../core/sessionManager.js";
import type { ChatEvent, ProfileId, SearchHit } from "../shared/ipc.js";
import { transcriptToEvents } from "./translate.js";

const MAX_HITS = 40;
const SNIPPET = 70;
const MAX_SESSIONS = 300;

interface Indexed {
  lastModified: number;
  title: string;
  cwd?: string;
  /** The conversation's words, one entry per message, as typed; plus lowercase for matching. */
  parts: { who: "you" | "claude"; text: string; lower: string }[];
}

/** The readable words of a conversation: your messages and Claude's replies, no tool noise. */
function partsOf(messages: SessionMessage[]): Indexed["parts"] {
  const parts: Indexed["parts"] = [];
  for (const e of transcriptToEvents(messages)) {
    if (e.kind === "user" && e.text.trim()) parts.push({ who: "you", text: e.text, lower: e.text.toLowerCase() });
    if (e.kind === "assistant_block" && e.block.type === "text" && e.block.text.trim()) parts.push({ who: "claude", text: e.block.text, lower: e.block.text.toLowerCase() });
  }
  return parts;
}

function snippet(text: string, at: number, length: number): string {
  const start = Math.max(0, at - SNIPPET);
  const end = Math.min(text.length, at + length + SNIPPET);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

export class HistorySearch {
  private readonly index = new Map<string, Indexed>(); // by profile + session

  constructor(private readonly sessions: SessionManager) {}

  async search(profileIds: ProfileId[], query: string): Promise<SearchHit[]> {
    const q = query.trim().toLowerCase();
    if (q.length < 2) return [];
    const hits: SearchHit[] = [];
    for (const profileId of profileIds) {
      const list = (await this.sessions.listHistory(profileId, undefined, MAX_SESSIONS)).sort((a, b) => b.lastModified - a.lastModified);
      for (const s of list) {
        const key = `${profileId}:${s.sessionId}`;
        let entry = this.index.get(key);
        if (!entry || entry.lastModified !== s.lastModified) {
          try {
            const messages = await this.sessions.withProfileFiles(profileId, () => getSessionMessages(s.sessionId, { dir: s.cwd }));
            entry = { lastModified: s.lastModified, title: s.customTitle || s.summary || s.firstPrompt || "Untitled", cwd: s.cwd, parts: partsOf(messages) };
            this.index.set(key, entry);
          } catch {
            continue; // unreadable or gone: skip it
          }
        }
        let count = 0;
        let first: { who: "you" | "claude"; text: string; at: number } | undefined;
        for (const p of entry.parts) {
          let at = p.lower.indexOf(q);
          if (at >= 0 && !first) first = { who: p.who, text: p.text, at };
          while (at >= 0) {
            count++;
            at = p.lower.indexOf(q, at + q.length);
          }
        }
        if (first) {
          hits.push({ profileId, sessionId: s.sessionId, title: entry.title, cwd: entry.cwd, lastModified: s.lastModified, who: first.who, snippet: snippet(first.text, first.at, q.length), matches: count });
        }
      }
    }
    return hits.sort((a, b) => b.lastModified - a.lastModified).slice(0, MAX_HITS);
  }
}

/** A conversation as a Markdown document: your messages, Claude's replies, its tool calls in brief. */
export function conversationMarkdown(title: string, meta: string, events: ChatEvent[]): string {
  const out: string[] = [`# ${title}`, "", `_${meta}_`, ""];
  let speaker: "you" | "claude" | undefined;
  const blocks = new Map<string, Map<number, string>>(); // message id → index → markdown
  const order: (string | { you: string })[] = [];
  for (const e of events) {
    if (e.kind === "user") {
      const files = e.attachments?.length ? `\n\n_Attached: ${e.attachments.map((a) => a.name).join(", ")}_` : "";
      order.push({ you: `${e.text}${files}` });
    } else if (e.kind === "assistant_block") {
      if (!blocks.has(e.messageId)) {
        blocks.set(e.messageId, new Map());
        order.push(e.messageId);
      }
      const b = e.block;
      const md = b.type === "text" ? b.text : b.type === "tool_use" ? `> **${b.name}** ${b.summary.replace(/\n/g, " ")}` : undefined;
      if (md) blocks.get(e.messageId)!.set(e.index, md);
    }
  }
  for (const item of order) {
    if (typeof item === "object") {
      out.push("## You", "", item.you.trim(), "");
      speaker = "you";
      continue;
    }
    const parts = [...blocks.get(item)!.entries()].sort(([a], [b]) => a - b).map(([, md]) => md);
    if (!parts.length) continue;
    if (speaker !== "claude") out.push("## Claude", "");
    speaker = "claude";
    out.push(parts.join("\n\n"), "");
  }
  return `${out.join("\n").trim()}\n`;
}
