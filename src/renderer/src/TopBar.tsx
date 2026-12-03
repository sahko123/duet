import { activeAlert } from "../../shared/helpers";
import type { ProfileStatusView, ProfileView, UsageView, UsageWindowView } from "../../shared/ipc";

const FIVE_HOURS = 5 * 3600_000;
const SEVEN_DAYS = 7 * 24 * 3600_000;

function countdown(resetsAt: number | undefined, now: number): string {
  if (!resetsAt) return "";
  const ms = Math.max(0, resetsAt - now);
  const h = Math.floor(ms / 3600_000);
  const m = Math.floor((ms % 3600_000) / 60_000);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  return h ? `${h}h ${m}m` : `${m}m`;
}

function Bar(props: { label: string; w?: UsageWindowView; length: number; thick: boolean; tone: string; now: number }) {
  const { w, length, now } = props;
  const pct = Math.min(100, w?.percent ?? 0);
  // Pace marker: the share of the window already elapsed. Fill past it means running out early.
  const pace = w?.resetsAt ? Math.min(100, Math.max(0, 100 - ((w.resetsAt - now) / length) * 100)) : undefined;
  const tone = (w?.percent ?? 0) >= 100 ? "red" : props.tone;
  return (
    <div className={`bar ${props.thick ? "thick" : "thin"}`} title={`${props.label}: ${w ? `${w.percent.toFixed(0)}% used` : "no reading yet"}`}>
      <div className="bar-track">
        <div className={`bar-fill tone-${tone}`} style={{ width: `${pct}%` }} />
        {pace !== undefined && <div className="bar-pace" style={{ left: `${pace}%` }} />}
      </div>
      <span className="bar-label">
        {w ? `${w.percent.toFixed(0)}%` : "–"} <span className="muted">{countdown(w?.resetsAt, now)}</span>
      </span>
    </div>
  );
}

export function AccountCard(props: { profile: ProfileView; status?: ProfileStatusView; usage?: UsageView; now: number }) {
  const { profile, status, usage, now } = props;
  // Only the bar the alert is about changes colour, and only while the alert still applies.
  const alert = activeAlert(usage, now);
  const toneFor = (bar: "session" | "weekly") => (alert?.bar !== bar ? "accent" : alert.level === "limit" ? "red" : "amber");
  const signedOut = status?.signedIn === false;
  return (
    <div className="account" style={{ "--accent": profile.accent } as React.CSSProperties}>
      <div className="account-head">
        <span className="dot" />
        <strong>{profile.label}</strong>
        <span className="muted account-email">
          {status?.signedIn === undefined ? "checking…" : signedOut ? "signed out" : `${status.email ?? ""} · ${status.plan ?? ""}`}
        </span>
        {(signedOut || status?.blocked) && (
          <button className="small" onClick={() => void window.duet.login(profile.id)}>
            Sign in
          </button>
        )}
      </div>
      <Bar label="5-hour session" w={usage?.session} length={FIVE_HOURS} thick tone={toneFor("session")} now={now} />
      <Bar label="Weekly" w={usage?.weekly} length={SEVEN_DAYS} thick={false} tone={toneFor("weekly")} now={now} />
    </div>
  );
}

export function TopBar(props: {
  appName: string;
  profiles: ProfileView[];
  status: Partial<Record<string, ProfileStatusView>>;
  usage: Partial<Record<string, UsageView>>;
  now: number;
  children?: React.ReactNode;
}) {
  return (
    <header className="topbar">
      <div className="brand">{props.appName}</div>
      {props.children}
      <div className="accounts">
        {props.profiles.map((p) => (
          <AccountCard key={p.id} profile={p} status={props.status[p.id]} usage={props.usage[p.id]} now={props.now} />
        ))}
      </div>
    </header>
  );
}
