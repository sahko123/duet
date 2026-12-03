// Ctrl+F in a chat: finds text in the conversation and steps through the matches. Matches are
// painted with CSS highlights (nothing in the page is rewritten), and found again as a reply
// streams in. Text folded away (a closed tool call) is skipped: it can't be shown.
import { useEffect, useRef, useState } from "react";

const ALL = "duet-find";
const CURRENT = "duet-find-current";

function rangesIn(root: HTMLElement, query: string): Range[] {
  const q = query.toLowerCase();
  if (!q) return [];
  const out: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const el = node.parentElement;
      if (!el || el.closest(".find-bar")) return NodeFilter.FILTER_REJECT;
      const folded = el.closest("details:not([open])");
      if (folded && !el.closest("summary")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.nodeValue ?? "").toLowerCase();
    for (let at = text.indexOf(q); at >= 0; at = text.indexOf(q, at + q.length)) {
      const r = document.createRange();
      r.setStart(node, at);
      r.setEnd(node, at + q.length);
      out.push(r);
    }
  }
  return out;
}

export function FindBar(props: { root: React.RefObject<HTMLElement | null>; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [ranges, setRanges] = useState<Range[]>([]);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => input.current?.select(), []);

  // Find again when the query changes, and when the conversation does (a streaming reply).
  useEffect(() => {
    const root = props.root.current;
    if (!root) return;
    const run = () => setRanges(rangesIn(root, query));
    run();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watch = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(run, 200);
    });
    watch.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["open"] });
    return () => {
      watch.disconnect();
      clearTimeout(timer);
    };
  }, [query, props.root]);

  useEffect(() => setIndex(0), [query]);

  // Paint all matches, the current one brighter, and bring it into view.
  const current = ranges.length ? Math.min(index, ranges.length - 1) : -1;
  useEffect(() => {
    CSS.highlights.set(ALL, new Highlight(...ranges));
    if (current >= 0) {
      const r = ranges[current]!;
      CSS.highlights.set(CURRENT, new Highlight(r));
      r.startContainer.parentElement?.scrollIntoView({ block: "center", behavior: "smooth" });
    } else CSS.highlights.delete(CURRENT);
  }, [ranges, current]);
  useEffect(
    () => () => {
      CSS.highlights.delete(ALL);
      CSS.highlights.delete(CURRENT);
    },
    [],
  );

  const step = (by: number) => ranges.length && setIndex((i) => (Math.min(i, ranges.length - 1) + by + ranges.length) % ranges.length);
  return (
    <div className="find-bar" role="search">
      <input
        ref={input}
        value={query}
        placeholder="Find in this chat"
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.preventDefault(), step(e.shiftKey ? -1 : 1));
          if (e.key === "Escape") (e.preventDefault(), props.onClose());
        }}
      />
      <span className="muted find-count">{query ? (ranges.length ? `${current + 1} of ${ranges.length}` : "No matches") : ""}</span>
      <button className="small" disabled={!ranges.length} onClick={() => step(-1)} title="Previous (Shift+Enter)">↑</button>
      <button className="small" disabled={!ranges.length} onClick={() => step(1)} title="Next (Enter)">↓</button>
      <button className="small" onClick={props.onClose} title="Close (Esc)">×</button>
    </div>
  );
}
