// Artifacts: HTML, SVG and React that Claude writes, previewed live. Each one is served from
// Duet's own duet-artifact:// scheme into a sandboxed frame (scripts, but no same-origin
// access, popups, forms or navigation of the app), under a policy that allows inline code and
// a few well-known CDNs but no network requests. Duet's own page never runs any of it.
import { randomUUID } from "node:crypto";
import { protocol } from "electron";
import type { ArtifactKind } from "../shared/ipc.js";

export const ARTIFACT_SCHEME = "duet-artifact";
const KEEP = 60;

const CDNS = "https://cdnjs.cloudflare.com https://unpkg.com https://cdn.jsdelivr.net https://cdn.tailwindcss.com";
const POLICY = [
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' ${CDNS}`,
  `style-src 'unsafe-inline' ${CDNS} https://fonts.googleapis.com`,
  "img-src data: blob: https:",
  "font-src data: https://fonts.gstatic.com " + CDNS,
  "media-src data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/** Must run before the app is ready: makes the scheme a secure, standard one. */
export function registerArtifactScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: ARTIFACT_SCHEME, privileges: { standard: true, secure: true } }]);
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * A React component as a page: React, ReactDOM and Babel from cdnjs, Tailwind for styling.
 * Imports from "react" map to the global; the default export (or App) is rendered.
 */
function reactPage(source: string): string {
  let code = source
    .replace(/^\s*import\s+React\s*(?:,\s*\{([^}]*)\})?\s*from\s*["']react["'];?\s*$/gm, (_m, named?: string) => (named ? `const {${named}} = React;` : ""))
    .replace(/^\s*import\s*\{([^}]*)\}\s*from\s*["']react["'];?\s*$/gm, (_m, named: string) => `const {${named}} = React;`)
    .replace(/^\s*import\s+\*\s+as\s+React\s+from\s*["']react["'];?\s*$/gm, "")
    .replace(/^\s*import\s+[^;]*?from\s*["']react-dom(?:\/client)?["'];?\s*$/gm, "");
  const other = /^\s*import\s+.*?from\s*["']([^"']+)["']/m.exec(code);
  let name = "App";
  code = code
    .replace(/export\s+default\s+function\s+(\w+)/, (_m, n: string) => ((name = n), `function ${n}`))
    .replace(/export\s+default\s+(\w+)\s*;?/, (_m, n: string) => ((name = n), ""));
  const note = other
    ? `<div style="font:13px system-ui;padding:8px 12px;background:#fff4d6;color:#5b4300">This preview supports React and Tailwind only; it imports “${escapeHtml(other[1]!)}”, which isn't available here.</div>`
    : "";
  code = code.replace(/^export\s+(?=(?:const|let|function|class|async))/gm, "");
  const run = `${code}
;ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(${name}));`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<script src="https://cdnjs.cloudflare.com/ajax/libs/react/18.3.1/umd/react.production.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/react-dom/18.3.1/umd/react-dom.production.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/babel-standalone/7.26.4/babel.min.js"></script>
<script src="https://cdn.tailwindcss.com"></script>
</head><body>${note}<div id="root"></div>
<script>
try {
  // The component's source as a JSON string ("<" escaped, so nothing in it can end this script).
  const src = ${JSON.stringify(run).replace(/</g, "\\u003c")};
  const out = Babel.transform(src, { filename: "artifact.tsx", presets: [["typescript", { isTSX: true, allExtensions: true }], "react"] }).code;
  (0, eval)(out);
} catch (err) {
  const box = document.createElement("pre");
  box.style.cssText = "white-space:pre-wrap;font:12px Consolas,monospace;color:#a00;padding:12px";
  box.textContent = "This component didn't run: " + (err && err.message ? err.message : err);
  document.body.prepend(box);
}
</script></body></html>`;
}

function page(kind: ArtifactKind, source: string): string {
  if (kind === "react") return reactPage(source);
  if (kind === "svg") {
    return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;display:grid;place-items:center;background:#fff}svg{max-width:100%;max-height:100vh}</style></head><body>${source}</body></html>`;
  }
  // HTML: a whole document as is; a fragment gets a minimal page around it.
  return /<html[\s>]|<!doctype/i.test(source) ? source : `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>${source}</body></html>`;
}

export class Artifacts {
  private readonly pages = new Map<string, string>();

  /** Serves stored pages on the scheme. Call once the app is ready. */
  serve(): void {
    protocol.handle(ARTIFACT_SCHEME, (req) => {
      const id = new URL(req.url).hostname;
      const html = this.pages.get(id);
      if (!html) return new Response("Gone", { status: 404 });
      return new Response(html, {
        headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": POLICY, "x-content-type-options": "nosniff", "cache-control": "no-store" },
      });
    });
  }

  /** Stores a page for `source` and returns the URL the preview frame loads. */
  put(kind: ArtifactKind, source: string): string {
    const id = randomUUID().replace(/-/g, "");
    this.pages.set(id, page(kind, source));
    while (this.pages.size > KEEP) this.pages.delete(this.pages.keys().next().value!);
    return `${ARTIFACT_SCHEME}://${id}/`;
  }
}
