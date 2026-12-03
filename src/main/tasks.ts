// What Claude is keeping track of beside the conversation: its task list (checklist), and the
// subagents and background shells it starts. Fed from SDK messages; emits whole snapshots.
import { open, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { TaskOutput, TaskView, TodoView } from "../shared/ipc.js";

const STATUSES = new Set(["pending", "in_progress", "completed"]);

/**
 * Claude's task list, rebuilt from its tool calls: TaskCreate's result names the new id
 * ("Task #3 created successfully: …"), TaskUpdate changes one, TodoWrite (older models)
 * replaces the lot. The same calls are in a saved transcript, so history rebuilds it too.
 */
export class TodoTracker {
  private todos: TodoView[] = [];
  private readonly calls = new Map<string, { name: string; input: Record<string, unknown> }>();

  /** A tool call Claude made; returns the new list when it changed it. */
  toolUse(id: string, name: string, input: unknown): TodoView[] | undefined {
    const inp = (input ?? {}) as Record<string, unknown>;
    if (name === "TodoWrite" && Array.isArray(inp.todos)) {
      this.todos = inp.todos.flatMap((t: Record<string, unknown>, i: number): TodoView[] =>
        typeof t?.content === "string"
          ? [{ id: String(i + 1), subject: t.content, status: STATUSES.has(t.status as string) ? (t.status as TodoView["status"]) : "pending", activeForm: typeof t.activeForm === "string" ? t.activeForm : undefined }]
          : [],
      );
      return this.list();
    }
    if (name === "TaskCreate" || name === "TaskUpdate") this.calls.set(id, { name, input: inp });
    return undefined;
  }

  /** That call's result; returns the new list when it changed it. */
  toolResult(id: string, text: string, isError: boolean): TodoView[] | undefined {
    const call = this.calls.get(id);
    if (!call) return undefined;
    this.calls.delete(id);
    if (isError) return undefined;
    const { name, input } = call;
    if (name === "TaskCreate") {
      const newId = /Task #(\S+?) created/.exec(text)?.[1] ?? String(this.todos.length + 1);
      if (typeof input.subject !== "string") return undefined;
      this.todos = [...this.todos.filter((t) => t.id !== newId), { id: newId, subject: input.subject, status: "pending", activeForm: typeof input.activeForm === "string" ? input.activeForm : undefined }];
      return this.list();
    }
    const taskId = String(input.taskId ?? "");
    if (!this.todos.some((t) => t.id === taskId)) return undefined;
    if (input.status === "deleted") this.todos = this.todos.filter((t) => t.id !== taskId);
    else {
      this.todos = this.todos.map((t) =>
        t.id !== taskId ? t : {
          ...t,
          status: STATUSES.has(input.status as string) ? (input.status as TodoView["status"]) : t.status,
          subject: typeof input.subject === "string" ? input.subject : t.subject,
          activeForm: typeof input.activeForm === "string" ? input.activeForm : t.activeForm,
        },
      );
    }
    return this.list();
  }

  private list(): TodoView[] {
    return this.todos.map((t) => ({ ...t }));
  }
}

// "… with ID: b8q. Output is being written to: C:\…\tasks\b8q.output. You will be notified …"
// (the path may contain spaces; it ends at ".output").
const BACKGROUND_OUTPUT = /Command running in background with ID: (\S+?)\.\s+Output is being written to: (.+?\.output)(?=[.\s]|$)/;
const OUTPUT_TAIL = 16 * 1024;

/** Subagents and background shells of one Claude Code process. */
export class TaskTracker {
  private readonly tasks = new Map<string, TaskView>();
  /** Where each shell writes its output (from the Bash result, or the end notification). */
  private readonly outputs = new Map<string, string>();

  /** Reads one SDK message; returns the new task list when it changed. */
  update(msg: SDKMessage): TaskView[] | undefined {
    if (msg.type === "user" && Array.isArray(msg.message.content)) {
      for (const b of msg.message.content) {
        if (b.type !== "tool_result") continue;
        const text = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") : "";
        const m = BACKGROUND_OUTPUT.exec(text);
        if (m) this.outputs.set(m[1]!, m[2]!.trim());
      }
      return undefined;
    }
    if (msg.type !== "system") return undefined;
    const now = Date.now();
    switch (msg.subtype) {
      case "task_started": {
        if (msg.skip_transcript || msg.ambient) return undefined;
        this.tasks.set(msg.task_id, {
          taskId: msg.task_id,
          toolUseId: msg.tool_use_id,
          type: msg.task_type ?? "task",
          description: msg.description,
          subagentType: msg.subagent_type,
          status: "running",
          backgrounded: msg.is_backgrounded ?? false,
          startedAt: now,
          hasOutput: msg.task_type === "local_bash",
        });
        return this.list();
      }
      case "task_progress": {
        const t = this.tasks.get(msg.task_id);
        if (!t) return undefined;
        this.tasks.set(msg.task_id, {
          ...t,
          progress: msg.summary || (msg.last_tool_name ? `${msg.last_tool_name}: ${msg.description}` : msg.description),
          toolUses: msg.usage.tool_uses,
          tokens: msg.usage.total_tokens,
        });
        return this.list();
      }
      case "task_updated": {
        const t = this.tasks.get(msg.task_id);
        if (!t) return undefined;
        const s = msg.patch.status;
        const status: TaskView["status"] = s === "completed" ? "completed" : s === "failed" ? "failed" : s === "killed" ? "stopped" : t.status;
        this.tasks.set(msg.task_id, {
          ...t,
          status,
          description: msg.patch.description ?? t.description,
          backgrounded: msg.patch.is_backgrounded ?? t.backgrounded,
          endedAt: msg.patch.end_time ?? (status !== "running" ? now : t.endedAt),
          summary: msg.patch.error ?? t.summary,
        });
        return this.list();
      }
      case "task_notification": {
        const t = this.tasks.get(msg.task_id);
        if (msg.output_file && t?.type === "local_bash") this.outputs.set(msg.task_id, msg.output_file);
        if (!t) return undefined;
        this.tasks.set(msg.task_id, {
          ...t,
          status: msg.status,
          endedAt: t.endedAt ?? now,
          summary: msg.summary || t.summary,
          toolUses: msg.usage?.tool_uses ?? t.toolUses,
          tokens: msg.usage?.total_tokens ?? t.tokens,
        });
        return this.list();
      }
      default:
        return undefined;
    }
  }

  has(taskId: string): boolean {
    return this.tasks.has(taskId);
  }

  /** The end of a shell's output; only files under Claude Code's own temp folder are read. */
  async output(taskId: string): Promise<TaskOutput | null> {
    const path = this.outputs.get(taskId);
    if (!path || !isAbsolute(path)) return null;
    const rel = relative(resolve(tmpdir(), "claude"), resolve(path));
    if (rel.startsWith("..") || isAbsolute(rel)) return null;
    try {
      const size = (await stat(path)).size;
      const fh = await open(path, "r");
      try {
        const start = Math.max(0, size - OUTPUT_TAIL);
        const buf = Buffer.alloc(size - start);
        await fh.read(buf, 0, buf.length, start);
        return { text: buf.toString("utf8"), truncated: start > 0 };
      } finally {
        await fh.close();
      }
    } catch {
      return { text: "", truncated: false }; // nothing written yet
    }
  }

  private list(): TaskView[] {
    return [...this.tasks.values()].map((t) => ({ ...t }));
  }
}
