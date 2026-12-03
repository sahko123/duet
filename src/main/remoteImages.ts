import { isIP } from "node:net";
import { nativeImage, session, type Session } from "electron";
import { sniffType } from "./attachments.js";

// Images a reply links from the web (![logo](https://…)), fetched here rather than by the page:
// the renderer's CSP stays 'self' + data:, and the request carries no cookies, no referrer and
// nothing from Claude's own sessions. The page only ever gets a data: URL of a checked image.

const MB = 1024 * 1024;
/** Bigger downloads are abandoned part way. */
const MAX_BYTES = 12 * MB;
/** Formats the page decodes itself (GIF, WebP, AVIF, SVG) pass through up to this size. */
const MAX_PASSTHROUGH = 8 * MB;
const PREVIEW_EDGE = 1600;
const TIMEOUT_MS = 15_000;
/** Decoded images kept in memory, so re-renders and tab switches don't download again. */
const CACHE_BYTES = 64 * MB;
const ACCEPT = "image/avif,image/webp,image/apng,image/svg+xml,image/png,image/jpeg,image/gif,image/*;q=0.8";

/** Hosts on this computer or the local network, which a reply's image must not reach. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".") && !isIP(h)) return true;
  if (isIP(h) === 4) {
    const [a, b] = h.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (isIP(h) === 6) {
    if (h === "::" || h === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped) return isPrivateHost(mapped[1]!);
    return /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  }
  return false;
}

/** The URL when it is a web image Duet may fetch, else undefined. */
export function remoteImageUrl(src: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.username || url.password || isPrivateHost(url.hostname)) return undefined;
  return url;
}

const looksLikeSvg = (buf: Buffer) => /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(buf.subarray(0, 4096).toString("utf8").replace(/^﻿/, ""));

/** Reads a response body, giving up past `max` bytes. */
async function readCapped(res: Response, max: number): Promise<Buffer | undefined> {
  const declared = Number(res.headers.get("content-length"));
  if (declared > max) return undefined;
  const reader = res.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      void reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** A downloaded image as a data: URL for <img>, scaled down; undefined if it isn't an image. */
export function imageDataUrl(buf: Buffer, contentType: string): string | undefined {
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  // SVG is drawn by an <img>, which never runs its scripts or loads what it links.
  if (type === "image/svg+xml" || (!sniffType(buf) && looksLikeSvg(buf))) {
    return buf.length <= MAX_PASSTHROUGH && looksLikeSvg(buf) ? `data:image/svg+xml;base64,${buf.toString("base64")}` : undefined;
  }
  const sniffed = sniffType(buf);
  const mediaType = sniffed?.kind === "image" ? sniffed.mediaType : /^image\/(avif|apng)$/.test(type) ? type : undefined;
  if (!mediaType) return undefined; // an HTML page, an error message: not shown
  const img = nativeImage.createFromBuffer(buf);
  if (!img.isEmpty() && mediaType !== "image/gif") {
    const { width, height } = img.getSize();
    if (Math.max(width, height) > PREVIEW_EDGE) {
      return img.resize(width >= height ? { width: PREVIEW_EDGE, quality: "good" } : { height: PREVIEW_EDGE, quality: "good" }).toDataURL();
    }
  }
  // Small enough, or a format the page decodes better (animated GIF, WebP, AVIF): as it came.
  return buf.length <= MAX_PASSTHROUGH ? `data:${mediaType};base64,${buf.toString("base64")}` : undefined;
}

export class RemoteImages {
  private ses?: Session;
  /** url → data: URL (or null when it couldn't be shown), oldest first. */
  private readonly cache = new Map<string, Promise<string | null>>();
  private readonly sizes = new Map<string, number>();
  private total = 0;

  /** A session of its own, in memory only: no cookies or cache shared with anything else. */
  private session(): Session {
    if (!this.ses) {
      this.ses = session.fromPartition("duet-remote-images", { cache: false });
      this.ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    }
    return this.ses;
  }

  load(src: string): Promise<string | null> {
    const url = remoteImageUrl(src);
    if (!url) return Promise.resolve(null);
    const key = url.href;
    const hit = this.cache.get(key);
    if (hit) {
      // Most recently used goes last.
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const p = this.fetch(url).then(
      (dataUrl) => {
        if (dataUrl) this.account(key, dataUrl.length);
        else setTimeout(() => this.cache.get(key) === p && this.cache.delete(key), 60_000); // failures retry after a minute
        return dataUrl ?? null;
      },
      () => {
        this.cache.delete(key);
        return null;
      },
    );
    this.cache.set(key, p);
    return p;
  }

  private account(key: string, size: number): void {
    this.sizes.set(key, size);
    this.total += size;
    for (const old of this.cache.keys()) {
      if (this.total <= CACHE_BYTES || old === key) break;
      this.cache.delete(old);
      this.total -= this.sizes.get(old) ?? 0;
      this.sizes.delete(old);
    }
  }

  /**
   * The image as the site serves it, not scaled down, for copying or saving: fetched again with
   * the same checks (web only, never this computer or the local network, size capped).
   */
  async original(src: string): Promise<{ buf: Buffer; mediaType: string } | undefined> {
    const url = remoteImageUrl(src);
    const got = url && (await this.download(url).catch(() => undefined));
    if (!got) return undefined;
    const type = got.contentType.split(";")[0]!.trim().toLowerCase();
    const sniffed = sniffType(got.buf);
    if (sniffed?.kind === "image" && sniffed.mediaType) return { buf: got.buf, mediaType: sniffed.mediaType };
    if (type === "image/svg+xml" || looksLikeSvg(got.buf)) return looksLikeSvg(got.buf) ? { buf: got.buf, mediaType: "image/svg+xml" } : undefined;
    return /^image\/(avif|apng)$/.test(type) ? { buf: got.buf, mediaType: type } : undefined;
  }

  private async fetch(url: URL): Promise<string | undefined> {
    const got = await this.download(url);
    return got ? imageDataUrl(got.buf, got.contentType) : undefined;
  }

  private async download(url: URL): Promise<{ buf: Buffer; contentType: string } | undefined> {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const res = await this.session().fetch(url.href, {
      headers: { Accept: ACCEPT },
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "follow",
      signal,
    });
    // A redirect may not land on this computer or the local network either.
    if (!res.ok || (res.url && !remoteImageUrl(res.url))) return undefined;
    const buf = await readCapped(res, MAX_BYTES);
    return buf ? { buf, contentType: res.headers.get("content-type") ?? "" } : undefined;
  }
}
