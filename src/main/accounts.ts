import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { AccountHelper } from "../core/accountHelper.js";
import type { ProfileManager, ProfileStatus } from "../core/profileManager.js";
import type { UsageReading } from "../core/usage.js";
import { activeAlert, activeLimit, describeAlert } from "../shared/helpers.js";
import type { MainEvent, ModelOption, ProfileId, ProfileStatusView, UsageAlert, UsageView } from "../shared/ipc.js";

/**
 * The alert after a reading. A rate-limit event is the word on what it reports. A /usage check
 * that grades every meter normal clears any alert; one that still flags a meter keeps a hard
 * limit (the check only grades, it doesn't say a request was refused) and otherwise warns.
 */
export function nextAlert(prev: UsageAlert | undefined, r: UsageReading): UsageAlert | undefined {
  if (r.alert === undefined) return prev; // says nothing either way
  if (r.alert === null) return undefined;
  if (r.source === "probe" && prev?.level === "limit") return prev;
  return r.alert;
}

export function modelOptions(models: ModelInfo[]): ModelOption[] {
  return models.map((m) => ({
    value: m.value,
    displayName: m.displayName,
    description: m.description,
    efforts: m.supportedEffortLevels,
    fastMode: m.supportsFastMode,
    autoMode: m.supportsAutoMode,
  }));
}

/** Each account's hidden helper, its usage bars and whether a hard limit blocks it. */
export class Accounts {
  /** Shared with the SessionManager, which looks helpers up as chats change state. */
  readonly helpers = new Map<ProfileId, AccountHelper>();
  private readonly ready = new Map<ProfileId, Promise<void>>();
  private readonly usage = new Map<ProfileId, UsageView>();

  constructor(
    private readonly profiles: ProfileManager,
    private readonly emit: (e: MainEvent) => void,
  ) {}

  statusView(s: ProfileStatus): ProfileStatusView {
    return {
      profileId: s.profileId,
      signedIn: s.signedIn,
      email: s.account?.email,
      organization: s.account?.organization,
      plan: s.account?.subscriptionType,
      blocked: this.profiles.blockReason(s.profileId),
    };
  }

  models(): Partial<Record<ProfileId, ModelOption[]>> {
    return Object.fromEntries([...this.helpers].map(([id, h]) => [id, modelOptions(h.models)]));
  }

  usageViews(): UsageView[] {
    return [...this.usage.values()];
  }

  /**
   * Merge a reading into the account's bars: each window keeps its latest value. The alert follows
   * the newest reading that says anything about it, so a warning clears as soon as a rate-limit
   * event or a /usage check reports nothing to warn about, and lapses at its reset time anyway.
   */
  applyUsage = (r: UsageReading): void => {
    const prev = this.usage.get(r.profileId);
    const next: UsageView = {
      profileId: r.profileId,
      session: r.session ?? prev?.session,
      weekly: r.weekly ?? prev?.weekly,
      alert: nextAlert(activeAlert(prev, r.at), r),
      overageInUse: r.overageInUse ?? prev?.overageInUse,
      updatedAt: r.at,
    };
    this.usage.set(r.profileId, next);
    this.emit({ type: "usage", usage: next });
  };

  /** A hard usage limit blocks sending on that account until it resets. */
  limitReason(id: ProfileId): string | undefined {
    const limit = activeLimit(this.usage.get(id), Date.now());
    if (!limit) return undefined;
    const when = limit.resetsAt ? `; resets at ${new Date(limit.resetsAt).toLocaleString()}` : "";
    return `usage limit reached: ${describeAlert(limit)}${when}`;
  }

  /** Resolves once the account's latest helper start has finished (well or badly). */
  whenReady(id: ProfileId): Promise<void> | undefined {
    return this.ready.get(id);
  }

  allReady(): Promise<unknown> {
    return Promise.all(this.ready.values());
  }

  /**
   * (Re)starts the account's helper. Starts for one account run one after another, so two
   * quick re-logins can't leave a second helper running unnoticed.
   */
  start(id: ProfileId): Promise<void> {
    const ready = (this.ready.get(id) ?? Promise.resolve()).then(() => this.launch(id));
    this.ready.set(id, ready);
    return ready;
  }

  stopAll(): Promise<unknown> {
    return Promise.all([...this.helpers.values()].map((h) => h.stop()));
  }

  private async launch(id: ProfileId): Promise<void> {
    try {
      const old = this.helpers.get(id);
      this.helpers.delete(id);
      await old?.stop();
      // A settings file that would swap the subscription for an API key or another provider
      // stops the profile before any process starts, the hidden helper included.
      const audit = this.profiles.reaudit(id);
      if (!audit.ok) {
        console.warn(`[helper ${id}] not started: ${audit.problems.join("; ")}`);
        this.emit({ type: "models", profileId: id, models: [] });
        return;
      }
      const helper = new AccountHelper(this.profiles, id);
      this.helpers.set(id, helper);
      helper.on("usage", this.applyUsage);
      helper.on("models", (m) => this.emit({ type: "models", profileId: id, models: modelOptions(m) }));
      helper.on("error", (err) => console.warn(`[helper ${id}]`, err.message));
      await helper.start();
      this.emit({ type: "models", profileId: id, models: modelOptions(helper.models) });
    } catch (err) {
      // The helper retries on its own; until it gets through, the account counts as signed out.
      console.warn(`[helper ${id}] failed to start:`, (err as Error).message);
      this.profiles.markSignedOut(id);
    }
  }
}
