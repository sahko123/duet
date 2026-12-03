// What Claude is working on beside the conversation: its task list, the subagents it runs
// (shown under their Agent call), and background shells (a panel with output and Stop).
import { useEffect, useRef, useState } from "react";
import type { TaskOutput, TaskView, TodoView } from "../../shared/ipc";

/** Tool calls the checklist stands in for; the log leaves them out. */
export const TASK_LIST_TOOLS = new Set(["TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "TodoWrite"]);

const fmtTokens = (n?: number) => (n === undefined ? "" : n >= 1000 ? `${(n / 1000).toFixed(1)}k tokens` : `${n} tokens`);
const fmtTime = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
};

/** Re-renders once a second while `on`, for running clocks. */
function useTick(on: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

/** Claude's task list, above the composer while there's any. */
export function TodoPanel(props: { todos: TodoView[] }) {
  const done = props.todos.filter((t) => t.status === "completed").length;
  const allDone = done === props.todos.length;
  const [open, setOpen] = useState(true);
  // A fresh list (or one with work left) opens; a finished one folds away.
  useEffect(() => setOpen(!allDone), [allDone]);
  if (!props.todos.length) return null;
  const current = props.todos.find((t) => t.status === "in_progress");
  return (
    <div className={`todo-panel ${allDone ? "all-done" : ""}`}>
      <button className="todo-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="todo-caret">{open ? "▾" : "▸"}</span>
        <span>Tasks</span>
        <span className="muted">{done}/{props.todos.length} done</span>
        {!open && current && <span className="todo-now">· {current.activeForm || current.subject}</span>}
      </button>
      {open && (
        <ul className="todo-list">
          {props.todos.map((t) => (
            <li key={t.id} className={`todo todo-${t.status}`}>
              <span className="todo-box" aria-hidden>{t.status === "completed" ? "✓" : t.status === "in_progress" ? "◐" : ""}</span>
              <span className="todo-text">{t.status === "in_progress" && t.activeForm ? t.activeForm : t.subject}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function statusLine(t: TaskView, now: number): string {
  const parts = [
    t.status === "running" ? (t.progress ?? (t.type === "local_bash" ? "Running" : "Starting")) : t.status === "completed" ? "Done" : t.status === "failed" ? "Failed" : "Stopped",
    t.toolUses ? `${t.toolUses} tool use${t.toolUses === 1 ? "" : "s"}` : "",
    fmtTokens(t.tokens),
    fmtTime((t.endedAt ?? now) - t.startedAt),
  ];
  return parts.filter(Boolean).join(" · ");
}

/** A subagent's live status, under the Agent call that started it. */
export function SubagentBox(props: { task: TaskView; chatId: string }) {
  const t = props.task;
  const now = useTick(t.status === "running");
  return (
    <div className={`subagent status-${t.status}`}>
      <div className="subagent-head">
        {t.status === "running" && <span className="spinner" />}
        <span className="subagent-type">{t.type === "local_bash" ? "shell" : (t.subagentType ?? "agent")}</span>
        <span className="subagent-desc">{t.description}</span>
        {t.backgrounded && <span className="chip">background</span>}
        {t.status === "running" && <button className="small" onClick={() => void window.duet.stopTask(props.chatId, t.taskId)}>Stop</button>}
      </div>
      <div className="subagent-status muted">{statusLine(t, now)}</div>
      {t.summary && t.status !== "running" && (
        <details className="subagent-summary">
          <summary>Report</summary>
          <pre>{t.summary}</pre>
        </details>
      )}
    </div>
  );
}

/** A shell's output, refreshed while it runs. */
function OutputView(props: { chatId: string; task: TaskView }) {
  const [out, setOut] = useState<TaskOutput | null>();
  const pre = useRef<HTMLPreElement>(null);
  const running = props.task.status === "running";
  useEffect(() => {
    let live = true;
    const load = () =>
      window.duet
        .taskOutput(props.chatId, props.task.taskId)
        .then((o) => live && setOut(o))
        .catch(() => live && setOut(null));
    void load();
    const t = running ? setInterval(load, 1500) : undefined;
    return () => {
      live = false;
      if (t) clearInterval(t);
    };
  }, [props.chatId, props.task.taskId, running]);
  useEffect(() => {
    if (pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [out?.text]);
  if (out === undefined) return <div className="muted">Loading output…</div>;
  if (out === null) return <div className="muted">No output to show.</div>;
  return (
    <pre className="task-output" ref={pre}>
      {out.truncated && <span className="muted">… (earlier output not shown){"\n"}</span>}
      {out.text || <span className="muted">(nothing written yet)</span>}
    </pre>
  );
}

/** The header button for background work, and its panel. */
export function BackgroundButton(props: { chatId: string; tasks: TaskView[] }) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<string>();
  const running = props.tasks.filter((t) => t.status === "running").length;
  const now = useTick(open && running > 0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);
  if (!props.tasks.length) return null;
  const sorted = [...props.tasks].sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.startedAt - a.startedAt);
  return (
    <div className="background" ref={box}>
      <button className={`small ${running ? "active" : ""}`} onClick={() => setOpen((o) => !o)} title="Subagents and background shells">
        {running ? <><span className="spinner" /> {running} running</> : `Background (${props.tasks.length})`}
      </button>
      {open && (
        <div className="background-panel" role="dialog" aria-label="Background work">
          {sorted.map((t) => (
            <div key={t.taskId} className={`bg-task status-${t.status}`}>
              <div className="bg-task-head">
                <span className="chip">{t.type === "local_bash" ? "Shell" : t.type === "local_agent" ? (t.subagentType ?? "Agent") : t.type}</span>
                <span className="bg-task-desc" title={t.description}>{t.description}</span>
                {t.hasOutput && (
                  <button className="small" onClick={() => setShown((s) => (s === t.taskId ? undefined : t.taskId))}>{shown === t.taskId ? "Hide output" : "Output"}</button>
                )}
                {t.status === "running" && <button className="small" onClick={() => void window.duet.stopTask(props.chatId, t.taskId)}>Stop</button>}
              </div>
              <div className="muted bg-task-status">{statusLine(t, now)}</div>
              {shown === t.taskId && <OutputView chatId={props.chatId} task={t} />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
