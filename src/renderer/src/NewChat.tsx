import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatView, OpenRequest, ProfileId, ProfileView } from "../../shared/ipc";

export const folderName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** Another chat like this one: in the same folder for a project chat, a plain chat otherwise. */
export const sameFolderRequest = (chat: Pick<ChatView, "kind" | "cwd">): OpenRequest =>
  chat.kind === "code" ? { kind: "code", cwd: chat.cwd } : { kind: "chat" };

/**
 * The ways to start something on one account: a plain chat, or a project chat in a folder.
 * Given `current` (the open project tab), also a chat in that tab's folder.
 */
export function newChatOptions(
  profile: ProfileView,
  current?: ChatView,
): { kind: "chat" | "code" | "same" | "pick"; label: string; hint: string; req: OpenRequest }[] {
  return [
    { kind: "chat", label: "Chat", hint: "No project folder, like the regular app", req: { kind: "chat" } },
    { kind: "code", label: `Project in ${folderName(profile.defaultCwd)}`, hint: profile.defaultCwd, req: { kind: "code" } },
    ...(current?.kind === "code"
      ? [{ kind: "same" as const, label: `New chat in ${folderName(current.cwd)}`, hint: `The open tab's folder: ${current.cwd}`, req: sameFolderRequest(current) }]
      : []),
    { kind: "pick", label: "Choose folder…", hint: "Work in another folder", req: { kind: "code", pickFolder: true } },
  ];
}

/**
 * Closes a floating menu on a click outside it, Escape, or anything that moves what it points at.
 * `moves` says whether scrolling a given element shifts the menu's anchor; scrolls elsewhere (a
 * streaming chat following its output, say) leave the menu open.
 */
function useDismiss(open: boolean, inside: (t: Node) => boolean, close: () => void, moves: (scrolled: Element) => boolean) {
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !inside(e.target as Node) && close();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && close();
    const scroll = (e: Event) => {
      const t = e.target;
      // The page itself scrolling moves everything; an element only matters if it holds the anchor.
      if (!(t instanceof Element) || t === document.documentElement || t === document.body) return close();
      if (!inside(t) && moves(t)) close();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", esc);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", esc);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("blur", close);
    };
  }, [open, inside, close, moves]);
}

export interface MenuItem {
  label: string;
  hint?: string;
  accent?: string;
  onClick: () => void;
}

/** A row of its own in a menu rather than an item (the tab menu's colours), keyed by its label. */
export interface MenuRow {
  label: string;
  row: React.ReactNode;
}

/** A right-click menu at the pointer, kept inside the window. */
export function ContextMenu(props: { x: number; y: number; items: (MenuItem | MenuRow)[]; onClose: () => void; className?: string }) {
  const { x, y, items, onClose } = props;
  const menu = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const r = menu.current?.getBoundingClientRect();
    if (r) setPos({ left: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)), top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) });
  }, [x, y]);
  const inside = useCallback((t: Node) => !!menu.current?.contains(t), []);
  // The menu points at whatever was under the pointer, so only a scroll of a region covering that spot moves it.
  const moves = useCallback((el: Element) => {
    const r = el.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }, [x, y]);
  useDismiss(true, inside, onClose, moves);
  return createPortal(
    <div ref={menu} className={`new-chat-menu context-menu ${props.className ?? ""}`} role="menu" style={pos} onContextMenu={(e) => e.preventDefault()}>
      {items.map((it) =>
        "row" in it ? (
          <div key={it.label} className="menu-row">
            {it.row}
          </div>
        ) : (
          <button
            key={it.label}
            role="menuitem"
            style={it.accent ? ({ "--accent": it.accent } as React.CSSProperties) : undefined}
            onClick={() => {
              onClose();
              it.onClick();
            }}
          >
            <span>{it.label}</span>
            {it.hint && <span className="muted small-text">{it.hint}</span>}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}

export function NewChatMenu(props: { profile: ProfileView; current?: ChatView; onOpen: (id: ProfileId, req: OpenRequest) => void }) {
  const { profile, current, onOpen } = props;
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number }>();
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  // The tab strip scrolls sideways, which would clip a menu placed inside it, so the menu is
  // rendered at the page level and pinned under its button.
  useLayoutEffect(() => {
    if (!open || !button.current) return;
    const r = button.current.getBoundingClientRect();
    setPos({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
  }, [open]);

  const inside = useCallback((t: Node) => !!(button.current?.contains(t) || menu.current?.contains(t)), []);
  const close = useCallback(() => setOpen(false), []);
  // Pinned under its button: only scrolling something that holds the button (the tab strip) moves it.
  const moves = useCallback((el: Element) => !!button.current && el.contains(button.current), []);
  useDismiss(open, inside, close, moves);

  return (
    <span className="new-chat" style={{ "--accent": profile.accent } as React.CSSProperties} data-profile={profile.id}>
      <button ref={button} className={open ? "active" : ""} onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open}>
        + {profile.label} ▾
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menu}
            className="new-chat-menu"
            role="menu"
            data-profile={profile.id}
            style={{ top: pos.top, right: pos.right, "--accent": profile.accent } as React.CSSProperties}
          >
            {newChatOptions(profile, current).map((o) => (
              <button
                key={o.kind}
                role="menuitem"
                data-kind={o.kind}
                onClick={() => {
                  setOpen(false);
                  onOpen(profile.id, o.req);
                }}
              >
                <span>{o.label}</span>
                <span className="muted small-text">{o.hint}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </span>
  );
}
