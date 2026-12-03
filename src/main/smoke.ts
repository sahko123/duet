// `Duet.exe --smoke=<results.json>`: a headless check of an installed build. It confirms both
// accounts, that the bundled Claude Code binary runs from outside the asar archive at the
// version the pinned SDK ships, and that a chat can run a shell command. It works in its own
// temporary data folder (set before startup), so the user's open chats are untouched.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, type BrowserWindow } from "electron";
import { bundledClaudePath, sdkVersion, sha256File, shippedClaudeCode } from "../core/binary.js";
import type { ProfileManager } from "../core/profileManager.js";
import type { ProfileId } from "../core/profiles.js";
import type { ChatRegistry } from "./chats.js";

const SMOKE_COMMAND = "echo duet-smoke-ok";

const LEGACY_CHAT_ID = "smoke-legacy-chat";

/** A fresh, empty smoke data folder. Runs before profiles.json is read, which may live in it. */
export function resetSmokeData(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

/**
 * One chat saved in the oldest format (no kind, no project), so every smoke run also restores
 * old saved state at startup, as an upgrade does.
 */
export function seedSmokeChat(dir: string, profileId: ProfileId): void {
  const cwd = join(tmpdir(), "duet-smoke");
  mkdirSync(cwd, { recursive: true });
  const legacy = { chatId: LEGACY_CHAT_ID, profileId, cwd, title: "Saved before 0.1.1", permissionMode: "default", fastMode: false, preview: "", lastActive: Date.now() };
  writeFileSync(join(dir, "open-chats.json"), JSON.stringify([legacy], null, 2));
}

export function smokeTarget(): string | undefined {
  return process.argv.find((a) => a.startsWith("--smoke="))?.slice("--smoke=".length);
}

export async function runSmoke(
  out: string,
  deps: { profiles: ProfileManager; chats: ChatRegistry; ready: Promise<unknown>; window: () => BrowserWindow | undefined },
): Promise<void> {
  const report: Record<string, unknown> = { packaged: app.isPackaged, sdk: sdkVersion(), at: new Date().toISOString() };
  try {
    await deps.ready;
    const bin = bundledClaudePath();
    report.binary = bin;
    report.binaryOutsideAsar = existsSync(bin) && !/[\\/]app\.asar[\\/]/.test(bin);
    report.binaryVersion = await new Promise<string>((resolve, reject) =>
      execFile(bin, ["--version"], { timeout: 30_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout.trim()))),
    );
    // Byte-for-byte the unmodified binary the pinned SDK ships, at the version it names.
    const shipped = shippedClaudeCode();
    report.shippedVersion = shipped.version;
    report.binaryMatchesSdk = String(report.binaryVersion).startsWith(shipped.version);
    report.binaryChecksumMatches = !!shipped.sha256 && (await sha256File(bin)) === shipped.sha256;
    // The old-format chat came back as a code chat and got its project name.
    for (let i = 0; i < 20 && !deps.chats.get(LEGACY_CHAT_ID)?.project; i++) await new Promise((r) => setTimeout(r, 250));
    const legacy = deps.chats.get(LEGACY_CHAT_ID);
    report.legacyChatRestored = !!legacy && legacy.kind === "code" && !!legacy.project;
    if (legacy) deps.chats.remove(legacy);

    // The packaged renderer and preload load from inside the archive: check the UI came up.
    const wc = deps.window()?.webContents;
    if (wc?.isLoading()) await new Promise<void>((r) => wc.once("did-finish-load", () => r()));
    const ui = async () => (await wc?.executeJavaScript(`[...document.querySelectorAll('.account-email')].map(e => e.textContent)`, true)) as string[] | undefined;
    for (let i = 0; i < 30 && !(await ui())?.every((t) => t.includes("@")); i++) await new Promise((r) => setTimeout(r, 500));
    const shown = (await ui()) ?? [];
    report.uiAccounts = shown;
    report.uiRendered = shown.length === 2 && shown.every((t) => t.includes("@")) && (await wc?.executeJavaScript("typeof window.duet === 'object' && typeof require === 'undefined'", true)) === true;
    report.accounts = Object.fromEntries(
      deps.profiles.all().map((p) => [p.id, { signedIn: deps.profiles.getStatus(p.id).signedIn, email: deps.profiles.getStatus(p.id).account?.email, blocked: deps.profiles.blockReason(p.id) }]),
    );

    // One real chat that runs a shell command through the bundled binary.
    const profileId: ProfileId = deps.profiles.all().at(-1)!.id; // the second account, when there are two
    const cwd = join(tmpdir(), "duet-smoke");
    mkdirSync(cwd, { recursive: true });
    const rec = deps.chats.create(profileId, cwd, { title: "Smoke test" });
    await deps.chats.setModel(rec, "haiku");
    const chat = rec.live!;
    chat.on("permission", (p) => {
      const ok = p.toolName === "Bash" && String(p.input.command ?? "").trim() === SMOKE_COMMAND;
      chat.answer(p.requestId, ok ? { behavior: "allow" } : { behavior: "deny", message: "Smoke test allows only its echo command." });
    });
    let toolOutput = "";
    const finished = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 120_000);
      chat.on("message", (m) => {
        if (m.type === "user" && Array.isArray(m.message.content)) {
          for (const b of m.message.content) if (b.type === "tool_result") toolOutput += typeof b.content === "string" ? b.content : JSON.stringify(b.content);
        }
        if (m.type === "result") {
          clearTimeout(timer);
          resolve(!m.is_error);
        }
      });
    });
    chat.send(`Use the Bash tool to run exactly: ${SMOKE_COMMAND} — then reply with what it printed.`);
    report.chatFinished = await finished;
    report.shellOutputSeen = toolOutput.includes("duet-smoke-ok");
    deps.chats.remove(rec);
    report.pass = !!(report.legacyChatRestored && report.uiRendered && report.binaryOutsideAsar && report.binaryMatchesSdk && report.binaryChecksumMatches && report.chatFinished && report.shellOutputSeen &&
      Object.values(report.accounts as Record<string, { signedIn?: boolean; blocked?: string }>).every((a) => a.signedIn && !a.blocked));
  } catch (err) {
    report.error = (err as Error).message;
    report.pass = false;
  }
  writeFileSync(out, JSON.stringify(report, null, 2));
  app.quit();
}
