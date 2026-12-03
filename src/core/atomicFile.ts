import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const LOCKED = new Set(["EPERM", "EBUSY", "EACCES"]);
const ATTEMPTS = 5;
const RETRY_MS = 60;
const pause = new Int32Array(new SharedArrayBuffer(4));

/**
 * Write to a temp file and rename it over the target, so a crash never leaves half a file.
 * On Windows the rename briefly fails while antivirus or the search indexer has the target
 * open, so a locked rename is retried a few times before giving up.
 */
export function writeFileAtomicSync(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, text);
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (err) {
      if (attempt >= ATTEMPTS || !LOCKED.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
      Atomics.wait(pause, 0, 0, RETRY_MS * attempt); // a short synchronous pause
    }
  }
}
