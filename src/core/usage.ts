import type { SDKRateLimitInfo, SDKUsageReport } from "@anthropic-ai/claude-agent-sdk";
import type { LimitStatus, ProfileId, UsageAlert } from "../shared/ipc.js";

// One scale for the whole app: percent 0-100, times in epoch milliseconds.
// /usage reports percent 0-100; rate-limit events report 0-1 fractions and epoch seconds.

export type { LimitStatus, UsageAlert };

export interface UsageWindow {
  percent: number;
  resetsAt?: number;
}

export interface UsageReading {
  profileId: ProfileId;
  source: "probe" | "event";
  at: number;
  session?: UsageWindow; // 5-hour window
  weekly?: UsageWindow; // 7-day window, all models
  /** Events only: Claude Code's status for the request. */
  status?: LimitStatus;
  /**
   * What to warn about now. null: this reading is authoritative that there is nothing (an
   * "allowed" event, or a /usage report whose every meter the server grades normal).
   * undefined: this reading says nothing either way.
   */
  alert?: UsageAlert | null;
  /** Drawing on extra-usage credits. undefined: this reading doesn't say. */
  overageInUse?: boolean;
  extraUsageEnabled?: boolean;
}

type UsageRow = NonNullable<NonNullable<NonNullable<SDKUsageReport["rate_limits"]>["limits"]>>[number];

const SEVERITY_RANK: Record<string, number> = { warning: 1, critical: 2 };

/** A /usage meter's name for the banner: "5-hour", "weekly", "weekly Opus"… */
function rowLabel(row: UsageRow): string {
  if (row.kind === "session") return "5-hour";
  if (row.kind === "weekly_all") return "weekly";
  const scope = row.scope?.model?.display_name ?? row.scope?.surface?.display_name;
  return [row.group || row.kind, scope].filter(Boolean).join(" ");
}

const rowBar = (row: UsageRow): UsageAlert["bar"] => (row.kind === "session" ? "session" : row.kind === "weekly_all" ? "weekly" : undefined);

export function fromUsageReport(profileId: ProfileId, report: SDKUsageReport): UsageReading {
  const rows = report.rate_limits?.limits;
  const pick = (kind: string): UsageWindow | undefined => {
    const row = rows?.find((r) => r.kind === kind);
    return row ? { percent: row.percent, resetsAt: row.resets_at ? Date.parse(row.resets_at) : undefined } : undefined;
  };

  // The server grades every meter itself. With rows to go by, the worst one graded warning or
  // critical is the alert, and none means there's nothing to warn about. Without rows (the
  // fetch failed), the report says nothing either way.
  let alert: UsageAlert | null | undefined;
  let overageInUse: boolean | undefined;
  if (rows?.length) {
    const worst = rows
      .filter((r) => SEVERITY_RANK[r.severity])
      .sort((a, b) => SEVERITY_RANK[b.severity]! - SEVERITY_RANK[a.severity]! || b.percent - a.percent)[0];
    alert = worst
      ? { level: "warning", label: rowLabel(worst), percent: worst.percent, resetsAt: worst.resets_at ? Date.parse(worst.resets_at) : undefined, bar: rowBar(worst) }
      : null;
    // Extra usage is only drawn on once a meter is used up.
    if (rows.every((r) => r.percent < 100)) overageInUse = false;
  }

  return {
    profileId,
    source: "probe",
    at: Date.now(),
    session: pick("session"),
    weekly: pick("weekly_all"),
    alert,
    overageInUse,
    extraUsageEnabled: report.rate_limits?.extra_usage?.is_enabled,
  };
}

// Not in the SDK's types as of 0.3.300, but sent on every event, including while `allowed`.
type UnifiedWindows = Partial<Record<"five_hour" | "seven_day", { utilization?: number; resetsAt?: number }>>;

const LIMIT_LABELS: Record<NonNullable<SDKRateLimitInfo["rateLimitType"]>, string> = {
  five_hour: "5-hour",
  seven_day: "weekly",
  seven_day_opus: "weekly Opus",
  seven_day_sonnet: "weekly Sonnet",
  seven_day_overage_included: "weekly",
  overage: "extra usage",
};

export function fromRateLimit(profileId: ProfileId, info: SDKRateLimitInfo): UsageReading {
  const windows = (info as { unifiedWindows?: UnifiedWindows }).unifiedWindows ?? {};
  const toWindow = (utilization?: number, resetsAtS?: number): UsageWindow | undefined =>
    typeof utilization === "number" ? { percent: utilization * 100, resetsAt: resetsAtS ? resetsAtS * 1000 : undefined } : undefined;

  let session = toWindow(windows.five_hour?.utilization, windows.five_hour?.resetsAt);
  let weekly = toWindow(windows.seven_day?.utilization, windows.seven_day?.resetsAt);
  // The documented field, when present, describes the window named by rateLimitType.
  if (info.rateLimitType === "five_hour") session ??= toWindow(info.utilization, info.resetsAt);
  if (info.rateLimitType === "seven_day") weekly ??= toWindow(info.utilization, info.resetsAt);

  // The status is about the limit rateLimitType names: say which, with its own figure.
  let alert: UsageAlert | null = null;
  if (info.status !== "allowed") {
    const type = info.rateLimitType;
    const bar = type === "five_hour" ? "session" : type === "seven_day" ? "weekly" : undefined;
    const own = bar === "session" ? session : bar === "weekly" ? weekly : toWindow(info.utilization, info.resetsAt);
    alert = {
      level: info.status === "rejected" ? "limit" : "warning",
      label: (type && LIMIT_LABELS[type]) ?? "usage",
      percent: own?.percent,
      resetsAt: info.resetsAt ? info.resetsAt * 1000 : own?.resetsAt,
      bar,
    };
  }

  return {
    profileId,
    source: "event",
    at: Date.now(),
    session,
    weekly,
    status: info.status,
    alert,
    overageInUse: !!(info.isUsingOverage || info.overageInUse),
  };
}
