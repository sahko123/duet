// Mermaid diagrams in replies. Loaded on first use (the library is large), rendered in its
// strict mode, and shown as an <img> of the SVG, so nothing in a diagram can run or load.
import mermaid from "mermaid";
import { useEffect, useState } from "react";
import { Thumb } from "./Media";

const dark = () => window.matchMedia?.("(prefers-color-scheme: dark)").matches === true;
let initialisedDark: boolean | undefined;
let seq = 0;

function init(): void {
  const isDark = dark();
  if (initialisedDark === isDark) return;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: isDark ? "dark" : "default",
    // Plain SVG text labels: HTML labels (foreignObject) don't draw inside an <img>.
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    fontFamily: "Segoe UI, system-ui, sans-serif",
  });
  initialisedDark = isDark;
}

const toDataUrl = (svg: string) => {
  const bytes = new TextEncoder().encode(svg);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/svg+xml;base64,${btoa(bin)}`;
};

/** A diagram from Mermaid source; while it doesn't parse yet (still streaming), the source shows. */
export default function Mermaid(props: { source: string }) {
  const [state, setState] = useState<{ src?: string; error?: string }>({});
  useEffect(() => {
    let live = true;
    // Wait for the source to settle: a streaming reply changes it many times a second.
    const timer = setTimeout(async () => {
      try {
        init();
        const { svg } = await mermaid.render(`duet-mermaid-${++seq}`, props.source);
        if (live) setState({ src: toDataUrl(svg) });
      } catch (err) {
        if (live) setState({ error: (err as Error).message?.split("\n")[0] ?? "This diagram doesn't parse" });
      } finally {
        // A failed render can leave its scratch element behind.
        document.querySelectorAll('[id^="dduet-mermaid-"]').forEach((el) => el.remove());
      }
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [props.source]);

  if (state.src) {
    return (
      <div className="mermaid-diagram">
        <Thumb src={state.src} name="Diagram" className="mermaid-img" />
      </div>
    );
  }
  return (
    <div className="mermaid-pending">
      <pre><code>{props.source}</code></pre>
      {state.error && <div className="muted mermaid-error">Diagram not drawn: {state.error}</div>}
    </div>
  );
}
