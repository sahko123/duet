// The chat's MCP servers: which are connected, which need signing in, which failed, with
// Reconnect and Enable/Disable. claude.ai connectors are signed in on claude.ai itself.
import { useEffect, useRef, useState } from "react";
import type { McpServerView } from "../../shared/ipc";

const CONNECTORS_URL = "https://claude.ai/settings/connectors";
const ORDER: McpServerView["status"][] = ["failed", "needs-auth", "pending", "connected", "disabled"];
const LABEL: Record<McpServerView["status"], string> = {
  connected: "Connected",
  failed: "Failed",
  "needs-auth": "Needs sign-in",
  pending: "Connecting",
  disabled: "Off",
};

export function McpButton(props: { chatId: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  const [servers, setServers] = useState<McpServerView[] | null>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [expanded, setExpanded] = useState<string>();
  const box = useRef<HTMLDivElement>(null);

  const load = () =>
    window.duet
      .mcpStatus(props.chatId)
      .then(setServers)
      .catch((err: Error) => (setServers(null), setError(err.message)));

  useEffect(() => {
    if (!open) return;
    void load();
    // Servers connect in the background: keep the list current while it's open.
    const t = setInterval(() => void load(), 3000);
    const close = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", close);
    return () => {
      clearInterval(t);
      window.removeEventListener("mousedown", close);
    };
  }, [open, props.chatId, props.live]);

  const act = async (name: string, action: "reconnect" | "enable" | "disable") => {
    setBusy(name);
    setError(undefined);
    try {
      const r = await window.duet.mcpAction(props.chatId, name, action);
      if (!r.ok) setError(r.error);
      await load();
    } finally {
      setBusy(undefined);
    }
  };

  const sorted = [...(servers ?? [])].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.name.localeCompare(b.name));
  const waiting = sorted.filter((s) => s.status === "needs-auth").length;
  return (
    <div className="background mcp" ref={box}>
      <button className="small" onClick={() => setOpen((o) => !o)} title="MCP servers this chat connects to">MCP</button>
      {open && (
        <div className="background-panel mcp-panel" role="dialog" aria-label="MCP servers">
          {servers === undefined ? <div className="muted">Loading…</div>
          : servers === null ? <div className="muted">This chat's Claude Code isn't running. Send a message to start it, then look again.</div>
          : !servers.length ? <div className="muted">No MCP servers. Add them with Claude Code's own settings (claude mcp add) or as claude.ai connectors.</div>
          : (
            <>
              {waiting > 0 && (
                <div className="mcp-note">
                  {waiting} need{waiting === 1 ? "s" : ""} signing in.{" "}
                  {sorted.some((s) => s.status === "needs-auth" && s.scope === "claudeai") && (
                    <button className="small" onClick={() => void window.duet.openExternal(CONNECTORS_URL)}>Connect on claude.ai</button>
                  )}
                </div>
              )}
              {sorted.map((s) => (
                <div key={s.name} className={`bg-task mcp-server status-${s.status}`}>
                  <div className="bg-task-head">
                    <span className={`chip mcp-status mcp-${s.status}`}>{LABEL[s.status]}</span>
                    <span className="bg-task-desc" title={s.name}>{s.name}</span>
                    {s.tools.length > 0 && (
                      <button className="small link" onClick={() => setExpanded((x) => (x === s.name ? undefined : s.name))}>{s.tools.length} tools</button>
                    )}
                    {s.status !== "disabled" && s.status !== "needs-auth" && (
                      <button className="small" disabled={busy === s.name} onClick={() => void act(s.name, "reconnect")}>Reconnect</button>
                    )}
                    <button className="small" disabled={busy === s.name} onClick={() => void act(s.name, s.status === "disabled" ? "enable" : "disable")}>
                      {s.status === "disabled" ? "Turn on" : "Turn off"}
                    </button>
                  </div>
                  <div className="muted bg-task-status">
                    {s.scope === "claudeai" ? "claude.ai connector" : s.scope ? `${s.scope} settings` : ""}
                    {s.status === "needs-auth" && s.scope !== "claudeai" && " · sign in with /mcp in the Claude Code terminal"}
                    {s.error && ` · ${s.error}`}
                  </div>
                  {expanded === s.name && <div className="mcp-tools">{s.tools.join(", ")}</div>}
                </div>
              ))}
            </>
          )}
          {error && <div className="permission-error">{error}</div>}
        </div>
      )}
    </div>
  );
}
