import { isValidElement, lazy, memo, Suspense, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import "katex/dist/katex.min.css";
import { artifactKind, artifactTitle, useOpenArtifact } from "./Artifact";
import { LocalImage, Thumb } from "./Media";

// The diagram library is large: loaded the first time a reply has a diagram.
const Mermaid = lazy(() => import("./Mermaid"));

/** A small button that copies text, then says so for a moment. */
export function CopyButton(props: { text: () => string; label?: string; className?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  return (
    <button
      className={`small copy ${props.className ?? ""}`}
      title="Copy to the clipboard"
      onClick={() => {
        window.duet
          .copyText(props.text())
          .then((r) => setState(r.ok ? "done" : "failed"))
          .catch(() => setState("failed"))
          .finally(() => setTimeout(() => setState("idle"), 1500));
      }}
    >
      {state === "done" ? "Copied" : state === "failed" ? "Couldn't copy" : (props.label ?? "Copy")}
    </button>
  );
}

/** The text inside rendered children (a code element's string, possibly split by highlighting). */
function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

/** A fenced code block: its language, a Copy button, and the highlighted code. */
function CodeBlock(props: { children?: ReactNode }) {
  const pre = useRef<HTMLPreElement>(null);
  const openArtifact = useOpenArtifact();
  const code = isValidElement<{ className?: string; children?: ReactNode }>(props.children) ? props.children : undefined;
  const lang = /language-([\w+#.-]+)/.exec(code?.props.className ?? "")?.[1];
  if (lang === "mermaid") {
    return (
      <Suspense fallback={<pre><code>{textOf(code?.props.children)}</code></pre>}>
        <Mermaid source={textOf(code?.props.children).trimEnd()} />
      </Suspense>
    );
  }
  const source = textOf(code?.props.children).replace(/\n$/, "");
  const kind = openArtifact ? artifactKind(lang, source) : undefined;
  return (
    <div className="codeblock">
      <div className="codeblock-head">
        <span className="codeblock-lang">{lang && lang !== "math" ? lang : ""}</span>
        {kind && (
          <button className="small copy preview" title="Run it in a sandboxed preview beside the chat" onClick={() => openArtifact!({ kind, source, title: artifactTitle(kind, source) })}>
            Preview
          </button>
        )}
        <CopyButton text={() => (pre.current?.textContent ?? "").replace(/\n$/, "")} />
      </div>
      <pre ref={pre}>{props.children}</pre>
    </div>
  );
}

// No rehype-raw: raw HTML in Claude's output is never parsed, only shown as text.
const components: Components = {
  a: ({ href, children }) => (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        if (href) void window.duet.openExternal(href);
      }}
    >
      {children}
    </a>
  ),
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  img: ({ src, alt }) => {
    if (typeof src !== "string" || !src) return <span className="muted">[image: {alt}]</span>;
    // Embedded images show as they are (SVG too: an <img> never runs its scripts).
    if (/^data:image\//i.test(src)) return <Thumb src={src} name={alt || "Image"} className="md-image" />;
    // A web image (Duet downloads it; the page's CSP never lets it reach the web), or a file on
    // this computer (a path, or file:). Either way the page only gets a checked data: URL.
    return <LocalImage src={src} alt={alt} />;
  },
};

// react-markdown drops data:, file: and drive-letter URLs; image sources keep them (see img).
const urlTransform: UrlTransform = (url, key) =>
  key === "src" && /^(data:image\/|file:|[a-zA-Z]:[\\/])/i.test(url) ? url : defaultUrlTransform(url);

/** Code (fenced or inline) is left exactly as written; only the prose between is rewritten. */
const CODE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/;

/**
 * Brings Claude's maths notation to what remark-math reads: \[…\] and \(…\) become $$…$$,
 * and $…$ counts as maths only when it hugs its content and isn't followed by a digit, so
 * "costs $5 and $10" stays money while "$x^2$" is maths.
 */
export function normaliseMath(text: string): string {
  if (!/[\\$]/.test(text)) return text;
  return text
    .split(CODE)
    .map((part, i) => {
      if (i % 2 === 1) return part; // a code span or block
      return part
        .replace(/\\\[([\s\S]+?)\\\]/g, (_, m: string) => `\n$$\n${m.trim()}\n$$\n`)
        .replace(/\\\(([\s\S]+?)\\\)/g, (_, m: string) => `$$${m.trim()}$$`)
        .replace(/(?<![\\$\w])\$(?=[^\s$\d])([^$\n]+?)(?<=[^\s\\])\$(?![\w$])/g, (_, m: string) => `$$${m}$$`);
    })
    .join("");
}

const remarkPlugins = [remarkGfm, [remarkMath, { singleDollarTextMath: false }]] as const;
// Maths first (its blocks are "language-math" code, which highlighting must leave alone).
const rehypePlugins = [
  [rehypeKatex, { throwOnError: false, strict: "ignore", trust: false, maxSize: 50, maxExpand: 1000, output: "htmlAndMathml" }],
  [rehypeHighlight, { detect: false, plainText: ["mermaid", "math", "text", "txt", "plain", "plaintext"] }],
] as const;

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={remarkPlugins as never}
        rehypePlugins={rehypePlugins as never}
        components={components}
        urlTransform={urlTransform}
      >
        {normaliseMath(text)}
      </ReactMarkdown>
    </div>
  );
});
