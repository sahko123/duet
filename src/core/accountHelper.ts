import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type AccountInfo, type ModelInfo, type Query, type SDKMessage, type SDKUsageReport } from "@anthropic-ai/claude-agent-sdk";
import { bundledClaudePath } from "./binary.js";
import { InputQueue } from "./inputQueue.js";
import type { ProfileManager } from "./profileManager.js";
import type { ProfileId } from "./profiles.js";
import { withTimeout } from "./timeout.js";
import { fromUsageReport, type UsageReading } from "./usage.js";

// Starting values from the plan; keep polling polite, the terms assume ordinary use.
export const POLL_STREAMING_MS = 20_000;
export const POLL_IDLE_MS = 60_000;
const AFTER_TURN_DELAY_MS = 2_000;
const PROBE_TIMEOUT_MS = 60_000;
// Generous: the first start after an install can wait on an antivirus scan of the binary.
const START_TIMEOUT_MS = 90_000;
// After the helper's process ends unexpectedly, try again after 5 s, doubling up to 5 minutes.
// The wait only drops back to 5 s once a process has stayed up a while, so one that dies
// right after starting doesn't restart every few seconds forever.
const RESTART_MIN_MS = 5_000;
const RESTART_MAX_MS = 5 * 60_000;
const STABLE_UPTIME_MS = 60_000;

/**
 * One hidden, non-persisted session per account. Supplies accountInfo() and
 * supportedModels() at startup, then sends /usage on a timer. It never chats.
 * If its process dies it starts a new one, backing off while that keeps failing.
 */
export class AccountHelper extends EventEmitter<{ usage: [UsageReading]; models: [ModelInfo[]]; error: [Error] }> {
  account?: AccountInfo;
  models: ModelInfo[] = [];

  private q?: Query;
  private input?: InputQueue;
  private pendingProbe?: (report: SDKUsageReport | undefined) => void;
  private probing?: Promise<UsageReading | undefined>;
  private timer?: NodeJS.Timeout;
  private restartTimer?: NodeJS.Timeout;
  private restartDelay = RESTART_MIN_MS;
  private startedAt = 0;
  private streaming = false;
  private stopped = false;

  constructor(
    private readonly profiles: ProfileManager,
    readonly profileId: ProfileId,
  ) {
    super();
  }

  /**
   * Starts the process and reads the account and its models. Rejects (and retries later) if that
   * fails or hangs. The first /usage probe runs after it resolves, so whoever waits on start()
   * (a chat opened at launch) waits only for the account check.
   */
  async start(): Promise<void> {
    if (this.stopped) return;
    const q = this.launch();
    try {
      this.account = await withTimeout(q.accountInfo(), START_TIMEOUT_MS, "accountInfo()");
      this.profiles.setAccount(this.profileId, this.account);
      this.setModels(await withTimeout(q.supportedModels(), START_TIMEOUT_MS, "supportedModels()"));
    } catch (err) {
      q.close(); // ends pump(), which schedules the retry
      throw err;
    }
    if (this.profiles.getStatus(this.profileId).signedIn) void this.probe().then(() => this.schedule());
  }

  /** The SessionManager reports whether any chat on this account is streaming. */
  setStreaming(streaming: boolean): void {
    if (this.streaming === streaming) return;
    this.streaming = streaming;
    this.schedule();
  }

  /** Called after each finished turn on this account. */
  afterTurn(): void {
    this.schedule(AFTER_TURN_DELAY_MS);
  }

  /** Send /usage now. Concurrent callers share the one in flight. Never rejects. */
  probe(): Promise<UsageReading | undefined> {
    this.probing ??= this.sendUsage()
      .catch((err: Error) => {
        this.emit("error", err);
        return undefined;
      })
      .finally(() => (this.probing = undefined));
    return this.probing;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.restartTimer);
    this.input?.end();
    this.q?.close();
  }

  private launch(): Query {
    // A neutral working folder, so the helper never loads a project's settings or CLAUDE.md.
    const cwd = join(tmpdir(), "duet-helper", this.profileId);
    mkdirSync(cwd, { recursive: true });
    const input = new InputQueue();
    const q = query({
      prompt: input,
      options: {
        cwd,
        env: this.profiles.env(this.profileId),
        pathToClaudeCodeExecutable: bundledClaudePath(),
        permissionMode: "default",
        persistSession: false,
      },
    });
    this.input = input;
    this.q = q;
    this.startedAt = Date.now();
    void this.pump(q);
    return q;
  }

  private async sendUsage(): Promise<UsageReading | undefined> {
    const input = this.input;
    if (!input || this.stopped) return undefined;
    const report = await new Promise<SDKUsageReport | undefined>((resolve) => {
      const timeout = setTimeout(() => resolve(undefined), PROBE_TIMEOUT_MS);
      this.pendingProbe = (r) => {
        clearTimeout(timeout);
        resolve(r);
      };
      input.push("/usage");
    });
    this.pendingProbe = undefined;
    if (!report) {
      this.emit("error", new Error(`${this.profileId}: /usage gave no report`));
      return undefined;
    }
    const reading = fromUsageReport(this.profileId, report);
    this.emit("usage", reading);
    await this.refreshModels();
    return reading;
  }

  // supportedModels() can answer with only the aliases before the account's full list
  // has loaded, and nothing announces the change, so re-read it after each probe.
  private async refreshModels(): Promise<void> {
    if (!this.q) return;
    try {
      this.setModels(await withTimeout(this.q.supportedModels(), PROBE_TIMEOUT_MS, "supportedModels()"));
    } catch (err) {
      this.emit("error", err as Error); // keep the list we have
    }
  }

  /** Every new list goes through here, so a changed one (after a restart too) always reaches the UI. */
  private setModels(models: ModelInfo[]): void {
    const key = (list: ModelInfo[]) => list.map((m) => m.value).join();
    if (key(models) === key(this.models)) return;
    this.models = models;
    this.emit("models", models);
  }

  private schedule(delay = this.streaming ? POLL_STREAMING_MS : POLL_IDLE_MS): void {
    clearTimeout(this.timer);
    if (this.stopped || !this.q) return;
    this.timer = setTimeout(() => {
      // probe() never rejects, so the loop always goes on.
      void this.probe().then(() => this.schedule());
    }, delay);
  }

  private async pump(q: Query): Promise<void> {
    try {
      for await (const msg of q as AsyncIterable<SDKMessage>) {
        const report = (msg as { usage_report?: SDKUsageReport }).usage_report;
        if (report) this.pendingProbe?.(report);
        else if (msg.type === "result") this.pendingProbe?.(undefined);
        if (msg.type === "assistant" && msg.error === "authentication_failed") this.profiles.markSignedOut(this.profileId);
      }
    } catch (err) {
      if (!this.stopped) this.emit("error", err as Error);
    } finally {
      if (this.q === q) this.exited();
    }
  }

  /** The process ended without stop(): drop it, and start another after a back-off. */
  private exited(): void {
    this.q = undefined;
    this.input = undefined;
    this.pendingProbe?.(undefined);
    clearTimeout(this.timer);
    if (this.stopped || this.restartTimer) return;
    if (Date.now() - this.startedAt >= STABLE_UPTIME_MS) this.restartDelay = RESTART_MIN_MS;
    const delay = this.restartDelay;
    this.restartDelay = Math.min(RESTART_MAX_MS, delay * 2);
    this.emit("error", new Error(`${this.profileId}: helper process ended; restarting in ${Math.round(delay / 1000)}s`));
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      this.start().catch((err: Error) => this.emit("error", err));
    }, delay);
  }
}
