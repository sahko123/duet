import { createContext, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AttachmentView, ProducedFile } from "../../shared/ipc";
import { ContextMenu, type MenuItem } from "./NewChat";

/** The chat a piece of content belongs to, for loading the local images its replies name. */
export const ChatIdContext = createContext<string | undefined>(undefined);
export const useChatId = () => useContext(ChatIdContext);

export const fmtSize = (n?: number) =>
  n === undefined ? "" : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;

const KIND_ICON: Record<AttachmentView["kind"], string> = { image: "🖼", pdf: "📄", doc: "📘", text: "📝", file: "📎" };
const KIND_LABEL: Record<AttachmentView["kind"], string> = { image: "image", pdf: "PDF", doc: "Word", text: "text", file: "file" };

/** An image on screen: what's shown (`src`, a data: URL) and, when it has one, its full-size original. */
interface ImageInfo {
  src: string;
  name?: string;
  /** A file Duet has shown. */
  path?: string;
  /** A web image. */
  href?: string;
}

/**
 * The shown image drawn as a PNG, for the clipboard when the original can't be read there (SVG,
 * WebP, GIF). SVG is drawn at twice its size, on white, so a pasted diagram is crisp and readable.
 */
async function asPng(src: string): Promise<string | undefined> {
  try {
    const img = new Image();
    img.src = src;
    await img.decode();
    const svg = /^data:image\/svg/i.test(src);
    const w = img.naturalWidth || 1024;
    const h = img.naturalHeight || 768;
    const scale = Math.min(svg ? 2 : 1, 8192 / Math.max(w, h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    if (svg) {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } catch {
    return undefined;
  }
}

/** "Copied", "Saved" or what went wrong, briefly, at the bottom of the window. */
function useNote() {
  const [note, setNote] = useState<{ text: string; error: boolean }>();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const flash = (text: string, error = false) => {
    clearTimeout(timer.current);
    setNote({ text, error });
    timer.current = setTimeout(() => setNote(undefined), error ? 4000 : 1600);
  };
  const shown = note && createPortal(<div className={`image-note ${note.error ? "error" : ""}`} role="status">{note.text}</div>, document.body);
  return { flash, shown };
}

/** Copy and Save for an image, from its right-click menu or the full-size view. */
function useImageActions(info: ImageInfo) {
  const { flash, shown } = useNote();
  const failed = (err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) });
  const copy = async () => {
    // PNG and JPEG the clipboard reads as they are; anything else goes over drawn as a PNG.
    const png = /^data:image\/(png|jpe?g|bmp)[;,]/i.test(info.src) ? undefined : await asPng(info.src);
    const r = await window.duet.copyImage({ src: info.src, name: info.name, path: info.path, href: info.href, png }).catch(failed);
    if (r.ok) flash("Image copied");
    else flash(`Couldn't copy the image: ${r.error}`, true);
  };
  const save = async () => {
    const r = await window.duet.saveImage({ src: info.src, name: info.name, path: info.path, href: info.href }).catch(failed);
    if (!r) return; // cancelled
    if (r.ok) flash("Image saved");
    else flash(`Couldn't save the image: ${r.error}`, true);
  };
  const full = info.path ? "The original file" : info.href ? "Full size, from the web" : undefined;
  const items: MenuItem[] = [
    { label: "Copy image", hint: full, onClick: () => void copy() },
    { label: "Save image as…", hint: full, onClick: () => void save() },
  ];
  return { copy, save, items, note: shown };
}

/** The right-click menu on an image. Clicks in it stay out of whatever holds the image (the full-size view). */
function ImageMenu(props: { at?: { x: number; y: number }; items: MenuItem[]; onClose: () => void }) {
  if (!props.at) return null;
  return (
    <span onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
      <ContextMenu x={props.at.x} y={props.at.y} items={props.items} onClose={props.onClose} className="image-menu" />
    </span>
  );
}

const menuAt = (e: React.MouseEvent) => {
  e.preventDefault();
  e.stopPropagation();
  return { x: e.clientX, y: e.clientY };
};

/** An image at full size over the app; Escape or a click closes it. */
export function Lightbox(props: ImageInfo & { onClose: () => void }) {
  const actions = useImageActions(props);
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  useEffect(() => {
    // Escape closes the menu first, if it's open.
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !menu && props.onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.onClose, menu]);
  return (
    <div className="lightbox" onClick={props.onClose} role="dialog" aria-label={props.name ?? "Image"}>
      <img src={props.src} alt={props.name ?? ""} onClick={(e) => e.stopPropagation()} onContextMenu={(e) => setMenu(menuAt(e))} />
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        {(props.name || props.path || props.href) && <span title={props.path ?? props.href}>{props.name ?? props.path ?? props.href}</span>}
        <button className="small" onClick={() => void actions.copy()} title="Copy the image, to paste anywhere">Copy</button>
        <button className="small" onClick={() => void actions.save()} title="Save the image where you choose">Save…</button>
        {props.path && <FileButtons path={props.path} />}
        {props.href && <button className="small" onClick={() => void window.duet.openExternal(props.href!)}>Open in browser</button>}
        <button className="small" onClick={props.onClose}>Close</button>
      </div>
      <ImageMenu at={menu} items={actions.items} onClose={() => setMenu(undefined)} />
      {actions.note}
    </div>
  );
}

/** A thumbnail that opens full size when clicked; right-click copies or saves it. */
export function Thumb(props: ImageInfo & { className?: string }) {
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  const actions = useImageActions(props);
  return (
    <>
      <img
        className={`thumb ${props.className ?? ""}`}
        src={props.src}
        alt={props.name ?? ""}
        title={props.name ? `${props.name} (right-click to copy or save)` : "Open full size; right-click to copy or save"}
        onClick={() => setOpen(true)}
        onContextMenu={(e) => setMenu(menuAt(e))}
      />
      <ImageMenu at={menu} items={actions.items} onClose={() => setMenu(undefined)} />
      {actions.note}
      {open && <Lightbox src={props.src} name={props.name} path={props.path} href={props.href} onClose={() => setOpen(false)} />}
    </>
  );
}

export function FileButtons(props: { path: string; canOpen?: boolean }) {
  const [error, setError] = useState<string>();
  const run = (p: Promise<{ ok: true } | { ok: false; error: string }>) => p.then((r) => setError(r.ok ? undefined : r.error)).catch((e: Error) => setError(e.message));
  const openable = props.canOpen ?? /\.(png|jpe?g|gif|webp|bmp|svg|pdf)$/i.test(props.path);
  return (
    <span className="file-buttons">
      {openable && <button className="small" onClick={() => run(window.duet.openFile(props.path))}>Open</button>}
      <button className="small" onClick={() => run(window.duet.showInFolder(props.path))}>Show in folder</button>
      {error && <span className="file-error" title={error}>{error}</span>}
    </span>
  );
}

/** Files on a message (sent, or staged in the composer when `onRemove` is given). */
export function AttachmentChips(props: { items: AttachmentView[]; onRemove?: (id: string) => void }) {
  return (
    <div className="attachments">
      {props.items.map((a, i) => (
        <div key={a.id || i} className={`attachment kind-${a.kind}`} title={a.path ?? a.name}>
          {a.thumb ? <Thumb src={a.thumb} name={a.name} path={a.path} className="attachment-thumb" /> : <span className="attachment-icon">{KIND_ICON[a.kind]}</span>}
          <span className="attachment-text">
            <span className="attachment-name">{a.name}</span>
            <span className="attachment-meta muted">
              {a.kind === "file" && !props.onRemove ? "by path" : KIND_LABEL[a.kind]}
              {a.size !== undefined && ` · ${fmtSize(a.size)}`}
            </span>
          </span>
          {props.onRemove ? (
            <button className="attachment-remove" title="Remove" aria-label={`Remove ${a.name}`} onClick={() => props.onRemove!(a.id)}>×</button>
          ) : (
            a.path && !a.thumb && <FileButtons path={a.path} />
          )}
        </div>
      ))}
    </div>
  );
}

/** Images a tool returned, under its call. */
export function ResultImages(props: { images: string[] }) {
  return (
    <div className="result-images">
      {props.images.map((src, i) => <Thumb key={i} src={src} name={`Image ${i + 1}`} />)}
    </div>
  );
}

/** The image files a turn made or changed. */
export function FileGallery(props: { files: ProducedFile[] }) {
  return (
    <div className="gallery">
      <div className="gallery-title muted">{props.files.length === 1 ? "Image from this turn" : `${props.files.length} images from this turn`}</div>
      <div className="gallery-grid">
        {props.files.map((f) => (
          <figure key={f.path} className="gallery-item">
            {f.preview ? <Thumb src={f.preview} name={f.name} path={f.path} /> : <div className="gallery-none muted">Too large to preview</div>}
            <figcaption>
              <span className="gallery-name" title={f.path}>{f.name}</span>
              <span className="muted"> · {fmtSize(f.size)}</span>
              <FileButtons path={f.path} />
            </figcaption>
          </figure>
        ))}
      </div>
    </div>
  );
}

const isWeb = (src: string) => /^https?:\/\//i.test(src);

/** Images already loaded, so switching back to a chat shows them at once instead of "loading". */
type Loaded = { url: string; path?: string };
const loaded = new Map<string, Loaded>();
const LOADED_MAX = 150;
const remember = (key: string, image: Loaded) => {
  loaded.delete(key);
  loaded.set(key, image);
  if (loaded.size > LOADED_MAX) loaded.delete(loaded.keys().next().value!);
};

/** An image a reply names by local path or web address; loaded through Duet, else shown as a link or its name. */
export function LocalImage(props: { src: string; alt?: string }) {
  const chatId = useChatId();
  const key = `${isWeb(props.src) ? "" : chatId}\n${props.src}`; // relative paths depend on the chat's folder
  const [image, setImage] = useState<Loaded | null | undefined>(() => loaded.get(key));
  useEffect(() => {
    let live = true;
    if (loaded.has(key)) return setImage(loaded.get(key));
    if (!chatId) return setImage(null);
    setImage(undefined);
    window.duet
      .loadImage(chatId, props.src)
      .then((got) => {
        if (got) remember(key, got);
        if (live) setImage(got);
      })
      .catch(() => live && setImage(null));
    return () => {
      live = false;
    };
  }, [chatId, props.src, key]);
  const name = props.alt || props.src.split(/[\\/?#]/).filter(Boolean).pop() || props.src;
  if (image === undefined) return <span className="md-image-loading muted" title={props.src}>Loading image{props.alt ? `: ${props.alt}` : ""}…</span>;
  if (image === null) {
    if (!isWeb(props.src)) return <span className="muted" title={props.src}>[image: {props.alt || props.src}]</span>;
    return (
      <a
        href={props.src}
        title={`Couldn't load this image; opens ${props.src}`}
        onClick={(e) => {
          e.preventDefault();
          void window.duet.openExternal(props.src);
        }}
      >
        [image: {props.alt || props.src}]
      </a>
    );
  }
  // A local image knows its file (relative paths included), for Open, Show in folder, Copy and Save at full size.
  return <Thumb src={image.url} name={name} path={image.path} href={isWeb(props.src) ? props.src : undefined} className="md-image" />;
}
