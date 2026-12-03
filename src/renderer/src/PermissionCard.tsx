import { useId, useState } from "react";
import type { Mode, PermissionAnswer, PermissionView, QuestionChoice, QuestionView } from "../../shared/ipc";
import { Markdown } from "./Markdown";

type Answer = (a: PermissionAnswer) => void;

/**
 * A card that needs the user: allow a tool call, answer Claude's multiple-choice questions,
 * or approve its plan. Shown in the chat and, compact, on the overview card.
 */
export function PermissionCard(props: { chatId: string; request: PermissionView; resolved?: boolean; compact?: boolean }) {
  const { chatId, request: r, resolved, compact } = props;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const answer: Answer = (a) => {
    setSending(true);
    setError(undefined);
    window.duet
      .answerPermission(chatId, r.requestId, a)
      .then((res) => {
        if (!res.ok) setError(res.error);
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setSending(false));
  };
  const kind = r.ask.kind;
  // On an overview card, questions and plans need the room of the chat: the click opens it.
  const handOff = compact && kind !== "tool";
  return (
    <div
      className={`permission kind-${kind} ${resolved ? "resolved" : ""} ${compact ? "compact" : ""}`}
      onClick={handOff ? undefined : (e) => e.stopPropagation()}
    >
      <div className="permission-title">{titleOf(r)}</div>
      {resolved ? (
        <>
          {kind !== "plan" && <code className="permission-summary">{r.summary}</code>}
          <div className="muted">Answered</div>
        </>
      ) : handOff ? (
        <>
          <div className="permission-summary">{r.summary}</div>
          <div className="muted">Open the chat to answer</div>
        </>
      ) : (
        <fieldset disabled={sending} className="permission-body">
          {r.ask.kind === "questions" ? <QuestionForm questions={r.ask.questions} answer={answer} />
          : r.ask.kind === "plan" ? <PlanApproval plan={r.ask.plan} planFilePath={r.ask.planFilePath} answer={answer} />
          : r.ask.kind === "elicitation" ? <ElicitationForm ask={r.ask} reason={r.reason} answer={answer} />
          : <ToolPrompt request={r} compact={compact} answer={answer} />}
        </fieldset>
      )}
      {error && <div className="permission-error">{error}</div>}
    </div>
  );
}

type ElicitationAsk = Extract<PermissionView["ask"], { kind: "elicitation" }>;
type FieldValue = string | number | boolean;

/** An MCP server's request: its form (fields from its schema), or a page to open. */
function ElicitationForm(props: { ask: ElicitationAsk; reason?: string; answer: Answer }) {
  const { ask, answer } = props;
  const [values, setValues] = useState<Record<string, FieldValue | undefined>>(() =>
    Object.fromEntries(ask.fields.map((f) => [f.name, f.default ?? (f.type === "boolean" ? false : undefined)])),
  );
  const [opened, setOpened] = useState(false);
  const set = (name: string, v: FieldValue | undefined) => setValues((s) => ({ ...s, [name]: v }));
  const problems = ask.fields.flatMap((f) => {
    const v = values[f.name];
    if (v === undefined || v === "") return f.required ? [`${f.title} is required`] : [];
    if ((f.type === "number" || f.type === "integer") && typeof v === "number") {
      if (f.type === "integer" && !Number.isInteger(v)) return [`${f.title} must be a whole number`];
      if (f.min !== undefined && v < f.min) return [`${f.title} must be at least ${f.min}`];
      if (f.max !== undefined && v > f.max) return [`${f.title} must be at most ${f.max}`];
    }
    return [];
  });
  const submit = () => {
    const content: Record<string, FieldValue> = {};
    for (const f of ask.fields) {
      const v = values[f.name];
      if (v !== undefined && v !== "") content[f.name] = v;
    }
    answer({ kind: "elicit", action: "accept", content });
  };
  return (
    <>
      <div className="muted elicit-server">From the MCP server <strong>{ask.serverName}</strong></div>
      <div className="elicit-message">{ask.message}</div>
      {props.reason && <div className="muted">{props.reason}</div>}
      {ask.mode === "url" ? (
        <>
          {ask.url && <code className="permission-summary">{ask.url}</code>}
          <div className="permission-actions">
            <button className={opened ? "" : "primary"} disabled={!ask.url} onClick={() => ask.url && (void window.duet.openExternal(ask.url), setOpened(true))}>Open in browser</button>
            <button className={opened ? "primary" : ""} onClick={() => answer({ kind: "elicit", action: "accept" })}>Done</button>
            <button onClick={() => answer({ kind: "elicit", action: "decline" })}>Decline</button>
          </div>
        </>
      ) : (
        <>
          <div className="elicit-fields">
            {ask.fields.map((f) => (
              <label key={f.name} className={`elicit-field type-${f.type}`}>
                {f.type === "boolean" ? (
                  <span className="elicit-check">
                    <input type="checkbox" checked={values[f.name] === true} onChange={(e) => set(f.name, e.target.checked)} />
                    <span>{f.title}{f.required && <span className="req"> *</span>}</span>
                  </span>
                ) : (
                  <>
                    <span className="elicit-label">{f.title}{f.required && <span className="req"> *</span>}</span>
                    {f.type === "enum" ? (
                      <select value={String(values[f.name] ?? "")} onChange={(e) => set(f.name, e.target.value || undefined)}>
                        <option value="">Choose…</option>
                        {f.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    ) : f.type === "number" || f.type === "integer" ? (
                      <input
                        type="number"
                        min={f.min}
                        max={f.max}
                        step={f.type === "integer" ? 1 : "any"}
                        value={values[f.name] === undefined ? "" : String(values[f.name])}
                        onChange={(e) => set(f.name, e.target.value === "" ? undefined : Number(e.target.value))}
                      />
                    ) : (
                      <input
                        type={f.format === "email" ? "email" : f.format === "uri" ? "url" : f.format === "date" ? "date" : f.format === "date-time" ? "datetime-local" : "text"}
                        maxLength={f.max}
                        value={String(values[f.name] ?? "")}
                        onChange={(e) => set(f.name, e.target.value)}
                      />
                    )}
                  </>
                )}
                {f.description && <span className="muted elicit-desc">{f.description}</span>}
              </label>
            ))}
          </div>
          <div className="permission-actions">
            <button className="primary" disabled={problems.length > 0} title={problems.join("; ") || undefined} onClick={submit}>Submit</button>
            <button onClick={() => answer({ kind: "elicit", action: "decline" })}>Decline</button>
          </div>
        </>
      )}
    </>
  );
}

function titleOf(r: PermissionView): string {
  if (r.ask.kind === "elicitation") return r.title ?? `${r.ask.serverName} needs your input`;
  if (r.ask.kind === "questions") return r.ask.questions.length > 1 ? "Claude has some questions" : "Claude has a question";
  if (r.ask.kind === "plan") return "Claude's plan is ready";
  return r.title ?? `Allow ${r.toolName}?`;
}

function ToolPrompt(props: { request: PermissionView; compact?: boolean; answer: Answer }) {
  const { request: r, compact, answer } = props;
  const [feedback, setFeedback] = useState("");
  const deny = () => answer({ kind: "deny", feedback: feedback.trim() || undefined });
  return (
    <>
      <code className="permission-summary">{r.summary}</code>
      {r.reason && !compact && <div className="muted">{r.reason}</div>}
      <div className="permission-actions">
        <button className="primary" onClick={() => answer({ kind: "allow" })}>Allow</button>
        {r.alwaysAllow && !compact && (
          <button title={r.alwaysAllow} onClick={() => answer({ kind: "allow", always: true })}>Always allow</button>
        )}
        <button onClick={deny}>Deny</button>
        {!compact && (
          <input
            className="permission-feedback"
            placeholder="Or tell Claude what to do instead…"
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && feedback.trim()) deny();
            }}
          />
        )}
      </div>
      {r.alwaysAllow && !compact && <div className="muted permission-rule">Always allow: {r.alwaysAllow}</div>}
    </>
  );
}

