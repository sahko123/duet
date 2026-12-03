import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

/** The unmodified Claude Code binary that the pinned SDK ships for this platform. */
export function bundledClaudePath(): string {
  const pkg = require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`);
  // In a packaged build the package resolves inside app.asar, but an executable can't run
  // from there; electron-builder's asarUnpack puts the real file in app.asar.unpacked.
  const dir = dirname(pkg).replace(/([\\/])app\.asar([\\/])/,"$1app.asar.unpacked$2");
  return join(dir, process.platform === "win32" ? "claude.exe" : "claude");
}

// The SDK's package.json and manifest aren't in its exports map, so read them next to the entry point.
const sdkFile = (name: string) => JSON.parse(readFileSync(join(dirname(require.resolve("@anthropic-ai/claude-agent-sdk")), name), "utf8"));

export function sdkVersion(): string {
  return (sdkFile("package.json") as { version: string }).version;
}

/** The Claude Code version and binary checksum the pinned SDK says it ships for this platform. */
export function shippedClaudeCode(): { version: string; sha256?: string } {
  const pkg = sdkFile("package.json") as { claudeCodeVersion: string };
  const manifest = sdkFile("manifest.json") as { platforms: Record<string, { checksum: string }> };
  return { version: pkg.claudeCodeVersion, sha256: manifest.platforms[`${process.platform}-${process.arch}`]?.checksum };
}

/** SHA-256 of a file, streamed (the binary is about 270 MB). */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path).on("data", (d) => hash.update(d)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
  });
}
