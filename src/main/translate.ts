import type { SDKMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { PermissionUpdate } from "@anthropic-ai/claude-agent-sdk";
import type { PermissionRequest } from "../core/sessionManager.js";
import { TodoTracker } from "./tasks.js";
import type { AttachmentKind, AttachmentView, Block, ChatEvent, FormFieldView, PermissionAsk, PermissionView, PresetUse, QuestionView, ToolDetail } from "../shared/ipc.js";
import { parsePreset } from "./presets.js";

const MAX_RESULT_CHARS = 4000;

/** A one-line description of a tool call for the chat view and permission cards. */
export function summariseTool(input: Record<string, unknown>, name?: string): string {
  if (name === "AskUserQuestion") {
    const qs = questionsOf(input);
    if (qs.length) return qs.map((q) => q.question).join(" · ");
  }
  if (name === "ExitPlanMode") return "Plan ready for approval";
  // An MCP tool called with no input: say which server and tool, not "{}".
  if (name?.startsWith("mcp__") && !Object.keys(input).length) {
    const [, server, ...tool] = name.split("__");
    return `${server} · ${tool.join("__")}`;
  }
  const pick = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : undefined);
  const s = pick("command") ?? pick("file_path") ?? pick("path") ?? pick("pattern") ?? pick("url") ?? pick("query") ?? pick("description");
  const text = s ?? JSON.stringify(input);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

const MAX_DETAIL_CHARS = 60_000;
const clip = (t: unknown) => (typeof t === "string" ? (t.length > MAX_DETAIL_CHARS ? t.slice(0, MAX_DETAIL_CHARS) : t) : "");

/** What a file-changing tool call will do, for the diff view. */
export function toolDetail(name: string, input: Record<string, unknown>): ToolDetail | undefined {
  const path = typeof input.file_path === "string" ? input.file_path : undefined;
  if (!path) return undefined;
  if (name === "Edit") return { kind: "edit", path, edits: [{ oldText: clip(input.old_string), newText: clip(input.new_string) }] };
  if (name === "MultiEdit" && Array.isArray(input.edits)) {
    return { kind: "edit", path, edits: input.edits.map((e: Record<string, unknown>) => ({ oldText: clip(e.old_string), newText: clip(e.new_string) })) };
  }
  if (name === "Write") return { kind: "write", path, content: clip(input.content) };
  return undefined;
}

/**
 * The whole tool input, for the expanded tool call: the full command for shell tools, the
 * input as JSON otherwise. Left out when the one-line summary already says everything.
 */
export function toolInputText(input: Record<string, unknown>, summary: string): string | undefined {
  const text =
    typeof input.command === "string" ? input.command
    : typeof input.plan === "string" ? input.plan // ExitPlanMode
    : JSON.stringify(input, null, 2);
  const keys = Object.keys(input);
  const onlyValue = keys.length === 1 ? input[keys[0]!] : undefined;
  if (text === summary || onlyValue === summary) return undefined;
  return clip(text);
}

/** AskUserQuestion's questions, keeping only well-formed ones. */
export function questionsOf(input: Record<string, unknown>): QuestionView[] {
  if (!Array.isArray(input.questions)) return [];
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return input.questions.flatMap((q: Record<string, unknown> | null): QuestionView[] => {
    if (!q || typeof q.question !== "string" || !Array.isArray(q.options)) return [];
    const options = q.options
      .filter((o: Record<string, unknown> | null) => o && typeof o.label === "string")
      .map((o: Record<string, unknown>) => ({ label: o.label as string, description: str(o.description), preview: typeof o.preview === "string" ? o.preview : undefined }));
    return [{ question: q.question, header: str(q.header), options, multiSelect: q.multiSelect === true }];
  });
}

const WHERE: Record<string, string> = {
  session: "for this session",
  localSettings: "in this project (local settings)",
  projectSettings: "in this project (shared settings)",
  userSettings: "everywhere (user settings)",
  cliArg: "for this session",
};

/** A plain description of the rules "Always allow" would add, for its button tooltip. */
export function describeSuggestions(suggestions: PermissionUpdate[] | undefined): string | undefined {
  if (!suggestions?.length) return undefined;
  const parts = suggestions.map((u) => {
    const where = WHERE[u.destination] ?? u.destination;
    switch (u.type) {
      case "addRules":
      case "replaceRules":
        return `${u.behavior === "allow" ? "Allow" : u.behavior === "deny" ? "Deny" : "Ask for"} ${u.rules.map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(", ")} ${where}`;
      case "addDirectories":
        return `Allow access to ${u.directories.join(", ")} ${where}`;
      case "setMode":
        return `Switch to ${u.mode} mode ${where}`;
      default:
        return `${u.type} ${where}`;
    }
  });
  return parts.join("; ");
}

/** An MCP server's form, from the JSON Schema it sent (flat, primitive fields only, per MCP). */
export function formFields(schema: Record<string, unknown> | undefined): FormFieldView[] {
  const props = (schema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set(Array.isArray(schema?.required) ? (schema.required as string[]) : []);
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const num = (v: unknown) => (typeof v === "number" ? v : undefined);
  return Object.entries(props).flatMap(([name, p]): FormFieldView[] => {
    if (!p || typeof p !== "object") return [];
    const base = { name, title: str(p.title) ?? name, description: str(p.description), required: required.has(name) };
    // A choice: enum (with optional enumNames), or oneOf of { const, title }.
    const oneOf = Array.isArray(p.oneOf) ? (p.oneOf as Record<string, unknown>[]).filter((o) => typeof o?.const === "string") : [];
    if (Array.isArray(p.enum) || oneOf.length) {
      const names = Array.isArray(p.enumNames) ? (p.enumNames as unknown[]) : [];
      const options = oneOf.length
        ? oneOf.map((o) => ({ value: o.const as string, label: str(o.title) ?? (o.const as string) }))
        : (p.enum as unknown[]).map((v, i) => ({ value: String(v), label: str(names[i]) ?? String(v) }));
      return [{ ...base, type: "enum", options, default: str(p.default) }];
    }
    if (p.type === "boolean") return [{ ...base, type: "boolean", default: typeof p.default === "boolean" ? p.default : undefined }];
    if (p.type === "number" || p.type === "integer") {
      return [{ ...base, type: p.type, min: num(p.minimum), max: num(p.maximum), default: num(p.default) }];
    }
    return [{ ...base, type: "string", format: str(p.format), min: num(p.minLength), max: num(p.maxLength), default: str(p.default) }];
  });
}

/** What the card for a permission request shows and asks. */
export function permissionView(p: PermissionRequest): PermissionView {
  let ask: PermissionAsk = { kind: "tool" };
  if (p.elicitation) {
    const e = p.elicitation;
    ask = { kind: "elicitation", serverName: e.serverName, message: e.message, mode: e.mode === "url" ? "url" : "form", url: e.url, fields: formFields(e.requestedSchema) };
    return { requestId: p.requestId, toolName: p.toolName, title: e.title ?? `${e.displayName ?? e.serverName} needs your input`, summary: e.message, reason: e.description, ask };
  }
  if (p.toolName === "AskUserQuestion") {
    const questions = questionsOf(p.input);
    if (questions.length) ask = { kind: "questions", questions };
  } else if (p.toolName === "ExitPlanMode") {
    const plan = typeof p.input.plan === "string" ? clip(p.input.plan) : undefined;
    const planFilePath = typeof p.input.planFilePath === "string" ? p.input.planFilePath : undefined;
    ask = { kind: "plan", plan: plan || undefined, planFilePath };
  }
  return {
    requestId: p.requestId,
    toolName: p.toolName,
    title: p.title,
    summary: summariseTool(p.input, p.toolName),
    reason: p.decisionReason,
    ask,
    alwaysAllow: ask.kind === "tool" ? describeSuggestions(p.suggestions) : undefined,
  };
}

function toolBlock(id: string, name: string, rawInput: unknown): Block {
  const input = (rawInput ?? {}) as Record<string, unknown>;
  const summary = summariseTool(input, name);
  const detail = toolDetail(name, input);
  return { type: "tool_use", id, name, summary, detail, input: detail ? undefined : toolInputText(input, summary) };
}

const MAX_RESULT_IMAGE_CHARS = 12_000_000; // base64, across one tool result's images

type ImageBlock = { type: "image"; source?: { type?: string; media_type?: string; data?: string } };
const isImage = (b: unknown): b is ImageBlock => !!b && typeof b === "object" && (b as { type?: unknown }).type === "image";
const dataUrl = (b: ImageBlock) =>
  b.source?.type === "base64" && typeof b.source.data === "string" && /^image\/[a-z0-9.+-]+$/i.test(b.source.media_type ?? "")
    ? `data:${b.source.media_type};base64,${b.source.data}`
    : undefined;

/** Images a tool returned (Read on a picture, screenshots), as data: URLs. */
function resultImages(content: unknown): string[] | undefined {
  if (!Array.isArray(content)) return undefined;
  const out: string[] = [];
  let total = 0;
  for (const b of content) {
    const url = isImage(b) ? dataUrl(b) : undefined;
    if (!url || (total += url.length) > MAX_RESULT_IMAGE_CHARS) continue;
    out.push(url);
  }
  return out.length ? out : undefined;
}

const unescapeAttr = (s: string) => s.replace(/&lt;/g, "<").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const ATTACHED = /^<attached-file name="([^"]*)"(?: path="([^"]*)")?(?: kind="([a-z]+)")?/;

/** A text block Duet wrote for an attached file, read back for the message's file chips. */
function attachedFile(text: string): AttachmentView | undefined {
  const m = ATTACHED.exec(text);
  if (!m) return undefined;
  const kind: AttachmentKind = m[3] === "image" ? "image" : m[3] === "pdf" ? "pdf" : m[3] === "docx" ? "doc" : m[3] === "file" || m[3] === "folder" ? "file" : "text";
  return { id: "", name: unescapeAttr(m[1]!), kind, path: m[2] ? unescapeAttr(m[2]) : undefined };
}

function resultText(content: unknown): string {
  const text =
    typeof content === "string" ? content
    : Array.isArray(content) ? content.map((b) => (b?.type === "text" ? b.text : `[${b?.type}]`)).join("\n")
    : "";
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n… (${text.length - MAX_RESULT_CHARS} more characters)` : text;
}

/**
 * Turns one chat's SDK messages into renderer events. Stateful per chat: text comes from
 * stream deltas, and tool calls are placed at the block index their stream announced.
 * Subagent traffic (parent_tool_use_id set) is left out of the main conversation.
 */
export class Translator {
  private streamMessageId?: string;
  private streamed = new Set<string>(); // message ids whose text arrived as deltas
  private toolIndex = new Map<string, number>();
  private nextFallbackIndex = 1000;
  /** Claude's task list, followed through its tool calls. */
  private readonly todos = new TodoTracker();
  // Thinking summaries streaming in the current message, by block index.
  private thinking = new Map<number, string>();
  private streamedThinking = new Set<string>(); // message ids whose thinking arrived as deltas

  /** `interrupted`: the turn this result ends was stopped by the user. */
  translate(msg: SDKMessage, interrupted = false): ChatEvent[] {
    switch (msg.type) {
      case "stream_event": {
        if (msg.parent_tool_use_id) return [];
        const ev = msg.event;
        if (ev.type === "message_start") {
          this.streamMessageId = ev.message.id;
          this.thinking.clear();
        }
        const id = this.streamMessageId;
        if (!id) return [];
        if (ev.type === "content_block_start") {
          const block = ev.content_block;
          if (block.type === "tool_use") {
            this.toolIndex.set(block.id, ev.index);
            return [{ kind: "activity", activity: { phase: "tool", tool: block.name } }];
          }
          if (block.type === "thinking" || block.type === "redacted_thinking") {
            this.thinking.set(ev.index, "");
            this.streamedThinking.add(id);
            return [
              { kind: "activity", activity: { phase: "thinking" } },
              { kind: "assistant_block", messageId: id, index: ev.index, block: { type: "thinking", text: "", done: false } },
            ];
          }
          if (block.type === "text") return [{ kind: "activity", activity: { phase: "writing" } }];
        }
        if (ev.type === "content_block_delta" && ev.delta.type === "thinking_delta") {
          this.thinking.set(ev.index, (this.thinking.get(ev.index) ?? "") + ev.delta.thinking);
          return [{ kind: "thinking_delta", messageId: id, index: ev.index, text: ev.delta.thinking }];
        }
        if (ev.type === "content_block_stop" && this.thinking.has(ev.index)) {
          const text = this.thinking.get(ev.index)!;
          this.thinking.delete(ev.index);
          return [{ kind: "assistant_block", messageId: id, index: ev.index, block: { type: "thinking", text, done: true } }];
        }
        if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
          this.streamed.add(id);
          return [{ kind: "assistant_delta", messageId: id, index: ev.index, text: ev.delta.text }];
        }
        return [];
      }
      case "assistant": {
        if (msg.parent_tool_use_id) return [];
        const id = msg.message.id;
        const out: ChatEvent[] = [];
        for (const block of msg.message.content) {
          if (block.type === "tool_use") {
            out.push({
              kind: "assistant_block",
              messageId: id,
              index: this.toolIndex.get(block.id) ?? this.nextFallbackIndex++,
              block: toolBlock(block.id, block.name, block.input),
            });
            const todos = this.todos.toolUse(block.id, block.name, block.input);
            if (todos) out.push({ kind: "todos", todos });
          } else if (block.type === "text" && !this.streamed.has(id)) {
            out.push({ kind: "assistant_block", messageId: id, index: this.nextFallbackIndex++, block: { type: "text", text: block.text } });
          } else if (block.type === "thinking" && block.thinking && !this.streamedThinking.has(id)) {
            out.push({ kind: "assistant_block", messageId: id, index: this.nextFallbackIndex++, block: { type: "thinking", text: block.thinking, done: true } });
          }
        }
        if (msg.error) out.push({ kind: "notice", level: "error", text: `Claude Code reported: ${msg.error}` });
        return out;
      }
      case "user": {
        if (msg.parent_tool_use_id || typeof msg.message.content === "string") return [];
        const results = msg.message.content.flatMap((b): ChatEvent[] => {
          if (b.type !== "tool_result") return [];
          const text = resultText(b.content);
          const todos = this.todos.toolResult(b.tool_use_id, text, !!b.is_error);
          const result: ChatEvent = { kind: "tool_result", toolUseId: b.tool_use_id, isError: !!b.is_error, text, images: resultImages(b.content) };
          return todos ? [result, { kind: "todos", todos }] : [result];
        });
        // Tool results go back to the model: it's thinking about them until its next output.
        return results.length ? [...results, { kind: "activity", activity: { phase: "requesting" } }] : results;
      }
      case "tool_progress":
        if (msg.parent_tool_use_id) return [];
        return [{ kind: "activity", activity: { phase: "tool", tool: msg.tool_name, toolSeconds: Math.round(msg.elapsed_time_seconds) } }];
      case "tool_use_summary":
        return msg.summary ? [{ kind: "tool_summary", text: msg.summary }] : [];
      case "result":
        // A finished turn's message ids and tool indexes are never looked up again.
        this.streamed.clear();
        this.streamedThinking.clear();
        this.toolIndex.clear();
        return [{ kind: "activity", activity: { phase: "idle" } }, {
          kind: "result",
          isError: msg.is_error && !interrupted,
          interrupted,
          subtype: msg.subtype,
          equivalentApiCostUsd: msg.total_cost_usd,
          durationMs: msg.duration_ms,
        }];
      case "system":
        if (msg.subtype === "compact_boundary") return [{ kind: "notice", level: "info", text: "Conversation compacted" }];
        if (msg.subtype === "api_retry") return [{ kind: "notice", level: "warn", text: "Retrying the API request…" }];
        if (msg.subtype === "status" && msg.status) return [{ kind: "activity", activity: { phase: msg.status === "compacting" ? "compacting" : "requesting" } }];
        if (msg.subtype === "thinking_tokens") return [{ kind: "activity", activity: { phase: "thinking", thinkingTokens: msg.estimated_tokens } }];
        return [];
      default:
        return [];
    }
  }
}

type RawBlock = { type: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean };

/** Rebuilds a resumed chat's conversation from its transcript, as the same events a live chat sends. */
export function transcriptToEvents(messages: SessionMessage[]): ChatEvent[] {
  const out: ChatEvent[] = [];
  const todos = new TodoTracker();
  for (const m of messages) {
    if (m.parent_tool_use_id) continue;
    const raw = m.message as { id?: string; content?: string | RawBlock[] } | undefined;
    const content = raw?.content;
    if (m.type === "user") {
      if (typeof content === "string") {
        // Claude Code's own wrappers (local command output, caveats) aren't the user's words.
        if (!content.trimStart().startsWith("<")) out.push({ kind: "user", id: m.uuid, text: content });
        continue;
      }
      // One message: the user's words plus what they attached (images, PDFs, files).
      const texts: string[] = [];
      const attachments: AttachmentView[] = [];
      let preset: PresetUse | undefined;
      for (const b of content ?? []) {
        // The preset sent ahead of the message: shown on it, never as part of your words.
        if (b.type === "text" && b.text && !preset && (preset = parsePreset(b.text))) continue;
        if (b.type === "text" && b.text) {
          const file = attachedFile(b.text);
          if (file) {
            // An image or PDF's path line follows its block: fold the path into that chip.
            const prev = attachments.at(-1);
            if (file.kind !== "text" && file.kind !== "file" && prev && prev.kind === file.kind && !prev.path) prev.path = file.path;
            else attachments.push(file);
          } else if (!b.text.trimStart().startsWith("<")) texts.push(b.text);
        }
        if (b.type === "image") {
          const url = dataUrl(b as ImageBlock);
          attachments.push({ id: "", name: "Image", kind: "image", thumb: url });
        }
        if (b.type === "document") {
          const title = (b as { title?: unknown }).title;
          attachments.push({ id: "", name: typeof title === "string" ? title : "Document", kind: "pdf" });
        }
        if (b.type === "tool_result" && b.tool_use_id) {
          const text = resultText(b.content);
          out.push({ kind: "tool_result", toolUseId: b.tool_use_id, isError: !!b.is_error, text, images: resultImages(b.content) });
          const changed = todos.toolResult(b.tool_use_id, text, !!b.is_error);
          if (changed) out.push({ kind: "todos", todos: changed });
        }
      }
      if (texts.length || attachments.length) {
        for (const a of attachments) if (a.name === "Image" && a.path) a.name = a.path.split(/[\\/]/).pop()!;
        out.push({ kind: "user", id: m.uuid, text: texts.join("\n\n"), attachments: attachments.length ? attachments : undefined, ...(preset ? { preset } : {}) });
      }
    } else if (m.type === "assistant" && Array.isArray(content)) {
      const messageId = raw?.id ?? m.uuid;
      content.forEach((b, i) => {
        // Several transcript entries can share one message id, so offset the index by uuid order.
        const index = out.length * 10 + i;
        if (b.type === "text" && b.text) out.push({ kind: "assistant_block", messageId, index, block: { type: "text", text: b.text } });
        if (b.type === "thinking" && b.thinking) out.push({ kind: "assistant_block", messageId, index, block: { type: "thinking", text: b.thinking, done: true } });
        if (b.type === "tool_use" && b.id && b.name) {
          out.push({ kind: "assistant_block", messageId, index, block: toolBlock(b.id, b.name, b.input) });
          const changed = todos.toolUse(b.id, b.name, b.input);
          if (changed) out.push({ kind: "todos", todos: changed });
        }
      });
    }
  }
  return out;
}