type Draft = { selected: string[]; other: string; otherOn: boolean; notes: string; notesOn: boolean };
const EMPTY: Draft = { selected: [], other: "", otherOn: false, notes: "", notesOn: false };

const answered = (d: Draft | undefined) => !!d && (d.selected.length > 0 || (d.otherOn && d.other.trim().length > 0));

/** Claude's AskUserQuestion: one block per question, each with its options and an "Other" answer. */
function QuestionForm(props: { questions: QuestionView[]; answer: Answer }) {
  const { questions, answer } = props;
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const update = (q: string, patch: Partial<Draft>) => setDrafts((d) => ({ ...d, [q]: { ...EMPTY, ...d[q], ...patch } }));
  const complete = questions.every((q) => answered(drafts[q.question]));
  const submit = () => {
    const answers: Record<string, QuestionChoice> = {};
    for (const q of questions) {
      const d = drafts[q.question];
      if (!d) continue;
      answers[q.question] = {
        selected: d.selected,
        other: d.otherOn && d.other.trim() ? d.other.trim() : undefined,
        notes: d.notesOn && d.notes.trim() ? d.notes.trim() : undefined,
      };
    }
    answer({ kind: "questions", answers });
  };
  return (
    <>
      {questions.map((q, i) => (
        <QuestionBlock
          key={q.question}
          index={i}
          question={q}
          draft={drafts[q.question] ?? EMPTY}
          onChange={(patch) => update(q.question, patch)}
          onSubmit={complete ? submit : undefined}
        />
      ))}
      <div className="permission-actions">
        <button className="primary" disabled={!complete} onClick={submit} title={complete ? undefined : "Answer every question first"}>
          Submit {questions.length > 1 ? "answers" : "answer"}
        </button>
        <button onClick={() => answer({ kind: "deny" })}>Skip</button>
      </div>
    </>
  );
}

