import type { PermissionMode, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import type { QuestionChoice } from "../shared/ipc.js";

type RawOption = { label?: unknown; preview?: unknown };
type RawQuestion = { question?: unknown; options?: unknown; multiSelect?: unknown };

const MAX_TEXT = 8000; // Claude Code refuses an answer or note over 8192 characters

/**
 * The allow result that answers an AskUserQuestion call. Claude Code checks it strictly: the
 * questions must come back unchanged, answers are keyed by question text (an array for
 * multi-select, which it joins), and a preview annotation must be one of the option previews.
 */
export function questionAnswer(input: Record<string, unknown>, choices: Record<string, QuestionChoice>): PermissionResult {
  const questions = Array.isArray(input.questions) ? (input.questions as RawQuestion[]) : [];
  const answers: Record<string, string | string[]> = {};
  const annotations: Record<string, { preview?: string; notes?: string }> = {};
  for (const q of questions) {
    if (typeof q.question !== "string") continue;
    const choice = choices[q.question];
    if (!choice) continue;
    const options = Array.isArray(q.options) ? (q.options as RawOption[]) : [];
    const labels = options.map((o) => o.label).filter((l): l is string => typeof l === "string");
    const picked = choice.selected.filter((l) => labels.includes(l));
    const other = choice.other?.trim().slice(0, MAX_TEXT);
    const multi = q.multiSelect === true;
    if (multi) {
      const all = other ? [...picked, other] : picked;
      if (all.length) answers[q.question] = all;
    } else {
      const one = other || picked[0];
      if (one) answers[q.question] = one;
    }
    const note: { preview?: string; notes?: string } = {};
    const notes = choice.notes?.trim().slice(0, MAX_TEXT);
    if (notes) note.notes = notes;
    // The preview of the single option chosen, as Claude Code's own picker sends it.
    if (!multi && !other && picked[0]) {
      const preview = options.find((o) => o.label === picked[0])?.preview;
      if (typeof preview === "string") note.preview = preview;
    }
    if (note.notes || note.preview) annotations[q.question] = note;
  }
  const updatedInput: Record<string, unknown> = { ...input, answers };
  if (Object.keys(annotations).length) updatedInput.annotations = annotations;
  return { behavior: "allow", updatedInput };
}

/** Approves Claude's plan and leaves plan mode for `mode`. */
export function planApproval(input: Record<string, unknown>, mode: PermissionMode): PermissionResult {
  return { behavior: "allow", updatedInput: input, updatedPermissions: [{ type: "setMode", mode, destination: "session" }] };
}

/** The deny that sends the user's words back to Claude, or a plain refusal without them. */
export function denial(feedback: string | undefined, fallback: string): PermissionResult {
  const text = feedback?.trim();
  return { behavior: "deny", message: text ? `${fallback} They said: ${text.slice(0, MAX_TEXT)}` : fallback };
}
