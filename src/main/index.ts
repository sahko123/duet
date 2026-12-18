import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { app, BrowserWindow, dialog, Notification, session, shell } from "electron";
import { bundledClaudePath } from "../core/binary.js";
import { ProfileManager } from "../core/profileManager.js";
import { devProfilesPath, type ProfileId } from "../core/profiles.js";
import { SessionManager } from "../core/sessionManager.js";
import { EVENT_CHANNEL, type Defaults, type MainEvent, type ProfileView } from "../shared/ipc.js";
import { Accounts } from "./accounts.js";
import { Attachments } from "./attachments.js";
import { Artifacts, registerArtifactScheme } from "./artifacts.js";
import { ChatRegistry, type ChatRecord, type NotifyKind } from "./chats.js";
import { FolderColors } from "./folderColors.js";
import { createHandlers, registerIpc } from "./ipcHandlers.js";
import { Projects } from "./projects.js";
import { resetSmokeData, runSmoke, seedSmokeChat, smokeTarget } from "./smoke.js";
import { Store } from "./store.js";
import { Updater } from "./updater.js";

const APP_NAME = "Duet";
const here = fileURLToPath(new URL(".", import.meta.url));
const SELFTEST = process.env.DUET_SELFTEST === "1" && !app.isPackaged;

app.setName(APP_NAME);
app.setAppUserModelId("io.github.sahko123.duet"); // Windows notifications and taskbar grouping
// The self-test keeps its own open chats and prefs, apart from real ones.
if (SELFTEST) app.setPath("userData", join(app.getAppPath(), ".selftest", "data"));
// A smoke run (`--smoke=<results.json>`) uses a throwaway data folder for the same reason.
const SMOKE = smokeTarget();
if (SMOKE) {
  app.setPath("userData", join(tmpdir(), "duet-smoke-data"));
  resetSmokeData(app.getPath("userData"));
}
// The lock follows the data folder, so it's taken after the switches above: a self-test or
// smoke run can then work alongside the real app, while a second real instance hands over
// to the first (see "second-instance") and stops before starting anything.
if (!app.requestSingleInstanceLock()) app.exit(0);

/**
 * Dev: the project's profiles.local.json, else its profiles.json. Packaged: the user's own copy in the app's data folder,
 * seeded on first run from the template shipped next to the app, so it can be edited.
 */
function profilesPath(): string {
  if (!app.isPackaged) return fileURLToPath(devProfilesPath(app.getAppPath()));
  const mine = join(app.getPath("userData"), "profiles.json");
  if (!existsSync(mine)) {
    mkdirSync(app.getPath("userData"), { recursive: true });
    copyFileSync(join(process.resourcesPath, "profiles.json"), mine);
  }
  return mine;
}

/** A broken profiles.json (or data folder) says so in a dialog, instead of the app silently not starting. */
function loadProfilesOrQuit(): ProfileManager {
  let path = "profiles.json";
  try {
    path = profilesPath();
    return new ProfileManager(path);
  } catch (err) {
    dialog.showErrorBox(`${APP_NAME} can't start`, `${(err as Error).message}\n\nFix ${path} and start ${APP_NAME} again.`);
    process.exit(1);
  }
}

const profiles = loadProfilesOrQuit();
let win: BrowserWindow | undefined;

function emit(event: MainEvent): void {
  if (win && !win.isDestroyed()) win.webContents.send(EVENT_CHANNEL, event);
}

const accounts = new Accounts(profiles, emit);
const store = new Store(app.getPath("userData"));
// Tab colours per project folder. In the data folder like the rest, so updates keep them.
const folderColors = new FolderColors(join(app.getPath("userData"), "folder-colors.json"));
const updater = new Updater((version) => emit({ type: "updateReady", version }));
const sessions = new SessionManager(profiles, accounts.helpers, { allowBypass: store.prefs.settings.allowBypass });

function defaultsFor(id: ProfileId): Defaults {
  const base = profiles.get(id).defaults;
  return { ...(base as Defaults), ...store.prefs.profileDefaults[id] };
}

function profileViews(): ProfileView[] {
  return profiles.all().map((p) => ({ id: p.id, label: p.label, accent: p.accent, defaultCwd: p.defaultCwd, defaults: defaultsFor(p.id) }));
}

profiles.on("status", (s) => emit({ type: "profileStatus", status: accounts.statusView(s) }));
sessions.on("usage", accounts.applyUsage);

// ---- chats ------------------------------------------------------------------

/** Self-test only: what the checks stage needs to reach inside the main process. */
const testHooks = {
  notifications: [] as { chatId: string; kind: NotifyKind; click: () => void }[],
  /** Feed a synthetic SDK message to a live chat, as if Claude Code had sent it. */
  inject(chatId: string, msg: SDKMessage): boolean {
    const chat = chats.get(chatId)?.live;
    if (!chat) return false;
    (chat as unknown as { handle(m: SDKMessage): void }).handle(msg);
    chat.emit("message", msg);
    return true;
  },
  /** Anthropic's own logout for one profile's folder; the client still never touches tokens. */
  logout(id: ProfileId): Promise<void> {
    return new Promise((resolve, reject) =>
      execFile(bundledClaudePath(), ["auth", "logout"], { env: profiles.env(id), timeout: 30_000 }, (err) => (err ? reject(err) : resolve())),
    );
  },
  authStatus: (id: ProfileId) => profiles.authStatus(id),
  sleepChat(chatId: string): void {
    const rec = chats.get(chatId);
    if (rec) chats.sleep(rec);
  },
};

