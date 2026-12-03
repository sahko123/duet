// Artifacts: HTML, SVG and React that Claude writes, previewed beside the chat. The preview is
// a sandboxed frame on Duet's duet-artifact: scheme (scripts only: no same-origin access to
// Duet, no popups, forms or navigation of the app, no network requests).
import { createContext, useContext, useEffect, useState } from "react";
import type { ArtifactKind } from "../../shared/ipc";

export interface Artifact {
  kind: ArtifactKind;
  source: string;
  title: string;
}

/** Opens a code block as an artifact; absent where there's no chat pane to show it in. */
export const ArtifactContext = createContext<((a: Artifact) => void) | undefined>(undefined);
export const useOpenArtifact = () => useContext(ArtifactContext);

/** The artifact kind a fenced code block can be previewed as, if any. */
export function artifactKind(lang: string | undefined, source: string): ArtifactKind | undefined {
  const l = (lang ?? "").toLowerCase();
  if (l === "html" || l === "htm") return "html";
  if (l === "svg" || ((l === "xml" || l === "") && /^\s*<svg[\s>]/i.test(source))) return "svg";
  if (l === "jsx" || l === "tsx" || l === "react") return "react";
  // A JavaScript/TypeScript block that's a React component (JSX and a default export).
  if ((l === "js" || l === "javascript" || l === "ts" || l === "typescript") && /export\s+default/.test(source) && /<[A-Za-z][\s\S]*?>/.test(source) && /from\s+["']react["']/.test(source)) return "react";
  return undefined;
}

/** A name for an artifact: an HTML <title>, a component's name, or its kind. */
export function artifactTitle(kind: ArtifactKind, source: string): string {
  if (kind === "html") return /<title>([^<]{1,80})<\/title>/i.exec(source)?.[1]?.trim() || "HTML page";
  if (kind === "react") return /export\s+default\s+function\s+(\w+)/.exec(source)?.[1] ?? "React component";
  return "SVG image";
}

const EXT: Record<ArtifactKind, string> = { html: "html", svg: "svg", react: "jsx" };

export function ArtifactPanel(props: { artifact: Artifact; onClose: () => void }) {
  const { artifact } = props;
  const [tab, setTab] = useState<"preview" | "code">("preview");
  const [url, setUrl] = useState<string>();
  const [error, setError] = useState<string>();
  const [reload, setReload] = useState(0);
  const [note, setNote] = useState<string>();

  // Another artifact opens on its preview.
  useEffect(() => setTab("preview"), [artifact]);

  useEffect(() => {
    let live = true;
    setUrl(undefined);
    setError(undefined);
    window.duet
      .artifactUrl(artifact.kind, artifact.source)
      .then((u) => live && setUrl(u))
      .catch((err: Error) => live && setError(err.message));
    return () => {
      live = false;
    };
  }, [artifact, reload]);

  const flash = (text: string) => {
    setNote(text);
    setTimeout(() => setNote(undefined), 1500);
  };
  return (
    <aside className="artifact-panel" aria-label="Artifact">
      <div className="artifact-head">
        <span className="artifact-title" title={artifact.title}>{artifact.title}</span>
        <span className="chip">{artifact.kind === "react" ? "React" : artifact.kind.toUpperCase()}</span>
        <div className="artifact-tabs">
          <button className={`small ${tab === "preview" ? "active" : ""}`} onClick={() => setTab("preview")}>Preview</button>
          <button className={`small ${tab === "code" ? "active" : ""}`} onClick={() => setTab("code")}>Code</button>
        </div>
        <button className="small" title="Run it again from the start" onClick={() => setReload((n) => n + 1)}>Reload</button>
        <button className="small" onClick={() => void window.duet.copyText(artifact.source).then((r) => flash(r.ok ? "Copied" : "Couldn't copy"))}>{note ?? "Copy"}</button>
        <button
          className="small"
          onClick={() => {
            const name = `${artifact.title.replace(/[^\w.-]+/g, "-").replace(/^-|-$/g, "") || "artifact"}.${EXT[artifact.kind]}`;
            void window.duet.saveArtifact(name, artifact.source).then((r) => r && flash(r.ok ? "Saved" : r.error));
          }}
        >
          Save
        </button>
        <button className="small" aria-label="Close" title="Close" onClick={props.onClose}>×</button>
      </div>
      {tab === "preview" ? (
        error ? <div className="permission-error artifact-error">{error}</div>
        : url ? (
          <iframe
            key={url}
            className="artifact-frame"
            src={url}
            title={artifact.title}
            // Scripts only: an opaque origin, so nothing in it can reach Duet or its storage.
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
          />
        ) : <div className="muted artifact-loading">Loading…</div>
      ) : (
        <pre className="artifact-code">{artifact.source}</pre>
      )}
      <div className="muted artifact-note">Runs sandboxed: no access to Duet or your files, and no network requests.</div>
    </aside>
  );
}
