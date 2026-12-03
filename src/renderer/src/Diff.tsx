import { memo, useMemo } from "react";
import type { ToolDetail } from "../../shared/ipc";
import { Thumb } from "./Media";

type Line = { op: " " | "-" | "+"; text: string };

const MAX_CELLS = 250_000;

/** Line diff by longest common subsequence; falls back to old-then-new for very large edits. */
export function diffLines(oldText: string, newText: string): Line[] {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  if (a.length * b.length > MAX_CELLS) {
    return [...a.map((text) => ({ op: "-" as const, text })), ...b.map((text) => ({ op: "+" as const, text }))];
  }
  const dp: Uint32Array[] = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: Line[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) (out.push({ op: " ", text: a[i]! }), i++, j++);
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ op: "-", text: a[i++]! });
    else out.push({ op: "+", text: b[j++]! });
  }
  while (i < a.length) out.push({ op: "-", text: a[i++]! });
  while (j < b.length) out.push({ op: "+", text: b[j++]! });
  return out;
}

function Lines({ lines }: { lines: Line[] }) {
  return (
    <pre className="diff">
      {lines.map((l, i) => (
        <div key={i} className={l.op === "+" ? "add" : l.op === "-" ? "del" : "ctx"}>
          <span className="diff-op">{l.op}</span>
          {l.text || " "}
        </div>
      ))}
    </pre>
  );
}

/** One edit's diff, worked out once per edit rather than on every render of the chat. */
function EditDiff({ oldText, newText }: { oldText: string; newText: string }) {
  const lines = useMemo(() => diffLines(oldText, newText), [oldText, newText]);
  return <Lines lines={lines} />;
}

/** An SVG drawn as an <img>, which can't run its scripts or load anything. */
function SvgPreview(props: { svg: string; name?: string }) {
  const src = useMemo(() => {
    const bytes = new TextEncoder().encode(props.svg);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return `data:image/svg+xml;base64,${btoa(bin)}`;
  }, [props.svg]);
  return (
    <div className="svg-preview">
      <Thumb src={src} name={props.name} />
    </div>
  );
}

export const DiffView = memo(function DiffView({ detail }: { detail: ToolDetail }) {
  if (detail.kind === "write") {
    const lines = detail.content.split(/\r?\n/);
    const listing = <Lines lines={lines.slice(0, 400).map((text) => ({ op: "+", text }))} />;
    if (!/\.svg$/i.test(detail.path)) return listing;
    // An SVG file Claude writes is drawn above its source.
    return (
      <>
        <SvgPreview svg={detail.content} name={detail.path.split(/[\\/]/).pop()} />
        {listing}
      </>
    );
  }
  return (
    <>
      {detail.edits.map((e, i) => (
        <EditDiff key={i} oldText={e.oldText} newText={e.newText} />
      ))}
    </>
  );
});