// Recent notifications not yet clicked or closed. Holding them stops them being garbage-collected,
// which on Windows would silently drop their click handler. Windows doesn't reliably say when one
// is dismissed into the Action Center, so only the latest few are kept.
const shownNotifications = new Set<Notification>();
const KEEP_NOTIFICATIONS = 20;

function notify(rec: ChatRecord, kind: NotifyKind): void {
  if (win?.isFocused() || !Notification.isSupported()) return;
  const label = profiles.get(rec.profileId).label;
  const body = kind === "needs_you" ? "Needs your answer" : kind === "done" ? "Finished" : "Stopped with an error";
  const n = new Notification({ title: `${label} · ${rec.title}`, body });
  shownNotifications.add(n);
  for (const old of shownNotifications) {
    if (shownNotifications.size <= KEEP_NOTIFICATIONS) break;
    shownNotifications.delete(old); // oldest first: a Set keeps insertion order
  }
  n.on("click", () => {
    shownNotifications.delete(n);
    if (win?.isMinimized()) win.restore();
    win?.show();
    win?.focus();
    emit({ type: "focusChat", chatId: rec.chatId });
  });
  n.on("close", () => shownNotifications.delete(n));
  n.show();
  if (SELFTEST) testHooks.notifications.push({ chatId: rec.chatId, kind, click: () => n.emit("click") });
}

// Files staged in composers, pasted data saved for them, and what the renderer may open.
const attachments = new Attachments(join(app.getPath("userData"), "attachments"));
// Artifact previews: their own scheme, registered before the app is ready.
registerArtifactScheme();
const artifacts = new Artifacts();

const chats = new ChatRegistry({
  profiles,
  sessions,
  store,
  emit,
  notify,
  defaults: defaultsFor,
  remember(id, patch) {
    store.prefs.profileDefaults[id] = { ...store.prefs.profileDefaults[id], ...patch };
    try {
      store.savePrefs();
    } catch (err) {
      console.warn("[prefs] couldn't save:", (err as Error).message);
    }
    emit({ type: "profiles", profiles: profileViews() });
  },
  settings: () => store.prefs.settings,
  folderColor: (home) => folderColors.shown(home, store.prefs.settings.autoFolderColors, () => chats.homes()),
  allowFile: (path) => attachments.allow(path),
});

const projects = new Projects({
  chats,
  profiles,
  chatsRoot: join(app.getPath("userData"), "chats"),
  profilesChanged: () => emit({ type: "profiles", profiles: profileViews() }),
  folderMoved: (from, to) => folderColors.moveFolder(from, to),
});

if (SMOKE) seedSmokeChat(app.getPath("userData"), profiles.all()[0]!.id);
chats.restore(store.loadChats());
// Cards saved before project names or tab colours existed get their project now (a name they had stays).
for (const r of chats.all()) {
  if (r.kind === "code" && (!r.project || !r.home)) void projects.of(r.cwd).then((p) => chats.setProject(r, { name: r.project ?? p.name, home: p.home }));
}

registerIpc(
  createHandlers({
    appName: APP_NAME,
    selftest: SELFTEST,
    appPath: app.getAppPath(),
    profiles,
    sessions,
    store,
    chats,
    accounts,
    projects,
    folderColors,
    attachments,
    artifacts,
    emit,
    window: () => win,
    profileViews,
    updateReady: () => updater.ready,
    installUpdate() {
      if (!updater.ready) return false;
      // Chats and Claude Code processes are closed first, as on any quit, so the installer
      // finds nothing of Duet's still running when it replaces the files.
      void quit().then(() => updater.install());
      return true;
    },
    checkForUpdates: () => updater.checkNow(),
  }),
  () => win,
);

// ---- window -----------------------------------------------------------------

function createWindow(): void {
  win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 760,
    minHeight: 520,
    title: APP_NAME,
    backgroundColor: "#16171b",
    autoHideMenuBar: true,
    // The packaged exe carries the icon itself; in dev, point the window at it.
    icon: app.isPackaged ? undefined : join(app.getAppPath(), "build", "icon.png"),
    show: !SMOKE,
    webPreferences: {
      preload: join(here, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: true,
    },
  });

  // The renderer only ever shows our own page; links go to the default browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (url !== win?.webContents.getURL()) e.preventDefault();
  });

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(join(here, "../renderer/index.html"));
  win.on("closed", () => (win = undefined));
}

app.on("second-instance", () => {
  if (win?.isMinimized()) win.restore();
  win?.focus();
});

app.whenReady().then(() => {
  // No camera, microphone, notifications-by-page or other web permissions for the renderer.
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, callback) => callback(false));
  artifacts.serve();
  createWindow();
  for (const p of profiles.all()) void accounts.start(p.id);
  if (!SMOKE && !SELFTEST) updater.start();
  if (SMOKE) void runSmoke(SMOKE, { profiles, chats, ready: accounts.allReady(), window: () => win });
  if (SELFTEST) {
    win!.webContents.once("did-finish-load", () => void import("./selftest.js").then((m) => m.runSelfTest(win!, testHooks)));
  }
});

// Saves and closes the chats and stops the accounts' processes, once, before the app exits.
let shutdown: Promise<void> | undefined;
function quit(): Promise<void> {
  shutdown ??= (async () => {
    try {
      chats.shutdown();
    } catch (err) {
      console.error("[quit] shutting chats down:", err);
    }
    folderColors.flush();
    await accounts.stopAll().catch((err) => console.error("[quit] stopping accounts:", err));
  })();
  return shutdown;
}

let quitting = false;
app.on("before-quit", (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  void quit().finally(() => app.quit());
});

app.on("window-all-closed", () => app.quit());