function QuestionBlock(props: { index: number; question: QuestionView; draft: Draft; onChange: (patch: Partial<Draft>) => void; onSubmit?: () => void }) {
  const { index, question: q, draft: d, onChange, onSubmit } = props;
  const [focused, setFocused] = useState<string>();
  const name = `${useId()}-q${index}`; // radio groups unique per card
  const pick = (label: string) => {
    if (q.multiSelect) onChange({ selected: d.selected.includes(label) ? d.selected.filter((l) => l !== label) : [...d.selected, label] });
    else onChange({ selected: [label], otherOn: false }); // one answer: an option or Other
  };
  const toggleOther = () => {
    if (q.multiSelect) onChange({ otherOn: !d.otherOn });
    else onChange({ otherOn: true, selected: [] });
  };
  const preview = q.options.find((o) => o.label === (focused ?? d.selected[0]))?.preview;
  const hasPreviews = q.options.some((o) => o.preview);
  return (
    <div className="question">
      <div className="question-head">
        {q.header && <span className="chip question-chip">{q.header}</span>}
        <span className="question-text">{q.question}</span>
        {q.multiSelect && <span className="muted question-hint">Pick any</span>}
      </div>
      <div className={`question-body ${hasPreviews ? "with-preview" : ""}`}>
        <div className="question-options" role={q.multiSelect ? "group" : "radiogroup"} aria-label={q.question}>
          {q.options.map((o) => {
            const on = d.selected.includes(o.label);
            return (
              <label key={o.label} className={`option ${on ? "on" : ""}`} onMouseEnter={() => setFocused(o.label)} onMouseLeave={() => setFocused(undefined)}>
                <input type={q.multiSelect ? "checkbox" : "radio"} name={name} checked={on} onChange={() => pick(o.label)} onFocus={() => setFocused(o.label)} />
                <span className="option-text">
                  <span className="option-label">{o.label}</span>
                  {o.description && o.description !== o.label && <span className="option-desc muted">{o.description}</span>}
                </span>
              </label>
            );
          })}
          <label className={`option ${d.otherOn ? "on" : ""}`}>
            <input type={q.multiSelect ? "checkbox" : "radio"} name={name} checked={d.otherOn} onChange={toggleOther} />
            <span className="option-text">
              <span className="option-label">Other</span>
              {d.otherOn && (
                <input
                  className="option-other"
                  autoFocus
                  placeholder="Type your answer…"
                  value={d.other}
                  onChange={(e) => onChange({ other: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && onSubmit) onSubmit();
                  }}
                />
              )}
            </span>
          </label>
        </div>
        {hasPreviews && (
          <div className="question-preview">{preview ? <Markdown text={preview} /> : <span className="muted">Point at an option to preview it</span>}</div>
        )}
      </div>
      {d.notesOn ? (
        <textarea className="question-notes" rows={2} autoFocus placeholder="A note for Claude about this answer…" value={d.notes} onChange={(e) => onChange({ notes: e.target.value })} />
      ) : (
        <button className="link small" onClick={() => onChange({ notesOn: true })}>Add a note</button>
      )}
    </div>
  );
}

/** ExitPlanMode: approve the plan and pick how the work goes, or send it back with feedback. */
function PlanApproval(props: { plan?: string; planFilePath?: string; answer: Answer }) {
  const { plan, planFilePath, answer } = props;
  const [feedback, setFeedback] = useState("");
  const approve = (mode: Exclude<Mode, "plan">) => answer({ kind: "plan", mode });
  return (
    <>
      {plan ? <div className="plan-body"><Markdown text={plan} /></div> : <div className="muted">The plan is in Claude's message above.</div>}
      {planFilePath && <div className="muted plan-path" title={planFilePath}>Saved to {planFilePath}</div>}
      <div className="permission-actions">
        <button className="primary" onClick={() => approve("acceptEdits")} title="Leave plan mode; file edits go ahead without asking">Approve, accept edits</button>
        <button onClick={() => approve("default")} title="Leave plan mode; each edit is asked about">Approve, ask before edits</button>
      </div>
      <textarea
        className="plan-feedback"
        rows={2}
        placeholder="Or tell Claude what to change, then Keep planning…"
        value={feedback}
        onChange={(e) => setFeedback(e.target.value)}
      />
      <div className="permission-actions">
        <button onClick={() => answer({ kind: "keep_planning", feedback: feedback.trim() || undefined })}>Keep planning</button>
      </div>
    </>
  );
}
