import { useEffect, useRef, useState } from "react";
import type { ChatView, ContextDetail } from "../../shared/ipc";

/** 19,086 → "19k", 1,000,000 → "1M", 950 → "950". */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${+(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** How full the window is, in words as well as colour (the colour alone isn't enough to read). */
function level(percent: number): { tone: "" | "warn" | "full"; words?: string } {
  if (percent >= 85) return { tone: "full", words: "nearly full" };
  if (percent >= 70) return { tone: "warn", words: "filling up" };
  return { tone: "" };
}

/** A ratio against a limit: the fill in the account colour (amber, then red, as it fills), on a lighter track of it. */
function Meter(props: { percent: number; wide?: boolean }) {
  const { tone } = level(props.percent);
  return (
    <span className={`ctx-track ${props.wide ? "wide" : ""}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(props.percent)}>
      <span className={`ctx-fill ${tone}`} style={{ width: `${Math.min(100, Math.max(props.percent > 0 ? 2 : 0, props.percent))}%` }} />
    </span>
  );
}

const pct = (tokens: number, max: number) => (max ? (tokens / max) * 100 : 0);
const fmtPct = (p: number) => (p > 0 && p < 1 ? "<1%" : `${Math.round(p)}%`);
const fileName = (p: string) => p.split(/[\\/]/).slice(-2).join("\\");

/** The context meter under the message box: its size at a glance; click for what fills it. */
export function ContextMeter({ chat }: { chat: ChatView }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const ctx = chat.context;
  const lv = ctx ? level(ctx.percent) : { tone: "" as const };

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const title = ctx
    ? `Context: ${ctx.usedTokens.toLocaleString()} of ${ctx.maxTokens.toLocaleString()} tokens (${fmtPct(ctx.percent)})${chat.live ? "" : ", as last measured"}. Click for what fills it.`
    : "Context size: measured when the chat starts. Click to count it now.";
  return (
    <span className="ctx-wrap" ref={wrap}>
      <button className={`ctx ${lv.tone}`} title={title} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {ctx ? (
          <>
            <Meter percent={ctx.percent} />
            <span className="ctx-size">{fmtTokens(ctx.usedTokens)} / {fmtTokens(ctx.maxTokens)}</span>
            <span className="ctx-pct">{fmtPct(ctx.percent)}{lv.words ? ` · ${lv.words}` : ""}</span>
          </>
        ) : (
          <span className="ctx-size muted">Context …</span>
        )}
      </button>
      {open && <ContextPanel chatId={chat.chatId} />}
    </span>
  );
}

function ContextPanel({ chatId }: { chatId: string }) {
  const [detail, setDetail] = useState<ContextDetail>();
  const [error, setError] = useState<string>();
  const [counting, setCounting] = useState(true);
  const count = () => {
    setCounting(true);
    window.duet
      .contextDetail(chatId)
      .then((r) => (r.ok ? (setDetail(r.detail), setError(undefined)) : setError(r.error)))
      .catch((err: Error) => setError(err.message))
      .finally(() => setCounting(false));
  };
  useEffect(count, [chatId]);

  const max = detail?.maxTokens ?? 0;
  const used = (detail?.categories ?? []).filter((c) => c.kind === "used" && c.tokens > 0).sort((a, b) => b.tokens - a.tokens);
  const rest = (detail?.categories ?? []).filter((c) => c.kind !== "used" && c.tokens > 0);
  const restNote = { buffer: "kept back so the conversation can be compacted before it runs out", free: "still free", deferred: "not in the window until Claude needs them" } as const;
  return (
    <div className="ctx-panel" role="dialog" aria-label="Context window">
      <div className="ctx-panel-head">
        <strong>Context window</strong>
        {detail && <span className="muted">{detail.model}</span>}
      </div>
      {!detail && counting && <div className="muted">Counting…</div>}
      {error && <div className="modal-error">Couldn't count it: {error}</div>}
      {detail && (
        <>
          <div className="ctx-total">
            <span className="ctx-total-num">{detail.usedTokens.toLocaleString()}</span>
            <span className="muted"> of {detail.maxTokens.toLocaleString()} tokens · {fmtPct(detail.percent)}{level(detail.percent).words ? ` · ${level(detail.percent).words}` : ""}</span>
          </div>
          <Meter percent={detail.percent} wide />
          <table className="ctx-table">
            <thead>
              <tr><th>In the window</th><th aria-label="Share of the window" /><th>Tokens</th><th>Share</th></tr>
            </thead>
            <tbody>
              {used.map((c) => (
                <tr key={c.name} title={`${c.name}: ${c.tokens.toLocaleString()} tokens, ${fmtPct(pct(c.tokens, max))} of the window`}>
                  <td>{c.name}</td>
                  <td className="ctx-bar-cell"><span className="ctx-bar" style={{ width: `${Math.max(2, Math.min(100, (c.tokens / Math.max(1, used[0]!.tokens)) * 100))}%` }} /></td>
                  <td className="num">{c.tokens.toLocaleString()}</td>
                  <td className="num">{fmtPct(pct(c.tokens, max))}</td>
                </tr>
              ))}
              {rest.map((c) => (
                <tr key={c.name} className="ctx-rest" title={`${c.name}: ${c.tokens.toLocaleString()} tokens, ${restNote[c.kind as keyof typeof restNote] ?? c.kind}`}>
                  <td>{c.name}</td>
                  <td />
                  <td className="num">{c.tokens.toLocaleString()}</td>
                  <td className="num">{c.kind === "deferred" ? "" : fmtPct(pct(c.tokens, max))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {detail.memoryFiles.length > 0 && (
            <div className="ctx-list">
              <div className="ctx-list-title muted">Memory files (CLAUDE.md)</div>
              {detail.memoryFiles.map((m) => (
                <div key={m.path} className="ctx-list-row" title={m.path}>
                  <span>{fileName(m.path)} <span className="muted">· {m.type}</span></span>
                  <span className="num">{m.tokens.toLocaleString()}</span>
                </div>
              ))}
            </div>
          )}
          {detail.mcpToolCount > 0 && (
            <div className="ctx-list">
              <div className="ctx-list-title muted">MCP tools: {detail.mcpToolCount}{detail.mcpToolCount > detail.mcpTools.length ? `, the ${detail.mcpTools.length} biggest` : ""}</div>
              {detail.mcpTools.map((t) => (
                <div key={t.name} className="ctx-list-row" title={t.name}>
                  <span>{t.name.replace(/^mcp__[^_]+__/, "")} <span className="muted">· {t.server}</span></span>
                  <span className="num">{t.tokens.toLocaleString()}</span>
                </div>
              ))}
            </div>
          )}
          {detail.skills && detail.skills.tokens > 0 && (
            <div className="muted small-text">Skills: {detail.skills.included} of {detail.skills.total} listed, {detail.skills.tokens.toLocaleString()} tokens</div>
          )}
        </>
      )}
      <div className="ctx-panel-foot">
        <span className="muted small-text">Exact count, as Claude Code's /context. No model call.</span>
        <button className="small" disabled={counting} onClick={count}>{counting && detail ? "Counting…" : "Count again"}</button>
      </div>
    </div>
  );
}
