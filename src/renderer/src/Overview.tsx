import { memo } from "react";
import type { ChatView, OpenRequest, ProfileId, ProfileStatusView, ProfileView } from "../../shared/ipc";
import { activityLabel, MODE_LABELS, PermissionCard } from "./ChatPane";
import { newChatOptions } from "./NewChat";
import { previewOf, projectOf, type ChatLog, type Filter, type GroupBy, type LiveActivity } from "./store";

const FILTERS: { id: Filter; label: string; match: (c: ChatView) => boolean }[] = [
  { id: "all", label: "All", match: () => true },
  { id: "needs_you", label: "Needs you", match: (c) => c.state === "needs_you" },
  { id: "working", label: "Working", match: (c) => c.state === "working" },
  { id: "idle", label: "Idle", match: (c) => c.state === "idle" || c.state === "done" || c.state === "error" },
];

const STATE_LABELS: Record<ChatView["state"], string> = {
  idle: "Idle", working: "Working", needs_you: "Needs you", done: "Done", error: "Error",
};

// Memoised so a grid of streaming chats only redraws the cards whose content changed;
// the store already batches incoming events to one update per frame.
const Card = memo(function Card(props: { chat: ChatView; profile: ProfileView; signedOut: boolean; preview: string; activity?: string; onOpen: (id: string) => void }) {
  const { chat, profile, preview, signedOut } = props;
  const pending = chat.pending[0];
  const bypass = chat.permissionMode === "bypassPermissions";
  // As on its tab: the project folder's colour on the strip, unless it's in bypass mode.
  const strip = bypass ? undefined : chat.folderColor?.color;
  return (
    <div
      className={`card state-${chat.state}`}
      style={{ "--accent": bypass ? "var(--red)" : profile.accent, ...(strip ? { "--strip": strip } : {}) } as React.CSSProperties}
      onClick={() => props.onOpen(chat.chatId)}
      role="button"
    >
      <div className="card-strip" />
      <div className="card-head">
        <span className="card-title">{chat.title}</span>
        <span className={`card-state state-${chat.state}`}>{chat.state === "working" && props.activity ? `${props.activity}…` : STATE_LABELS[chat.state]}</span>
      </div>
      <div className="card-meta muted">
        {profile.label} · {chat.kind === "chat" ? "Chat" : chat.project ?? "Project"} · {chat.model ?? "…"}
        {chat.kind === "code" && ` · ${MODE_LABELS[chat.permissionMode]}`}
        {!chat.live && " · asleep"}
      </div>
      {signedOut && (
        <div className="card-signed-out" onClick={(e) => e.stopPropagation()}>
          {profile.label} is signed out <button className="small" onClick={() => void window.duet.login(profile.id)}>Sign in</button>
        </div>
      )}
      {pending ? (
        <PermissionCard chatId={chat.chatId} request={pending} compact />
      ) : (
        <div className="card-preview">{preview || <span className="muted">No output yet</span>}</div>
      )}
    </div>
  );
});

export function Overview(props: {
  chats: ChatView[];
  logs: Record<string, ChatLog>;
  activity: Record<string, LiveActivity>;
  profiles: ProfileView[];
  status: Partial<Record<ProfileId, ProfileStatusView>>;
  filter: Filter;
  groupBy: GroupBy;
  onFilter: (f: Filter) => void;
  onGroupBy: (g: GroupBy) => void;
  onOpen: (chatId: string) => void;
  onNew: (profileId: ProfileId, req: OpenRequest) => void;
}) {
  const profileOf = (id: ProfileId) => props.profiles.find((p) => p.id === id)!;
  const active = FILTERS.find((f) => f.id === props.filter)!;
  const shown = props.chats.filter(active.match);

  // Sections: plain chats first, then projects A-Z (or accounts, or one flat grid).
  const keyOf = (c: ChatView) => (props.groupBy === "project" ? projectOf(c) : props.groupBy === "account" ? profileOf(c.profileId).label : "");
  const groups = new Map<string, ChatView[]>();
  for (const c of shown) groups.set(keyOf(c), [...(groups.get(keyOf(c)) ?? []), c]);
  const order = [...groups.keys()].sort((a, b) => (a === "Chats" ? -1 : b === "Chats" ? 1 : a.localeCompare(b, undefined, { sensitivity: "base" })));

  const card = (c: ChatView) => (
    <Card key={c.chatId} chat={c} profile={profileOf(c.profileId)} signedOut={props.status[c.profileId]?.signedIn === false} preview={previewOf(c, props.logs[c.chatId])} activity={props.activity[c.chatId] ? activityLabel(props.activity[c.chatId], Date.now()) : undefined} onOpen={props.onOpen} />
  );
  const newCard = (
    <div className="card new-card">
      <div className="card-head"><span className="card-title">New</span></div>
      {props.profiles.map((p) => (
        <div key={p.id} className="new-card-profile" style={{ "--accent": p.accent } as React.CSSProperties}>
          <span className="new-card-label">{p.label}</span>
          {newChatOptions(p).map((o) => (
            <button key={o.kind} data-kind={o.kind} className="new-card-btn" title={o.hint} onClick={() => props.onNew(p.id, o.req)}>
              {o.kind === "chat" ? "Chat" : o.kind === "code" ? "Project" : "Folder…"}
            </button>
          ))}
        </div>
      ))}
    </div>
  );

  return (
    <div className="overview">
      <div className="filters">
        {FILTERS.map((f) => (
          <button key={f.id} className={`filter ${f.id === props.filter ? "active" : ""}`} onClick={() => props.onFilter(f.id)}>
            {f.label} <span className="count">{props.chats.filter(f.match).length}</span>
          </button>
        ))}
        <label className="group-by">
          Group by
          <select value={props.groupBy} onChange={(e) => props.onGroupBy(e.target.value as GroupBy)}>
            <option value="project">Project</option>
            <option value="account">Account</option>
            <option value="none">Nothing</option>
          </select>
        </label>
      </div>
      {props.groupBy === "none" || order.length === 0 ? (
        <div className="grid">
          {shown.map(card)}
          {newCard}
        </div>
      ) : (
        <>
          {order.map((name) => (
            <section key={name} className="group" data-group={name}>
              <h3 className="group-title">
                {name} <span className="count">{groups.get(name)!.length}</span>
              </h3>
              <div className="grid">{groups.get(name)!.map(card)}</div>
            </section>
          ))}
          <div className="grid">{newCard}</div>
        </>
      )}
    </div>
  );
}
