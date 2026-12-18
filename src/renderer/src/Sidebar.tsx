import { useEffect, useState } from "react";
import { inDuetWorktree } from "../../shared/helpers";
import type { HistoryItem, OpenRequest, ProfileId, ProfileView, SearchHit, Settings, UpdateCheck } from "../../shared/ipc";
import { sameFolderRequest } from "./NewChat";

function ago(ms: number): string {
  const s = (Date.now() - ms) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

type HistoryMode = "project" | "recent";

function savedMode(): HistoryMode {
  try {
    return localStorage.getItem("duet.historyMode") === "recent" ? "recent" : "project";
  } catch {
    return "project";
  }
}

const groupName = (h: HistoryItem) => (h.kind === "chat" ? "Chats" : (h.project ?? "Other folders"));
const byName = (a: string, b: string) => (a === "Chats" ? -1 : b === "Chats" ? 1 : a.localeCompare(b, undefined, { sensitivity: "base" }));

function HistoryRow(props: { item: HistoryItem; showGroup: boolean; onResume: () => void }) {
  const h = props.item;
  return (
    <button className="history-item" title={`${h.cwd ?? ""}${h.gitBranch ? ` (${h.gitBranch})` : ""}`} onClick={props.onResume}>
      <span className="history-title">{h.title}</span>
      <span className="muted small-text">
        {ago(h.lastModified)}
        {props.showGroup ? ` · ${groupName(h)}` : h.kind === "code" && h.gitBranch ? ` · ${h.gitBranch}` : ""}
      </span>
    </button>
  );
}

/** The snippet with each occurrence of the query marked. */
function Marked(props: { text: string; query: string }) {
  const q = props.query.toLowerCase();
  const out: React.ReactNode[] = [];
  let from = 0;
  for (let at = props.text.toLowerCase().indexOf(q); at >= 0 && q; at = props.text.toLowerCase().indexOf(q, from)) {
    out.push(props.text.slice(from, at), <mark key={at}>{props.text.slice(at, at + q.length)}</mark>);
    from = at + q.length;
  }
  out.push(props.text.slice(from));
  return <>{out}</>;
}

/** Conversations whose words match the search, both accounts, newest first. */
function ContentHits(props: { query: string; profiles: ProfileView[]; onResume: (profileId: ProfileId, sessionId: string) => void }) {
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [error, setError] = useState<string>();
  useEffect(() => {
    setHits(null);
    setError(undefined);
    let live = true;
    // Wait for typing to pause: the first search reads every saved conversation.
    const t = setTimeout(() => {
      window.duet
        .searchHistory(props.query)
        .then((h) => live && setHits(h))
        .catch((err: Error) => live && (setHits([]), setError(err.message)));
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [props.query]);
  const profile = (id: ProfileId) => props.profiles.find((p) => p.id === id);
  return (
    <section className="history-group content-hits">
      <h3>In conversations</h3>
      {hits === null ? <div className="muted small-text">Searching…</div>
      : error ? <div className="modal-error small-text">Search failed: {error}</div>
      : !hits.length ? <div className="muted small-text">No messages mention “{props.query}”.</div>
      : hits.map((h) => (
          <button
            key={`${h.profileId}:${h.sessionId}`}
            className="history-item content-hit"
            style={{ "--accent": profile(h.profileId)?.accent } as React.CSSProperties}
            title={h.cwd}
            onClick={() => props.onResume(h.profileId, h.sessionId)}
          >
            <span className="history-title"><span className="dot" /> {h.title}</span>
            <span className="hit-snippet small-text"><span className="muted">{h.who === "you" ? "You: " : "Claude: "}</span><Marked text={h.snippet} query={props.query} /></span>
            <span className="muted small-text">{ago(h.lastModified)} · {profile(h.profileId)?.label}{h.matches > 1 ? ` · ${h.matches} matches` : ""}</span>
          </button>
        ))}
    </section>
  );
}

/**
 * Session history per profile, from that profile's folder only: by project, or most recent first.
 * By project, each group has a button for a new chat in its folder (the most recent session's).
 */
export function HistorySidebar(props: {
  profiles: ProfileView[];
  refreshKey: number;
  onResume: (profileId: ProfileId, sessionId: string) => void;
  onNew: (profileId: ProfileId, req: OpenRequest) => void;
}) {
  const [lists, setLists] = useState<Partial<Record<ProfileId, HistoryItem[]>>>({});
  const [errors, setErrors] = useState<Partial<Record<ProfileId, string>>>({});
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<HistoryMode>(savedMode);

  useEffect(() => {
    for (const p of props.profiles) {
      window.duet
        .listHistory(p.id)
        .then((items) => {
          setLists((l) => ({ ...l, [p.id]: items }));
          setErrors(({ [p.id]: _cleared, ...rest }) => rest);
        })
        .catch((err: Error) => {
          setLists((l) => ({ ...l, [p.id]: [] }));
          setErrors((e) => ({ ...e, [p.id]: err.message }));
        });
    }
  }, [props.profiles, props.refreshKey]);

  const pickMode = (m: HistoryMode) => {
    setMode(m);
    try {
      localStorage.setItem("duet.historyMode", m);
    } catch {
      // storage unavailable: the choice just lasts until the app restarts
    }
  };

  const q = query.toLowerCase();
  return (
    <aside className="sidebar">
      <input className="search" placeholder="Search titles and messages" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="history-mode">
        <button className={mode === "project" ? "active" : ""} onClick={() => pickMode("project")}>By project</button>
        <button className={mode === "recent" ? "active" : ""} onClick={() => pickMode("recent")}>Recent</button>
      </div>
      {query.trim().length >= 2 && <ContentHits query={query.trim()} profiles={props.profiles} onResume={props.onResume} />}
      {props.profiles.map((p) => {
        const items = (lists[p.id] ?? [])
          .filter((h) => !q || h.title.toLowerCase().includes(q) || groupName(h).toLowerCase().includes(q) || h.cwd?.toLowerCase().includes(q))
          .sort((a, b) => b.lastModified - a.lastModified);
        const groups = new Map<string, HistoryItem[]>();
        for (const h of items) groups.set(groupName(h), [...(groups.get(groupName(h)) ?? []), h]);
        return (
          <section key={p.id} className="history-group" style={{ "--accent": p.accent } as React.CSSProperties} data-profile={p.id}>
            <h3><span className="dot" /> {p.label}</h3>
            {!lists[p.id] && <div className="muted small-text">Loading…</div>}
            {errors[p.id] && <div className="modal-error small-text">Couldn't load this account's history: {errors[p.id]}</div>}
            {mode === "recent"
              ? items.map((h) => <HistoryRow key={h.sessionId} item={h} showGroup onResume={() => props.onResume(p.id, h.sessionId)} />)
              : [...groups.keys()].sort(byName).map((name) => {
                  // The most recent session's folder, skipping Duet's throwaway worktrees (<repo>.duet-<id>) if possible.
                  const inGroup = groups.get(name)!;
                  const latest = inGroup.find((h) => !inDuetWorktree(h.cwd ?? "")) ?? inGroup[0]!;
                  const folder = latest.kind === "code" ? latest.cwd : undefined;
                  return (
                  <details key={name} className="history-project" data-group={name} open={!!q || name === "Chats" || groups.get(name)!.length <= 3}>
                    <summary>
                      <span className="history-project-name">
                        {name} <span className="count">{groups.get(name)!.length}</span>
                      </span>
                      {(folder || latest.kind === "chat") && (
                        <button
                          className="history-new"
                          title={folder ? `New ${p.label} chat in ${folder}` : `New ${p.label} chat`}
                          aria-label={folder ? `New chat in ${name}` : "New chat"}
                          onClick={(e) => {
                            e.preventDefault(); // a click inside <summary> would also fold the group
                            e.stopPropagation();
                            props.onNew(p.id, sameFolderRequest({ kind: latest.kind, cwd: folder ?? "" }));
                          }}
                        >
                          +
                        </button>
                      )}
                    </summary>
                    {groups.get(name)!.map((h) => (
                      <HistoryRow key={h.sessionId} item={h} showGroup={false} onResume={() => props.onResume(p.id, h.sessionId)} />
                    ))}
                  </details>
                  );
                })}
          </section>
        );
      })}
    </aside>
  );
}

/**
 * A number setting that is only applied when you're done typing (Enter or leaving the field),
 * so passing through "1" on the way to "12" doesn't put chats to sleep. Escape undoes.
 */
function NumberSetting(props: { value: number; min: number; max: number; onCommit: (n: number) => void }) {
  const [draft, setDraft] = useState(String(props.value));
  useEffect(() => setDraft(String(props.value)), [props.value]);
  const commit = () => {
    const n = Number(draft);
    if (draft.trim() === "" || !Number.isFinite(n) || n < props.min) return setDraft(String(props.value));
    const clamped = Math.min(props.max, Math.round(n));
    if (clamped !== props.value) props.onCommit(clamped);
    else setDraft(String(props.value));
  };
  return (
    <input
      type="number"
      min={props.min}
      max={props.max}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") setDraft(String(props.value));
      }}
    />
  );
}

/** This copy's version, and a check for a newer one on demand instead of waiting for the timed check. */
function UpdateRow(props: { version: string; ready?: string }) {
  const [checking, setChecking] = useState(false);
  const [found, setFound] = useState<UpdateCheck>();
  const check = async () => {
    setChecking(true);
    try {
      setFound(await window.duet.checkForUpdates());
    } catch (err) {
      setFound({ state: "error", error: (err as Error).message });
    } finally {
      setChecking(false);
    }
  };
  // The banner's version once the download is in, even if the check said "downloading".
  const ready = props.ready ?? (found?.state === "ready" ? found.version : undefined);
  const note = checking
    ? "Checking…"
    : ready
      ? `Duet ${ready} is ready: Restart to update in the banner, or it installs when you quit.`
      : found?.state === "latest"
        ? "This is the latest version."
        : found?.state === "downloading"
          ? `Downloading Duet ${found.version}. When it's in, a banner offers Restart to update.`
          : found?.state === "off"
            ? "Only the installed app updates itself."
            : found?.state === "error"
              ? `Couldn't reach GitHub's releases (${found.error}). Duet also checks by itself every few hours.`
              : undefined;
  return (
    <div className="update-row">
      <div className="row">
        <span>Duet {props.version}</span>
        <button className="small" disabled={checking} onClick={() => void check()}>
          Check for updates
        </button>
      </div>
      {note && (
        <div className={`small-text ${found?.state === "error" && !checking ? "update-error" : "muted"}`} role="status">
          {note}
        </div>
      )}
    </div>
  );
}

export function SettingsPanel(props: { settings: Settings; version: string; updateReady?: string; onChange: (s: Settings) => void; onClose: () => void }) {
  const { settings } = props;
  const [error, setError] = useState<string>();
  const update = async (patch: Partial<Settings>) => {
    try {
      props.onChange(await window.duet.setSettings(patch));
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <div className="popover" onClick={(e) => e.stopPropagation()}>
      <h3>Settings</h3>
      <label className="row">
        <input type="checkbox" checked={settings.allowBypass} onChange={(e) => void update({ allowBypass: e.target.checked })} />
        <span>
          Allow bypass-permissions mode
          <div className="muted small-text">Claude runs every tool without asking. Tabs in this mode turn red.</div>
        </span>
      </label>
      <label className="row">
        <input type="checkbox" checked={settings.remoteImages} onChange={(e) => void update({ remoteImages: e.target.checked })} />
        <span>
          Show images from the web in replies
          <div className="muted small-text">Duet downloads them without cookies, but the site still sees the request. When off, they show as links.</div>
        </span>
      </label>
      <label className="row">
        <input type="checkbox" checked={settings.autoFolderColors} onChange={(e) => void update({ autoFolderColors: e.target.checked })} />
        <span>
          Give each project folder's tabs a colour automatically
          <div className="muted small-text">Each folder keeps the colour it gets. A colour you pick from a tab's right-click menu always wins.</div>
        </span>
      </label>
      <label className="row">
        <span>Put idle chats to sleep after</span>
        <NumberSetting min={0} max={1440} value={settings.idleCloseMinutes} onCommit={(n) => void update({ idleCloseMinutes: n })} />
        <span className="muted">min (0 = never)</span>
      </label>
      <label className="row">
        <span>Most chats running at once</span>
        <NumberSetting min={1} max={20} value={settings.maxLiveChats} onCommit={(n) => void update({ maxLiveChats: n })} />
        <span className="muted">≈ 215 MB each</span>
      </label>
      {error && <div className="modal-error">Couldn't save settings: {error}</div>}
      <UpdateRow version={props.version} ready={props.updateReady} />
      <div className="popover-actions"><button onClick={props.onClose}>Close</button></div>
    </div>
  );
}
