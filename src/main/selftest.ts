// Dev-only UI drive-through, run with DUET_SELFTEST=1. Clicks through the real renderer
// like a user would, on both accounts, in scratch folders, and saves screenshots to
// .selftest/results/. Stage 1 runs a session and quits; DUET_SELFTEST_STAGE=2 relaunches
// and checks the chats came back and resume. DUET_SELFTEST_STAGE=exit runs an
// end-to-end task: a real coding change on the second account, in a new git worktree of the
// Django repo named by DUET_EXIT_REPO (with a venv in its venv folder), with a model and mode
// switch along the way. The second account is the last profile in profiles(.local).json.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { app, clipboard, nativeImage, type BrowserWindow } from "electron";
import { solidPng, textPdf, wordDocx } from "./testFiles.js";
import { EVENT_CHANNEL } from "../shared/ipc.js";
import { claimOf } from "./fileOwner.js";
import { TurnFiles } from "./turnFiles.js";
import { devProfilesPath, loadProfiles } from "../core/profiles.js";

const EXIT_REPO = process.env.DUET_EXIT_REPO ?? "";
// The worktree has no venv of its own (it's untracked), so tests run on the main checkout's.
const EXIT_PYTHON = join(EXIT_REPO, "venv", "Scripts", "python.exe").replaceAll("\\", "/");
const PROFILES = loadProfiles(devProfilesPath(app.getAppPath()));
const WORK = PROFILES.at(-1)!.id;

export interface TestHooks {
  notifications: { chatId: string; kind: string; click: () => void }[];
  inject(chatId: string, msg: SDKMessage): boolean;
  logout?(profileId: string): Promise<void>;
  authStatus?(profileId: string): Promise<{ loggedIn: boolean }>;
  sleepChat?(chatId: string): void;
}

export async function runSelfTest(win: BrowserWindow, hooks: TestHooks): Promise<void> {
  const stageEnv = process.env.DUET_SELFTEST_STAGE;
  const stage = stageEnv === "exit" || stageEnv === "checks" || stageEnv === "logout" || stageEnv === "chats" || stageEnv === "thinking" || stageEnv === "newchat" || stageEnv === "input" || stageEnv === "files" || stageEnv === "render" || stageEnv === "rewind" || stageEnv === "activity" || stageEnv === "search" || stageEnv === "mcp" || stageEnv === "artifacts" || stageEnv === "split" || stageEnv === "images" || stageEnv === "move" || stageEnv === "colours" || stageEnv === "updates" ? stageEnv : stageEnv === "2" ? 2 : 1;
  const out = join(app.getAppPath(), ".selftest", "results");
  mkdirSync(out, { recursive: true });
  const log: string[] = [];
  const say = (s: string) => {
    log.push(s);
    console.log(`[selftest ${stage}] ${s}`);
  };
  const js = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // capturePage can throw from the GPU compositor on Windows; retry, and never fail the run on it.
  win.webContents.on("console-message", (e) => {
    if (e.level === "error") say(`renderer error: ${e.message}`);
  });
  const shot = async (name: string) => {
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        win.show();
        win.focus();
        await sleep(250 * attempt);
        const img = await win.webContents.capturePage(undefined, { stayHidden: false, stayAwake: true });
        writeFileSync(join(out, `${stage}-${name}.png`), img.toPNG());
        return;
      } catch (err) {
        if (attempt === 4) say(`screenshot ${name} failed: ${(err as Error).message}`);
      }
    }
  };
  const waitFor = async (what: string, code: string, timeoutMs = 120_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await js<boolean>(code)) return say(`ok: ${what} (${Date.now() - start} ms)`);
      await sleep(300);
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  const check = async (what: string, code: string) => {
    if (!(await js<boolean>(code))) throw new Error(`check failed: ${what}`);
    say(`ok: ${what}`);
  };
  const click = (elementJs: string) => js(`(${elementJs}).click()`);
  // Types into the composer the way React sees real input.
  const type = (text: string) =>
    js(`(() => {
      const ta = document.querySelector('.composer textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, ${JSON.stringify(text)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
  const sendText = async (text: string) => {
    await type(text);
    await sleep(80);
    await click(`document.querySelector('.composer .send')`);
  };
  const choose = (title: string, value: string) =>
    js(`(() => {
      const s = document.querySelector('.controls select[title^="${title}"]');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${JSON.stringify(value)});
      s.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  const selectValue = (title: string) => `document.querySelector('.controls select[title^="${title}"]')?.value`;
  const activeState = `[...document.querySelectorAll('.chat-head .state')].pop()?.textContent`;
  // A turn is over when its result line appears and the chat settles; counting result lines
  // avoids mistaking the previous turn's "done" for this one's.
  const results = `document.querySelectorAll('.messages .result').length`;
  const turnDone = async (what: string, timeoutMs?: number) => {
    const before = await js<number>(results);
    return (n: number = before + 1) => waitFor(what, `${results} >= ${n} && ${activeState} === 'done'`, timeoutMs);
  };
  const send = async (text: string, what: string) => {
    const wait = await turnDone(what);
    await sendText(text);
    await wait();
  };
  const tabs = `document.querySelectorAll('.tab')`;
  const view = (name: "Tabs" | "Overview") => click(`[...document.querySelectorAll('.view-toggle button')].find(b => b.textContent.startsWith('${name}'))`);
  // Profiles are driven by id; their display labels (which the user can rename) are looked up.
  let labels: Record<string, string> | undefined;
  const labelOf = async (id: string) =>
    (labels ??= Object.fromEntries((await js<{ profiles: { id: string; label: string }[] }>(`window.duet.getState()`)).profiles.map((p) => [p.id, p.label])))[id]!;
  // New chats start from the per-account menu in the tab bar.
  const newFromMenu = async (id: string, kind: "code" | "chat") => {
    await click(`document.querySelector('.new-chat[data-profile="${id}"] > button')`);
    await click(`document.querySelector('.new-chat-menu[data-profile="${id}"] [data-kind="${kind}"]')`);
  };
  const newProject = (id: string) => newFromMenu(id, "code");
  const newPlainChat = (id: string) => newFromMenu(id, "chat");
  const closeAll = async () => {
    await view("Tabs");
    while (await js<number>(`${tabs}.length`)) {
      await click(`document.querySelector('.tab .tab-close')`);
      await sleep(300);
    }
  };

  const pendingTitle = `document.querySelector('.messages .permission:not(.resolved) .permission-title')?.textContent ?? ''`;
  const pendingSummary = `document.querySelector('.messages .permission:not(.resolved) .permission-summary')?.textContent ?? ''`;
  const lastAssistant = `[...document.querySelectorAll('.msg.assistant')].pop()?.textContent ?? ''`;

  /**
   * Waits for the turn to end, answering permission cards on the way: only the test
   * command is allowed; anything else is denied and logged. ExitPlanMode stops the turn,
   * since the plan is then on screen and the next step switches mode by hand.
   */
  const driveTurn = async (what: string, before: number, timeoutMs = 15 * 60_000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const state = await js<string>(activeState);
      if (state === "needs you") {
        const title = await js<string>(pendingTitle);
        const summary = await js<string>(pendingSummary);
        if (/ExitPlanMode|plan/i.test(title) && !/manage\.py/.test(summary)) {
          say(`plan ready (${title}); stopping the turn to switch mode`);
          await click(`[...document.querySelectorAll('.composer button')].find(b => b.textContent === 'Stop')`);
        } else if (/manage\.py test/.test(summary)) {
          say(`allow: ${summary.slice(0, 160)}`);
          await click(`document.querySelector('.messages .permission:not(.resolved) button.primary')`);
        } else {
          say(`deny: ${title} ${summary.slice(0, 160)}`);
          await click(`[...document.querySelectorAll('.messages .permission:not(.resolved) button')].find(b => b.textContent === 'Deny' || b.textContent === 'Skip')`);
        }
        await sleep(1500);
        continue;
      }
      if ((await js<number>(results)) > before && state === "done") return say(`ok: ${what} (${Math.round((Date.now() - start) / 1000)} s)`);
      await sleep(1000);
    }
    throw new Error(`timed out: ${what}`);
  };

  async function runExitTask() {
    if (!EXIT_REPO) throw new Error("set DUET_EXIT_REPO to the Django repo the exit task works on");
    await closeAll();
    const opened = await js<{ chat?: { chatId: string; cwd: string }; error?: string }>(
      `window.duet.openChat(${JSON.stringify(WORK)}, { cwd: ${JSON.stringify(EXIT_REPO)}, onConflict: 'worktree' })`,
    );
    if (!opened?.chat) throw new Error(`could not open the worktree chat: ${opened?.error}`);
    say(`worktree chat in ${opened.chat.cwd}`);
    await waitFor("worktree tab shows", `${tabs}.length === 1`, 10_000);
    await click(`${tabs}[0]`);
    await waitFor("model list loaded", `document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);

    // 1. Plan on Opus, in plan mode.
    await choose("Model", "opus");
    await choose("Effort", "high");
    await choose("Permission", "plan");
    await waitFor("opus / high / plan selected", `${selectValue("Model")} === 'opus' && ${selectValue("Permission")} === 'plan'`, 10_000);
    let before = await js<number>(results);
    await sendText(
      "Read core/middleware.py and core/tests.py. Plan a new DomainRedirectMiddlewareTests class for core/tests.py " +
        "that covers its canonical-domain redirects: each alternate domain redirects permanently (301) to the canonical one " +
        "with the path and query string kept, a port in the Host header is ignored, and the canonical domain itself is " +
        "served normally. Keep the plan short.",
    );
    await driveTurn("plan written", before);
    await shot("exit-plan");

    // 2. Switch model and mode mid-session, then implement.
    await choose("Model", "sonnet");
    await choose("Permission", "acceptEdits");
    await waitFor("switched to sonnet / accept edits", `${selectValue("Model")} === 'sonnet' && ${selectValue("Permission")} === 'acceptEdits'`, 10_000);
    before = await js<number>(results);
    await sendText(
      "Implement that plan in core/tests.py. Don't change any other file. Then run the whole suite with exactly this command " +
        `from the repo root: ${EXIT_PYTHON} manage.py test core  — and fix the new tests if any fail. ` +
        "Finish with the test count and a two-sentence summary.",
    );
    await driveTurn("tests written and run", before);
    say(`final reply: ${(await js<string>(lastAssistant)).slice(-600).replace(/\s+/g, " ")}`);
    await shot("exit-done");
    say("PASS exit task");
  }

  /** Guardrail checks that need the running app. */
  async function runChecks() {
    const metrics: Record<string, unknown> = {};
    type Snap = {
      chats: { chatId: string; profileId: string; title: string }[];
      models: Record<string, unknown[] | undefined>;
      status: { profileId: string; blocked?: string; signedIn?: boolean }[];
      profiles: { id: string; defaults: { permissionMode: string } }[];
    };
    const state = () => js<Snap>(`window.duet.getState()`);
    const firstPermission = `document.querySelector('.messages .permission:not(.resolved) button.primary')`;
    const denyPermission = `[...document.querySelectorAll('.messages .permission:not(.resolved) button')].find(b => b.textContent === 'Deny' || b.textContent === 'Skip')`;

    // ---- Stray API key: the run is launched with ANTHROPIC_API_KEY set; both accounts must still verify ----
    say(`ANTHROPIC_API_KEY in the app's own environment: ${process.env.ANTHROPIC_API_KEY ? "set (dummy)" : "not set"}`);
    const st0 = await state();
    if (st0.status.some((x) => x.blocked || !x.signedIn)) throw new Error(`an account is blocked: ${JSON.stringify(st0.status)}`);
    say("ok: both accounts verified on the subscription despite the stray key");

    // ---- Renderer isolation ----
    await check("renderer has no Node globals", `typeof require === 'undefined' && typeof process === 'undefined' && typeof module === 'undefined' && typeof Buffer === 'undefined'`);
    await check("bridge exposes only the typed API", `Object.keys(window.duet).every(k => typeof window.duet[k] === 'function') && !('ipcRenderer' in window) && !('electron' in window)`);
    const snapshot = JSON.stringify(await state()).toLowerCase();
    for (const needle of [...PROFILES.map((p) => basename(p.configDir).toLowerCase()), "claude_config_dir", "anthropic_", "credentials", "oauth"]) {
      if (snapshot.includes(needle)) throw new Error(`renderer state contains ${needle}`);
    }
    say("ok: no config paths, env names or credential fields in the renderer's state");

    // ---- Pickers filled before any chat ----
    await closeAll();
    const st1 = await state();
    if (st1.chats.length || !(st1.models.personal?.length && st1.models[WORK]?.length)) throw new Error("models missing before any chat");
    say(`ok: pickers filled before any chat (${st1.models.personal!.length} / ${st1.models[WORK]!.length} models)`);
    await js(`window.duet.setSettings({ maxLiveChats: 10, idleCloseMinutes: 30, allowBypass: false })`);

    // ---- New session starts in the profile's chosen mode; context meter ----
    const personalDefault = st1.profiles.find((p) => p.id === "personal")!.defaults.permissionMode;
    await newProject("personal");
    await waitFor("personal chat open", `${tabs}.length === 1 && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
    await choose("Model", "haiku");
    await send("Reply with exactly one word: ready", "first turn done");
    const mode = await js<string>(selectValue("Permission"));
    if (mode !== personalDefault || mode === "auto") throw new Error(`started in ${mode}, profile default ${personalDefault}`);
    say(`ok: started in the profile's mode (${mode}), as reported by Claude Code's init message`);
    await waitFor("context meter shows after the turn", `!!document.querySelector('.ctx')`, 15_000);
    say(`context meter: ${await js<string>(`document.querySelector('.ctx').textContent`)} (${await js<string>(`document.querySelector('.ctx').title`)})`);
    const personalId = (await state()).chats[0]!.chatId;

    // ---- Rate-limit events: warning banner, hard stop, overage pause ----
    const hour = Math.floor(Date.now() / 1000) + 3600;
    const rate = (info: Record<string, unknown>) =>
      hooks.inject(personalId, { type: "rate_limit_event", rate_limit_info: info, uuid: crypto.randomUUID(), session_id: "selftest" } as unknown as SDKMessage);
    rate({ status: "allowed_warning", rateLimitType: "five_hour", resetsAt: hour, unifiedWindows: { five_hour: { utilization: 0.86, resetsAt: hour } } });
    await waitFor("amber banner on a usage warning", `!!document.querySelector('.banner.amber[data-profile="personal"]')`, 5_000);
    await shot("checks-warning");
    rate({ status: "rejected", rateLimitType: "five_hour", resetsAt: hour, unifiedWindows: { five_hour: { utilization: 1, resetsAt: hour } } });
    await waitFor(
      "red banner, stop notice and error state on rejected",
      `!!document.querySelector('.banner.red[data-profile="personal"]') && [...document.querySelectorAll('.notice.error')].some(n => n.textContent.includes('Usage limit reached')) && ${activeState} === 'error'`,
      5_000,
    );
    await type("this should be blocked");
    await click(`document.querySelector('.composer .send')`);
    await waitFor("sending is blocked until the reset", `document.querySelector('.composer-error')?.textContent.includes('usage limit reached') ?? false`, 5_000);
    await shot("checks-rejected");
    rate({ status: "allowed", rateLimitType: "five_hour", resetsAt: hour, isUsingOverage: true, unifiedWindows: { five_hour: { utilization: 1, resetsAt: hour } } });
    await waitFor("overage pauses the chat with a notice", `[...document.querySelectorAll('.notice.error')].some(n => n.textContent.startsWith('Paused'))`, 5_000);
    rate({ status: "allowed", rateLimitType: "five_hour", resetsAt: hour, isUsingOverage: false, unifiedWindows: { five_hour: { utilization: 0.2, resetsAt: hour } } });
    await waitFor("banners clear once the limit lifts", `!document.querySelector('.banner[data-profile="personal"]')`, 5_000);
    await type("");

    // ---- Background task keeps the card working after the reply ----
    await newProject(WORK);
    await waitFor("work chat open", `${tabs}.length === 2 && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
    await choose("Model", "haiku");
    await choose("Permission", "default"); // the profile may remember another mode
    await waitFor("work chat asks each time", `${selectValue("Permission")} === 'default'`, 5_000);
    const workId = (await state()).chats.find((c) => c.profileId === WORK)!.chatId;
    let before = await js<number>(results);
    await sendText("Run the Bash command `sleep 25` with run_in_background set to true. Do not wait for it or check on it: as soon as it has started, reply with exactly the word started.");
    const seen: string[] = [];
    let workingAfterReply = false;
    for (let i = 0; i < 90; i++) {
      const s = await js<string>(activeState);
      if (s === "needs you") {
        const summary = await js<string>(pendingSummary);
        await click(/sleep 25/.test(summary) ? firstPermission : denyPermission);
      }
      const replied = (await js<number>(results)) > before;
      const label = `${s}${replied ? " (after reply)" : ""}`;
      if (seen[seen.length - 1] !== label) seen.push(label);
      if (replied && s === "working") workingAfterReply = true;
      if (replied && s === "done" && i > 5) break;
      await sleep(1000);
    }
    metrics.backgroundTaskStates = seen;
    say(`background task states: ${seen.join(" -> ")}`);
    say(workingAfterReply ? "ok: card stayed working after the reply while the background task ran" : "NOTE: card did not stay working after the reply");

    // ---- Notifications while the window is in the background ----
    win.minimize();
    await sleep(800);
    before = await js<number>(results);
    const notesBefore = hooks.notifications.length;
    await js(`window.duet.send(${JSON.stringify(workId)}, "Use the Write tool to create notify-me.txt containing: hi. Then reply 'written'.")`);
    const t0 = Date.now();
    while (Date.now() - t0 < 60_000 && !hooks.notifications.slice(notesBefore).some((n) => n.kind === "needs_you")) await sleep(500);
    const note = hooks.notifications.slice(notesBefore).find((n) => n.kind === "needs_you");
    if (!note) throw new Error("no Windows notification for a chat that needs you in the background");
    say("ok: Windows notification shown for 'needs you' while minimised");
    await click(`${tabs}[0]`); // look at the other chat, so the click has to switch
    const workTitle = (await state()).chats.find((c) => c.chatId === workId)!.title;
    note.click();
    await sleep(800);
    say(win.isMinimized() ? "NOTE: window still minimised after the notification click" : "ok: notification click restored the window");
    await waitFor("clicking the notification opens that chat", `document.querySelector('.tab.active .tab-title')?.textContent === ${JSON.stringify(workTitle)}`, 5_000);
    await click(firstPermission);
    await waitFor("that chat finishes", `${results} > ${before} && ${activeState} === 'done'`);

    // ---- Ten streaming chats in the overview ----
    const extra: string[] = [];
    for (let i = 0; i < 8; i++) {
      const profileId = i % 2 ? WORK : "personal";
      const r = await js<{ chat?: { chatId: string } }>(`window.duet.openChat('${profileId}', { onConflict: 'proceed' })`);
      if (!r?.chat) throw new Error("could not open a chat for the load test");
      extra.push(r.chat.chatId);
      await js(`window.duet.setModel(${JSON.stringify(r.chat.chatId)}, 'haiku')`);
    }
    const all = [personalId, workId, ...extra];
    await view("Overview");
    for (const id of all) await js(`window.duet.send(${JSON.stringify(id)}, 'Count from 1 to 250, one number per line, nothing else.')`);
    await waitFor("ten cards streaming", `document.querySelectorAll('.card.state-working').length >= 8`, 60_000);
    const perf = await js<{ fps: number; minFps: number; longTasks: number; worstLongTaskMs: number }>(`new Promise((resolve) => {
      const frames = []; const long = []; let last = performance.now(); const start = last;
      const obs = new PerformanceObserver((l) => l.getEntries().forEach((e) => long.push(e.duration)));
      try { obs.observe({ entryTypes: ['longtask'] }); } catch (e) {}
      const tick = (t) => {
        frames.push(t - last); last = t;
        if (t - start < 8000) return requestAnimationFrame(tick);
        obs.disconnect();
        const secs = []; let acc = 0, n = 0;
        for (const d of frames) { acc += d; n++; if (acc >= 1000) { secs.push((n * 1000) / acc); acc = 0; n = 0; } }
        resolve({ fps: Math.round(frames.length / 8), minFps: Math.round(Math.min(...secs)), longTasks: long.length, worstLongTaskMs: Math.round(Math.max(0, ...long)) });
      };
      requestAnimationFrame(tick);
    })`);
    metrics.tenChats = perf;
    await shot("checks-ten-chats");
    say(`ten streaming chats: ${perf.fps} fps average, ${perf.minFps} fps worst second, ${perf.longTasks} long tasks (worst ${perf.worstLongTaskMs} ms)`);
    if (perf.minFps < 30) throw new Error("overview not smooth with ten streaming chats");
    say("ok: ten streaming chats stay smooth");
    await waitFor("all ten finish", `document.querySelectorAll('.card.state-done').length === 10`, 180_000);
    for (const id of extra) await js(`window.duet.closeChat(${JSON.stringify(id)})`);

    // ---- Idle chats sleep after the set time and resume when opened ----
    await js(`window.duet.setSettings({ idleCloseMinutes: 1 })`);
    await view("Tabs");
    await waitFor("idle chats put to sleep after 1 minute", `[...document.querySelectorAll('.tab')].every(t => t.classList.contains('asleep'))`, 200_000);
    await click(`${tabs}[0]`);
    await waitFor("opened chat wakes up", `!${tabs}[0].classList.contains('asleep')`, 15_000);
    await send("Reply with exactly one word: awake", "woken chat answers");
    await js(`window.duet.setSettings({ idleCloseMinutes: 30, maxLiveChats: 6 })`);

    writeFileSync(join(out, "checks-metrics.json"), JSON.stringify(metrics, null, 2));
    await closeAll();
    say("PASS checks");
  }

  /**
   * Logout and expiry, on the Personal profile: Anthropic's logout runs on Personal's folder,
   * Work must keep working, Personal must show as signed out on the top bar and its cards,
   * and the Sign in button (completed by a person) must bring it back.
   */
  async function runLogout() {
    const status = async () => {
      const s = await js<{ status: { profileId: string; signedIn?: boolean; email?: string }[] }>(`window.duet.getState()`);
      return Object.fromEntries(s.status.map((x) => [x.profileId, x]));
    };
    const chatIdFor = async (profileId: string) =>
      (await js<{ chats: { chatId: string; profileId: string }[] }>(`window.duet.getState()`)).chats.find((c) => c.profileId === profileId)!.chatId;
    const openTab = async (id: string) => {
      const label = await labelOf(id);
      await click(`[...document.querySelectorAll('.tab')].find(t => t.title.startsWith('${label}'))`);
      await waitFor(`${label} tab active`, `document.querySelector('.chat-head')?.textContent.includes('${label}')`, 10_000);
    };
    const lastNotice = `[...document.querySelectorAll('.messages .notice, .messages .result')].pop()?.textContent ?? ''`;

    await closeAll();
    await js(`window.duet.setSettings({ maxLiveChats: 6, idleCloseMinutes: 30 })`);
    for (const id of ["personal", WORK]) {
      const label = await labelOf(id);
      await newProject(id);
      await waitFor(`${label} chat open`, `document.querySelector('.chat-head')?.textContent.includes('${label}') && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
      await choose("Model", "haiku");
      await choose("Permission", "default");
      await send("Reply with exactly one word: before", `${label} answers before the logout`);
    }
    const personalId = await chatIdFor("personal");

    // ---- Log out Personal only ----
    await hooks.logout!("personal");
    const after = { personal: await hooks.authStatus!("personal"), work: await hooks.authStatus!(WORK) };
    say(`auth status after logout: Personal loggedIn=${after.personal.loggedIn}, Work loggedIn=${after.work.loggedIn}`);
    if (after.personal.loggedIn) throw new Error("Personal is still logged in after logout");
    if (!after.work.loggedIn) throw new Error("logging out Personal also logged out Work");
    say("ok: logging out Personal left Work signed in");

    await openTab(WORK);
    await send("Reply with exactly one word: still-here", "Work keeps working after Personal's logout");

    // ---- The live Personal process: does it notice? ----
    await openTab("personal");
    const beforeLive = await js<number>(results);
    await sendText("Reply with exactly one word: live");
    await waitFor("live Personal process answers or fails", `${results} > ${beforeLive} || [...document.querySelectorAll('.notice.error')].length > 0`, 60_000);
    say(`live Personal process after logout: "${(await js<string>(lastNotice)).slice(0, 160)}"`);

    // ---- A fresh Personal process has no login: it must fail as expired ----
    hooks.sleepChat!(personalId);
    await waitFor("Personal chat asleep", `document.querySelector('.tab.active')?.classList.contains('asleep')`, 10_000);
    await sendText("Reply with exactly one word: fresh");
    await waitFor(
      "Personal shows as signed out on the top bar, tab and card",
      `[...document.querySelectorAll('.account')].find(a => a.textContent.includes('${await labelOf("personal")}'))?.textContent.includes('signed out') && !!document.querySelector('.tab.signed-out')`,
      90_000,
    );
    say(`chat said: "${(await js<string>(lastNotice)).slice(0, 160)}"`);
    await view("Overview");
    await waitFor("overview card shows the Sign in prompt", `!!document.querySelector('.card-signed-out button')`, 5_000);
    await shot("logout-signed-out");
    const st = await status();
    if (st[WORK]?.signedIn !== true) throw new Error("Work marked signed out too");
    say("ok: only Personal is marked signed out");

    // ---- Sign in again through Anthropic's own login, completed by a person ----
    say(`ACTION NEEDED: a login window is opening for Personal. Sign in as ${PROFILES.find((p) => p.id === "personal")?.expectEmail}, then press a key in that window to close it.`);
    await click(`document.querySelector('.card-signed-out button')`);
    await waitFor(
      "Personal signed back in (top bar shows the email again)",
      `(() => { const a = [...document.querySelectorAll('.account')].find(a => a.textContent.includes('${await labelOf("personal")}')); return !!a && a.textContent.includes('@') && !a.textContent.includes('signed out'); })()`,
      10 * 60_000,
    );
    await waitFor("signed-out marks cleared", `!document.querySelector('.card-signed-out') && !document.querySelector('.tab.signed-out')`, 10_000);
    await view("Tabs");
    await openTab("personal");
    await send("Reply with exactly one word: restored", "Personal chat works again after signing in");
    await shot("logout-restored");
    await closeAll();
    say("PASS logout");
  }

  /** Plain chats with no project, and grouping chats and history by project. */
  async function runChats() {
    await closeAll();
    await js(`window.duet.setSettings({ maxLiveChats: 6, idleCloseMinutes: 30 })`);

    // ---- A plain chat: no folder, no file or shell tools ----
    await newPlainChat("personal");
    await waitFor("plain chat open", `document.querySelector('.chat-head .head-project')?.textContent === 'Chat' && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
    await check("no permission-mode picker in a plain chat", `!document.querySelector('.controls select[title^="Permission"]')`);
    await check("composer says chat, web only", `document.querySelector('.composer .cwd')?.textContent === 'Chat · web only'`);
    await choose("Model", "haiku");
    await send(
      "In one sentence: what is the boiling point of water at sea level in Celsius? Then, if you can, list the files in your current folder; if you can't, just say so.",
      "plain chat answers",
    );
    const tools = await js<string[]>(`[...document.querySelectorAll('.messages .tool-name')].map(t => t.textContent)`);
    if (tools.some((t) => !["WebSearch", "WebFetch"].includes(t))) throw new Error(`plain chat used ${tools.join(", ")}`);
    say(`ok: plain chat used no file or shell tools (tools seen: ${tools.join(", ") || "none"})`);
    say(`reply: ${(await js<string>(`[...document.querySelectorAll('.msg.assistant')].pop()?.textContent ?? ''`)).slice(0, 200)}`);
    await shot("chats-plain");

    // ---- A project chat shows its project ----
    await newProject(WORK);
    await waitFor("project chat open", `document.querySelector('.chat-head')?.textContent.includes('${await labelOf(WORK)}') && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
    await choose("Model", "haiku");
    await send("Reply with exactly one word: project", "project chat answers");
    const project = await js<string>(`document.querySelector('.tab.active .tab-project')?.textContent ?? ''`);
    if (!project) throw new Error("project chat tab shows no project name");
    say(`ok: project chat tab shows its project (${project})`);
    await check("plain chat tab shows no project chip", `[...document.querySelectorAll('.tab')].filter(t => !t.querySelector('.tab-project')).length === 1`);

    // ---- The new-chat menu sits above everything, and the tab strip never scrolls vertically ----
    for (const id of [WORK, "personal"]) {
      await click(`document.querySelector('.new-chat[data-profile="${id}"] > button')`);
      await waitFor(`${id} menu open`, `!!document.querySelector('.new-chat-menu[data-profile="${id}"]')`, 5_000);
      await check(
        `${id} menu is not clipped or covered`,
        `(() => {
          const strip = document.querySelector('.tabs');
          if (strip.scrollHeight > strip.clientHeight) return false;
          return [...document.querySelectorAll('.new-chat-menu [data-kind]')].every((b) => {
            const r = b.getBoundingClientRect();
            if (r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) return false;
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return !!hit && b.contains(hit);
          });
        })()`,
      );
      if (id === WORK) await shot("new-chat-menu");
      // A chat following its streaming output scrolls the transcript; that must not close the menu.
      await js(`(document.querySelectorAll('.messages').forEach((m) => m.dispatchEvent(new Event('scroll'))), true)`);
      await sleep(150);
      await check(`${id} menu stays open while a chat scrolls`, `!!document.querySelector('.new-chat-menu[data-profile="${id}"]')`);
      await js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);
      await waitFor(`${id} menu closes on Escape`, `!document.querySelector('.new-chat-menu')`, 5_000);
    }

    // ---- Overview grouping ----
    await view("Overview");
    const chooseGroup = (v: string) =>
      js(`(() => { const s = document.querySelector('.group-by select'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '${v}'); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await chooseGroup("project");
    await waitFor("overview grouped by project: Chats first", `(() => { const g = [...document.querySelectorAll('.group')].map(x => x.dataset.group); return g[0] === 'Chats' && g.includes(${JSON.stringify(project)}); })()`, 5_000);
    await shot("chats-overview-project");
    await chooseGroup("account");
    const byAccount = [await labelOf(WORK), await labelOf("personal")].sort().join();
    await waitFor("overview grouped by account", `(() => { const g = [...document.querySelectorAll('.group')].map(x => x.dataset.group).sort().join(); return g === ${JSON.stringify(byAccount)}; })()`, 5_000);
    await chooseGroup("none");
    await waitFor("overview ungrouped", `document.querySelectorAll('.group').length === 0 && document.querySelectorAll('.card:not(.new-card)').length === 2`, 5_000);
    await chooseGroup("project");
    await view("Tabs");

    // ---- History grouped by project, and a plain chat reopened from it ----
    const historyButton = `[...document.querySelectorAll('.topbar > button')].find(b => b.textContent === 'History')`;
    await click(`[...document.querySelectorAll('.tab')].find(t => !t.querySelector('.tab-project')).querySelector('.tab-close')`);
    await waitFor("plain chat tab closed", `${tabs}.length === 1`, 5_000);
    await click(historyButton);
    await click(`[...document.querySelectorAll('.history-mode button')].find(b => b.textContent === 'By project')`);
    await waitFor(
      "history groups: Personal has Chats, Work has the project",
      `!!document.querySelector('.history-group[data-profile="personal"] .history-project[data-group="Chats"] .history-item') && !!document.querySelector('.history-group[data-profile="${WORK}"] .history-project[data-group=${JSON.stringify(project)}] .history-item')`,
      20_000,
    );
    await shot("chats-history");
    await click(`document.querySelector('.history-group[data-profile="personal"] .history-project[data-group="Chats"] .history-item')`);
    await waitFor("plain chat reopens from history as a chat", `document.querySelector('.chat-head .head-project')?.textContent === 'Chat' && document.querySelectorAll('.messages .msg').length >= 2`, 30_000);
    await check("reopened chat still has no permission picker", `!document.querySelector('.controls select[title^="Permission"]')`);
    await click(`[...document.querySelectorAll('.history-mode button')].find(b => b.textContent === 'Recent')`);
    await waitFor("recent mode lists rows with their group", `[...document.querySelectorAll('.history-group[data-profile="personal"] .history-item .small-text')].some(e => e.textContent.includes('Chats'))`, 5_000);
    await click(`[...document.querySelectorAll('.history-mode button')].find(b => b.textContent === 'By project')`);
    await click(historyButton);
    await closeAll();
    say("PASS chats");
  }

  /** The live activity line and streamed thinking summaries, during a turn that thinks and runs a tool. */
  async function runThinking() {
    await closeAll();
    await newProject(WORK);
    await waitFor("project chat open", `document.querySelector('.chat-head')?.textContent.includes('${await labelOf(WORK)}') && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
    await choose("Model", "opus");
    await choose("Effort", "medium");
    await choose("Permission", "default");
    const before = await js<number>(results);
    const sentAt = Date.now();
    await sendText(
      "Think it through before answering: a bat and a ball cost $1.10 together and the bat costs $1.00 more than the ball; why do people often say 10 cents? " +
        "After that, run the Bash command `sleep 4` (no background), then give the answer in two sentences.",
    );

    // Sample what the chat shows until the turn ends, answering the one expected permission card.
    const seen: string[] = [];
    let firstActivityMs: number | undefined;
    let firstOutputMs: number | undefined;
    let sawLiveThinking = false;
    let shotLive = false;
    while (Date.now() - sentAt < 180_000) {
      const snap = await js<{ activity: string | null; live: boolean; output: boolean; state: string; summary: string }>(`({
        activity: document.querySelector('.activity .activity-text')?.textContent ?? null,
        live: !!document.querySelector('.thinking.live'),
        output: [...document.querySelectorAll('.msg.assistant .md')].some(m => m.textContent.trim().length > 0),
        state: ${activeState},
        summary: document.querySelector('.messages .permission:not(.resolved) .permission-summary')?.textContent ?? '',
      })`);
      const t = Date.now() - sentAt;
      if (snap.activity && firstActivityMs === undefined) firstActivityMs = t;
      if (snap.output && firstOutputMs === undefined) firstOutputMs = t;
      if (snap.activity) {
        const label = snap.activity.replace(/ · .*$/, "");
        if (seen[seen.length - 1] !== label) seen.push(label);
      }
      if (snap.live) {
        sawLiveThinking = true;
        if (!shotLive) (await shot("thinking-live"), (shotLive = true));
      }
      if (snap.state === "needs you") {
        await click(/sleep 4/.test(snap.summary) ? `document.querySelector('.messages .permission:not(.resolved) button.primary')` : `[...document.querySelectorAll('.messages .permission:not(.resolved) button')].find(b => b.textContent === 'Deny' || b.textContent === 'Skip')`);
      }
      if ((await js<number>(results)) > before && snap.state === "done") break;
      await sleep(150);
    }
    say(`activity labels seen: ${seen.join(" -> ")}`);
    say(`first activity at ${firstActivityMs} ms, first reply text at ${firstOutputMs} ms`);
    if (firstActivityMs === undefined || firstActivityMs > 2_500) throw new Error("no activity line within 2.5 s of sending");
    if (firstOutputMs !== undefined && firstActivityMs >= firstOutputMs) throw new Error("activity line did not appear before the reply");
    say("ok: an activity line shows right after sending, before any reply text");
    if (!seen.includes("Thinking")) throw new Error("never showed Thinking");
    if (!seen.some((s) => s.startsWith("Running Bash"))) throw new Error("never showed Running Bash during the tool call");
    say("ok: activity moved through Thinking and Running Bash");
    say(sawLiveThinking ? "ok: a thinking summary streamed in live" : "NOTE: no live thinking block this turn (the model may have chosen not to think)");
    const thought = await js<{ count: number; text: string }>(`({ count: document.querySelectorAll('.thinking.done').length, text: document.querySelector('.thinking.done .thinking-body')?.textContent ?? '' })`);
    say(`finished thinking blocks: ${thought.count}; first summary: "${thought.text.slice(0, 140).replace(/\s+/g, " ")}"`);
    if (sawLiveThinking && !thought.count) throw new Error("thinking block never folded into a finished one");
    await check("activity line gone once the turn is done", `!document.querySelector('.activity')`);
    await check("finished thinking is folded away", `[...document.querySelectorAll('.thinking.done')].every(d => !d.open)`);
    await js(`(document.querySelectorAll('.thinking.done').forEach(d => d.open = true), true)`);
    await shot("thinking-done");
    await closeAll();
    say("PASS thinking");
  }

  /**
   * The ways Claude asks the user something, through the UI: AskUserQuestion (an option, a
   * multi-select, a note, a typed "Other") in a project chat and a plain chat, the overview
   * card handing questions off to the chat, plan approval leaving plan mode, and a denied
   * tool call carrying the user's feedback back to Claude.
   */
  async function runUserInput() {
    await closeAll();
    await js(`window.duet.setSettings({ maxLiveChats: 6, idleCloseMinutes: 30 })`);
    const card = `document.querySelector('.messages .permission:not(.resolved)')`;
    // Sets an input or textarea in the open card the way React sees typing.
    const fill = (selector: string, text: string) =>
      js(`(() => {
        const el = ${card}.querySelector(${JSON.stringify(selector)});
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(text)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
    const question = (q: number) => `${card}.querySelectorAll('.question')[${q}]`;
    const option = (q: number, label: string) =>
      `[...${question(q)}.querySelectorAll('.option')].find(o => o.querySelector('.option-label').textContent === ${JSON.stringify(label)}).querySelector('input')`;
    const button = (text: string) => `[...${card}.querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(text)})`;
    const lastResultText = `([...document.querySelectorAll('.messages .tool-result')].pop()?.textContent ?? '')`;
    const ask =
      "Use the AskUserQuestion tool once, with exactly two questions: (1) single-select 'Which colour do you prefer?' with options Red and Blue; " +
      "(2) multi-select 'Which fruits do you like?' with options Apple, Pear and Mango. After the answer, reply with one line repeating " +
      "exactly what I chose and any notes I added. Do nothing else.";
    const openOnHaiku = async (what: string, start: () => Promise<unknown>) => {
      await start();
      await waitFor(what, `!!document.querySelector('.chat-head') && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
      await choose("Model", "haiku");
      await waitFor("haiku selected", `${selectValue("Model")} === 'haiku'`, 10_000);
    };

    // ---- Project chat: questions ----
    await openOnHaiku("project chat open", () => newProject("personal"));
    await choose("Permission", "default");
    let wait = await turnDone("questions answered");
    await sendText(ask);
    await waitFor("question card shows", `!!document.querySelector('.messages .permission.kind-questions:not(.resolved)')`);
    await check(
      "two questions, each with its options and Other",
      `${card}.querySelectorAll('.question').length === 2 && ${question(0)}.querySelectorAll('input[type=radio]').length === 3 && ${question(1)}.querySelectorAll('input[type=checkbox]').length === 4`,
    );
    await check("Submit waits for every answer", `${button("Submit answers")}.disabled`);
    await view("Overview");
    await waitFor("overview card hands the questions to the chat", `[...document.querySelectorAll('.card.state-needs_you .permission')].some(p => p.textContent.includes('Open the chat to answer'))`, 10_000);
    await view("Tabs");
    await waitFor("question card back", `!!${card}`, 10_000);
    await click(option(0, "Blue"));
    await click(option(1, "Apple"));
    await click(option(1, "Mango"));
    await click(`[...${question(0)}.querySelectorAll('button')].find(b => b.textContent === 'Add a note')`);
    await sleep(100);
    await fill(".question-notes", "navy if possible");
    await check("Submit enabled once both are answered", `!${button("Submit answers")}.disabled`);
    await shot("questions");
    await click(button("Submit answers"));
    await wait();
    const answered = await js<string>(lastResultText);
    say(`tool result: ${answered.slice(0, 200)}`);
    if (!/Blue/.test(answered) || !/Apple/.test(answered) || !/Mango/.test(answered) || !/navy/.test(answered)) throw new Error("the answers did not reach Claude");
    say("ok: option, multi-select and note reached Claude");
    await check("Claude repeats the answer", `/blue/i.test(${lastAssistant})`);

    // ---- Plan approval leaves plan mode ----
    await choose("Permission", "plan");
    await waitFor("plan mode selected", `${selectValue("Permission")} === 'plan'`, 10_000);
    wait = await turnDone("plan approved");
    await sendText(
      "Plan mode check: plan creating a file named hello.txt containing 'hi'. Don't explore; call ExitPlanMode right away with a one-line plan. " +
        "After approval, stop without making the file.",
    );
    await waitFor("plan card shows", `!!document.querySelector('.messages .permission.kind-plan:not(.resolved)')`);
    await check("the plan is on the card", `(${card}.querySelector('.plan-body')?.textContent ?? '').length > 5`);
    await shot("plan");
    await click(button("Approve, accept edits"));
    await waitFor("the mode picker follows to Accept edits", `${selectValue("Permission")} === 'acceptEdits'`, 30_000);
    await wait();

    // ---- A denied tool call carries feedback ----
    await choose("Permission", "default");
    await waitFor("default mode selected", `${selectValue("Permission")} === 'default'`, 10_000);
    wait = await turnDone("denied with feedback");
    // A command that writes, so Claude Code asks (read-only ones like echo run without asking).
    await sendText("Run the Bash command `touch duet-feedback-check.txt` once. If it is denied, reply with one line quoting what I said and run nothing else.");
    await waitFor("tool card shows", `!!document.querySelector('.messages .permission.kind-tool:not(.resolved)')`);
    await fill(".permission-feedback", "Say the word banana instead");
    await click(button("Deny"));
    await wait();
    await check("the feedback reached Claude", `/banana/i.test(${lastResultText}) && /banana/i.test(${lastAssistant})`);

    // ---- Plain chat: a typed Other answer ----
    await openOnHaiku("plain chat open", () => newPlainChat("personal"));
    wait = await turnDone("plain chat question answered");
    await sendText(ask);
    await waitFor("question card shows in a plain chat", `!!document.querySelector('.messages .permission.kind-questions:not(.resolved)')`);
    await click(option(0, "Other"));
    await sleep(100);
    await fill(".option-other", "Turquoise");
    await click(option(1, "Pear"));
    await click(button("Submit answers"));
    await wait();
    await check("the typed answer reached Claude", `/Turquoise/.test(${lastResultText})`);

    await closeAll();
    say("PASS input");
  }

  /**
   * Artifacts: HTML, SVG and a React component from a reply, previewed beside the chat in the
   * sandboxed frame; the sandbox holds (no Duet bridge, no parent access, no storage, no
   * network); the Code tab shows the source; and a real plain chat offers one by itself.
   */
  async function runArtifacts() {
    await closeAll();
    await newPlainChat("personal");
    await waitFor("plain chat open", `!!document.querySelector('.chat-head') && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
    const chat = (await js<{ chats: { chatId: string }[] }>(`window.duet.getState()`)).chats.at(-1)!;
    const fence = "```";
    const reply = [
      "Three artifacts:",
      "",
      `${fence}html`,
      "<!doctype html><html><head><title>Hello page</title></head><body>",
      '<h1 id="h">waiting</h1><button id="b" onclick="document.getElementById(\'h\').textContent = \'clicked\'">Click</button>',
      "<script>document.getElementById('h').textContent = 'ARTIFACT-OK';</script>",
      "</body></html>",
      fence,
      "",
      `${fence}svg`,
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><rect id="r" width="120" height="120" fill="purple"/></svg>',
      fence,
      "",
      `${fence}jsx`,
      'import React, { useState } from "react";',
      "export default function Counter() {",
      "  const [n, setN] = useState(0);",
      '  return <button id="c" className="p-2 rounded bg-blue-600 text-white" onClick={() => setN(n + 1)}>Count: {n}</button>;',
      "}",
      fence,
    ].join("\n");
    const injected = hooks.inject(chat.chatId, {
      type: "assistant",
      message: { id: `msg_selftest_${Date.now()}`, type: "message", role: "assistant", model: "selftest", content: [{ type: "text", text: reply }], stop_reason: "end_turn", stop_sequence: null, usage: {} },
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
      session_id: "selftest",
    } as unknown as SDKMessage);
    if (!injected) throw new Error("could not inject a reply (chat not live)");
    await waitFor("each artifact block offers Preview", `[...document.querySelectorAll('.msg.assistant .codeblock button.preview')].length === 3`, 10_000);
    const preview = (n: number) => click(`[...document.querySelectorAll('.msg.assistant .codeblock button.preview')][${n}]`);
    // The preview frame, reached from here: the page itself can't look inside it.
    const frame = async () => {
      for (let i = 0; i < 60; i++) {
        const f = win.webContents.mainFrame.framesInSubtree.find((x) => x.url.startsWith("duet-artifact://"));
        if (f) return f;
        await sleep(250);
      }
      throw new Error("no artifact frame");
    };
    const inFrame = async <T,>(code: string, what: string, until: (v: T) => boolean, timeoutMs = 20_000): Promise<T> => {
      const start = Date.now();
      let last: T | undefined;
      while (Date.now() - start < timeoutMs) {
        try {
          last = (await (await frame()).executeJavaScript(code)) as T;
          if (until(last)) return say(`ok: ${what}`), last;
        } catch {
          // the frame is still loading
        }
        await sleep(300);
      }
      throw new Error(`timed out: ${what} (last: ${JSON.stringify(last)})`);
    };

    // ---- HTML ----
    await preview(0);
    await waitFor("the panel opens beside the chat", `!!document.querySelector('.chat.with-artifact .artifact-panel iframe[sandbox="allow-scripts"]') && document.querySelector('.artifact-title').textContent === 'Hello page'`, 10_000);
    await inFrame<string>(`document.getElementById('h').textContent`, "the page's script ran", (v) => v === "ARTIFACT-OK");
    await inFrame<string>(`document.getElementById('b').click(), document.getElementById('h').textContent`, "it responds to clicks", (v) => v === "clicked");
    const sandbox = (await (await frame()).executeJavaScript(`(async () => {
      const r = { bridge: typeof window.duet, parent: 'open', storage: 'open', fetch: 'open' };
      try { void window.parent.document.title; } catch { r.parent = 'blocked'; }
      try { void localStorage.length; } catch { r.storage = 'blocked'; }
      try { await fetch('https://example.com/'); } catch { r.fetch = 'blocked'; }
      return r;
    })()`)) as { bridge: string; parent: string; storage: string; fetch: string };
    say(`sandbox: ${JSON.stringify(sandbox)}`);
    if (sandbox.bridge !== "undefined" || sandbox.parent !== "blocked" || sandbox.storage !== "blocked" || sandbox.fetch !== "blocked") throw new Error("the sandbox let something through");
    say("ok: no bridge, no parent access, no storage, no network");
    await shot("html");
    await click(`[...document.querySelectorAll('.artifact-tabs button')].find(b => b.textContent === 'Code')`);
    await check("the Code tab shows the source", `(document.querySelector('.artifact-code')?.textContent ?? '').includes('ARTIFACT-OK')`);

    // ---- SVG ----
    await preview(1);
    await waitFor("the SVG opens", `document.querySelector('.artifact-title')?.textContent === 'SVG image' && !!document.querySelector('.artifact-panel iframe')`, 10_000);
    await inFrame<string>(`document.getElementById('r')?.getAttribute('fill') ?? ''`, "the SVG is drawn", (v) => v === "purple");

    // ---- React ----
    await preview(2);
    await waitFor("the component opens", `document.querySelector('.artifact-title')?.textContent === 'Counter'`, 10_000);
    await inFrame<string>(`document.getElementById('c')?.textContent ?? ''`, "React renders the component (from the CDN)", (v) => v === "Count: 0", 40_000);
    await inFrame<string>(`document.getElementById('c').click(), new Promise(r => setTimeout(() => r(document.getElementById('c').textContent), 100))`, "its state updates on click", (v) => v === "Count: 1");
    await shot("react");
    await click(`document.querySelector('.artifact-head button[aria-label="Close"]')`);
    await check("closing gives the chat its width back", `!document.querySelector('.chat.with-artifact')`);

    // ---- A real plain chat offers one ----
    await choose("Model", "haiku");
    await waitFor("haiku selected", `${selectValue("Model")} === 'haiku'`, 10_000);
    await send("Make me a tiny web page with a big heading that says Hello Duet.", "artifact reply");
    await check("Claude's reply offers a Preview", `!![...document.querySelectorAll('.msg.assistant')].pop()?.querySelector('.codeblock button.preview')`);

    await closeAll();
    say("PASS artifacts");
  }

  /**
   * MCP, through the UI: a project's own MCP server (a fixture, from .mcp.json in the scratch
   * folder) shows in the MCP panel and can be turned off and on; its request for input comes
   * as a form card whose answer reaches the server and Claude; a declined one says so.
   */
  async function runMcp() {
    await closeAll();
    await js(`window.duet.setSettings({ maxLiveChats: 6, idleCloseMinutes: 30 })`);
    const scratch = join(app.getAppPath(), ".selftest", "scratch", "personal");
    const server = join(app.getAppPath(), "scripts", "fixtures", "elicit-server.mjs");
    writeFileSync(join(scratch, ".mcp.json"), JSON.stringify({ mcpServers: { elicit: { type: "stdio", command: "node", args: [server] } } }, null, 2));
    mkdirSync(join(scratch, ".claude"), { recursive: true });
    writeFileSync(join(scratch, ".claude", "settings.local.json"), JSON.stringify({ enabledMcpjsonServers: ["elicit"] }, null, 2));
    const card = `document.querySelector('.messages .permission:not(.resolved)')`;
    const lastResultText = `([...document.querySelectorAll('.messages .tool-result')].pop()?.textContent ?? '')`;
    const panelRow = (name: string) => `[...document.querySelectorAll('.mcp-server')].find(r => r.querySelector('.bg-task-desc').textContent === ${JSON.stringify(name)})`;
    // A turn that calls the server: allow its tool, and handle its form with `onForm`.
    const turn = async (what: string, onForm: () => Promise<void>) => {
      const before = await js<number>(results);
      await sendText("Call the ask_preferences tool from the elicit MCP server once, then tell me exactly what it returned.");
      const start = Date.now();
      while (Date.now() - start < 180_000) {
        if ((await js<string>(activeState)) === "needs you") {
          if (await js<boolean>(`!!document.querySelector('.messages .permission.kind-elicitation:not(.resolved)')`)) {
            await onForm();
          } else {
            say(`allow: ${await js<string>(pendingSummary)}`);
            await click(`${card}.querySelector('button.primary')`);
          }
          await sleep(800);
          continue;
        }
        if ((await js<number>(results)) > before && (await js<string>(activeState)) === "done") return say(`ok: ${what}`);
        await sleep(400);
      }
      throw new Error(`timed out: ${what}`);
    };

    await newProject("personal");
    await waitFor("project chat open", `!!document.querySelector('.chat-head') && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
    await choose("Model", "haiku");
    await choose("Permission", "default");
    await waitFor("haiku, ask each time", `${selectValue("Model")} === 'haiku' && ${selectValue("Permission")} === 'default'`, 10_000);

    // ---- The panel ----
    await click(`[...document.querySelectorAll('.chat-head button')].find(b => b.textContent === 'MCP')`);
    await waitFor("the panel lists the project's server, connected, with its tool", `(() => { const r = ${panelRow("elicit")}; return !!r && r.querySelector('.mcp-status').textContent === 'Connected' && r.textContent.includes('1 tools'); })()`, 30_000);
    await shot("panel");
    await click(`[...${panelRow("elicit")}.querySelectorAll('button')].find(b => b.textContent === 'Turn off')`);
    await waitFor("Turn off turns it off", `${panelRow("elicit")}?.querySelector('.mcp-status').textContent === 'Off'`, 15_000);
    await click(`[...${panelRow("elicit")}.querySelectorAll('button')].find(b => b.textContent === 'Turn on')`);
    await waitFor("Turn on connects it again", `${panelRow("elicit")}?.querySelector('.mcp-status').textContent === 'Connected'`, 30_000);
    await click(`[...document.querySelectorAll('.chat-head button')].find(b => b.textContent === 'MCP')`);

    // ---- A form, answered ----
    let sawForm = false;
    await turn("form answered", async () => {
      sawForm = true;
      await check("the form shows the server's fields", `${card}.querySelectorAll('.elicit-field').length === 4 && !!${card}.querySelector('select') && ${card}.querySelector('button.primary').disabled`);
      await js(`(() => {
        const c = ${card};
        const sel = c.querySelector('select');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, 'blue');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        const [count, note] = [...c.querySelectorAll('.elicit-field input:not([type=checkbox])')];
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(count, '4');
        count.dispatchEvent(new Event('input', { bubbles: true }));
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(note, 'from the self-test');
        note.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(150);
      await shot("form");
      await click(`${card}.querySelector('button.primary')`);
    });
    if (!sawForm) throw new Error("no form card appeared");
    const accepted = await js<string>(lastResultText);
    say(`tool result: ${accepted.slice(0, 160)}`);
    if (!/action=accept/.test(accepted) || !/"colour":"blue"/.test(accepted) || !/"count":4/.test(accepted) || !/self-test/.test(accepted)) throw new Error("the form's answer didn't reach the server");
    await check("Claude reports the answer", `/blue/i.test(${lastAssistant})`);

    // ---- A form, declined ----
    await turn("form declined", async () => {
      await click(`[...${card}.querySelectorAll('button')].find(b => b.textContent === 'Decline')`);
    });
    await check("the server hears the decline", `/action=decline/.test(${lastResultText})`);

    await closeAll();
    rmSync(join(scratch, ".mcp.json"), { force: true });
    rmSync(join(scratch, ".claude", "settings.local.json"), { force: true });
    say("PASS mcp");
  }

  /**
   * Finding and keeping: Ctrl+F in a chat finds and steps through matches; Export writes the
   * conversation as Markdown; History's search finds a word inside saved conversations.
   */
  async function runSearch() {
    await closeAll();
    const marker = `QX${Date.now().toString(36).toUpperCase()}`;
    await newPlainChat("personal");
    await waitFor("plain chat open", `!!document.querySelector('.chat-head') && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
    await choose("Model", "haiku");
    await waitFor("haiku selected", `${selectValue("Model")} === 'haiku'`, 10_000);
    await send(`Reply with exactly this sentence and nothing else: The marker is ${marker}.`, "marker reply");
    await check("Claude repeated the marker", `${lastAssistant}.includes(${JSON.stringify(marker)})`);

    // ---- Ctrl+F ----
    await js(`(document.querySelector('.composer textarea').focus(), true)`);
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "F", modifiers: ["control"] });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "F", modifiers: ["control"] });
    await waitFor("Ctrl+F opens the find bar", `document.activeElement === document.querySelector('.find-bar input')`, 5_000);
    await js(`(() => {
      const el = document.querySelector('.find-bar input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(marker.toLowerCase())});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await waitFor("both mentions found, case aside", `document.querySelector('.find-count').textContent === '1 of 2' && CSS.highlights.get('duet-find')?.size === 2`, 5_000);
    await shot("find");
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
    await waitFor("Enter steps to the next", `document.querySelector('.find-count').textContent === '2 of 2'`, 5_000);
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    await waitFor("Escape closes it and clears the marks", `!document.querySelector('.find-bar') && !CSS.highlights.has('duet-find')`, 5_000);

    // ---- Export ----
    const exported = join(app.getAppPath(), ".selftest", "results", "export.md");
    rmSync(exported, { force: true });
    await click(`[...document.querySelectorAll('.chat-head button')].find(b => b.textContent === 'Export')`);
    await waitFor("export written", `true`, 1000);
    for (let i = 0; i < 20 && !existsSync(exported); i++) await sleep(250);
    const md = existsSync(exported) ? readFileSync(exported, "utf8") : "";
    if (!md.startsWith("# ") || !md.includes("## You") || !md.includes("## Claude") || !md.includes(`The marker is ${marker}`)) throw new Error(`export: ${md.slice(0, 300)}`);
    say("ok: Export writes the conversation as Markdown");

    // ---- History search inside conversations ----
    await sleep(1500); // the session file settles
    await click(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'History')`);
    await waitFor("history open", `!!document.querySelector('.sidebar .search')`, 5_000);
    await js(`(() => {
      const el = document.querySelector('.sidebar .search');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(marker)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await waitFor("the search finds the message inside the conversation", `[...document.querySelectorAll('.content-hit mark')].some(m => m.textContent.toLowerCase() === ${JSON.stringify(marker.toLowerCase())})`, 120_000);
    await shot("history-search");
    await click(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'History')`);

    await closeAll();
    say("PASS search");
  }

  /**
   * Work beside the conversation, through the UI: Claude's task list as a checklist (its
   * tool calls left out of the log, and rebuilt from history), a subagent's live status
   * under its Agent call, and a background shell in the Background panel with its output
   * and a working Stop.
   */
  async function runActivity() {
    await closeAll();
    await js(`window.duet.setSettings({ maxLiveChats: 6, idleCloseMinutes: 30 })`);
    // Turns that run tools: allow each card as it comes (only this stage's own commands run).
    const allowUntilDone = async (what: string, before: number, during?: () => Promise<void>, timeoutMs = 240_000, needDone = true) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const state = await js<string>(activeState);
        if (state === "needs you") {
          say(`allow: ${await js<string>(pendingSummary)}`);
          await click(`document.querySelector('.messages .permission:not(.resolved) button.primary')`);
          await sleep(800);
          continue;
        }
        await during?.();
        // A running background shell keeps the chat "working": then the reply alone counts.
        if ((await js<number>(results)) > before && (state === "done" || !needDone)) return say(`ok: ${what} (${Math.round((Date.now() - start) / 1000)} s)`);
        await sleep(400);
      }
      throw new Error(`timed out: ${what}`);
    };
    await newProject("personal");
    await waitFor("project chat open", `!!document.querySelector('.chat-head') && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
    await choose("Model", "haiku");
    await choose("Permission", "default");
    await waitFor("haiku, ask each time", `${selectValue("Model")} === 'haiku' && ${selectValue("Permission")} === 'default'`, 10_000);
    const chatId = (await js<{ chats: { chatId: string }[] }>(`window.duet.getState()`)).chats.at(-1)!.chatId;

    // ---- Task list ----
    let before = await js<number>(results);
    let mostItems = 0;
    let sawInProgress = false;
    await sendText("Use your task list tools to plan three steps named alpha, beta and gamma. Mark each in progress and then completed, one at a time. Use no other tools. Then reply: done");
    await allowUntilDone("task list turn", before, async () => {
      const snap = await js<{ n: number; busy: boolean }>(`({ n: document.querySelectorAll('.todo-panel .todo').length, busy: !!document.querySelector('.todo-panel .todo-in_progress') })`);
      mostItems = Math.max(mostItems, snap.n);
      sawInProgress ||= snap.busy;
    });
    say(`checklist: up to ${mostItems} items shown live${sawInProgress ? ", one in progress at a time" : ""}`);
    await check("the checklist ends at 3 of 3 done", `(document.querySelector('.todo-panel .todo-head')?.textContent ?? '').includes('3/3 done')`);
    await check("task-list calls stay out of the log", `![...document.querySelectorAll('.messages .tool-name')].some(n => /^(TaskCreate|TaskUpdate|TodoWrite)$/.test(n.textContent))`);
    const events = await js<{ kind: string; todos?: { status: string }[] }[]>(`window.duet.loadTranscript(${JSON.stringify(chatId)})`);
    const last = events.filter((e) => e.kind === "todos").at(-1);
    if (last?.todos?.length !== 3 || !last.todos.every((t) => t.status === "completed")) throw new Error(`history's checklist: ${JSON.stringify(last)}`);
    say("ok: history rebuilds the checklist (3, all done)");
    await js(`(document.querySelector('.todo-panel .todo-head').click(), true)`);
    await shot("todos");

    // ---- Subagent ----
    before = await js<number>(results);
    let sawLive = false;
    await sendText("Use the Agent tool to start a general-purpose subagent that uses Glob to count the files in the current folder. Then reply with the count.");
    await allowUntilDone("subagent turn", before, async () => {
      sawLive ||= await js<boolean>(`!!document.querySelector('.subagent.status-running')`);
    });
    say(sawLive ? "ok: the subagent showed live under its call" : "NOTE: the subagent finished before a live status was seen");
    await check("the subagent box ends Done, with its report", `(() => { const b = [...document.querySelectorAll('.subagent')].pop(); return !!b && b.querySelector('.subagent-status').textContent.startsWith('Done') && !!b.querySelector('.subagent-summary'); })()`);

    // ---- Background shell ----
    before = await js<number>(results);
    await sendText("Run this Bash command with run_in_background set to true, then immediately reply: started\nfor i in $(seq 1 90); do echo tick $i; sleep 1; done");
    await allowUntilDone("background shell started", before, undefined, 120_000, false);
    await waitFor("the header shows it running", `(document.querySelector('.background > button')?.textContent ?? '').includes('1 running')`, 20_000);
    await click(`document.querySelector('.background > button')`);
    await waitFor("the panel lists the shell", `[...document.querySelectorAll('.bg-task.status-running .chip')].some(c => c.textContent === 'Shell')`, 10_000);
    await click(`[...document.querySelectorAll('.bg-task.status-running button')].find(b => b.textContent === 'Output')`);
    await waitFor("its output streams in", `/tick \\d+/.test(document.querySelector('.task-output')?.textContent ?? '')`, 20_000);
    await shot("background");
    await click(`[...document.querySelectorAll('.bg-task.status-running button')].find(b => b.textContent === 'Stop')`);
    await waitFor("Stop ends it", `!!document.querySelector('.bg-task.status-stopped') && !document.querySelector('.bg-task.status-running')`, 30_000);
    const ticks = await js<string>(`document.querySelector('.task-output')?.textContent ?? ''`);
    say(`output when stopped ends with: ${JSON.stringify(ticks.trim().split("\n").pop())}`);

    await closeAll();
    say("PASS activity");
  }

  /**
   * Going back, through the UI: Up/Down recall earlier messages; Retry replaces the last
   * reply; Rewind restores the file Claude changed and drops the conversation after a
   * message (giving the message back to edit); Edit on the first message starts afresh;
   * and an edited plain-chat message keeps its pasted image.
   */
  async function runRewind() {
    await closeAll();
    await js(`window.duet.setSettings({ maxLiveChats: 6, idleCloseMinutes: 30 })`);
    const userBubbles = `document.querySelectorAll('.messages .msg.user')`;
    const composerText = `document.querySelector('.composer textarea').value`;
    const userAction = (n: number, label: string) =>
      `[...${userBubbles}[${n}].querySelectorAll('.user-actions button')].find(b => b.textContent === ${JSON.stringify(label)})`;
    const key = async (keyCode: string) => {
      win.webContents.sendInputEvent({ type: "keyDown", keyCode });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode });
      await sleep(120);
    };
    const turn = async (text: string, what: string) => {
      const before = await js<number>(results);
      await sendText(text);
      await waitFor(what, `${results} > ${before} && ${activeState} === 'done'`, 180_000);
    };
    const openOnHaiku = async (what: string, start: () => Promise<unknown>) => {
      await start();
      await waitFor(what, `!!document.querySelector('.chat-head') && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
      await choose("Model", "haiku");
      await waitFor("haiku selected", `${selectValue("Model")} === 'haiku'`, 10_000);
    };

    // ---- Project chat: two turns that write a file ----
    await openOnHaiku("project chat open", () => newProject("personal"));
    await choose("Permission", "acceptEdits");
    await waitFor("accept edits selected", `${selectValue("Permission")} === 'acceptEdits'`, 10_000);
    const cwd = (await js<{ chats: { cwd: string }[] }>(`window.duet.getState()`)).chats.at(-1)!.cwd;
    const file = join(cwd, "rewind-check.txt");
    rmSync(file, { force: true });
    const content = () => (existsSync(file) ? readFileSync(file, "utf8").trim() : "(missing)");
    const first = "Use the Write tool to create rewind-check.txt in the current folder containing exactly: one. Then reply: ok";
    const second = "Use the Write tool to overwrite rewind-check.txt so it contains exactly: two. Then reply: ok";
    await turn(first, "first turn");
    await turn(second, "second turn");
    if (content() !== "two") throw new Error(`file after two turns: ${content()}`);
    say("ok: two turns wrote the file (now 'two')");

    // ---- Up/Down recall ----
    await js(`(document.querySelector('.composer textarea').focus(), true)`);
    await key("Up");
    await check("Up recalls the last message", `${composerText} === ${JSON.stringify(second)}`);
    await key("Up");
    await check("Up again recalls the one before", `${composerText} === ${JSON.stringify(first)}`);
    await key("Down");
    await key("Down");
    await check("Down past the newest gives the draft back", `${composerText} === ''`);

    // ---- Retry ----
    let before = await js<number>(results);
    const lastReplyText = await js<string>(lastAssistant);
    await click(`[...document.querySelectorAll('.msg-actions.last button')].find(b => b.textContent === 'Retry')`);
    // The log is rebuilt from the saved conversation (which has no result lines), then the
    // retried message gets a new reply: one result line, from the retry.
    await waitFor("retry gets a new reply", `${results} === 1 && ${activeState} === 'done' && ${userBubbles}.length === 2`, 180_000);
    await check("retry replaced the reply instead of adding a message", `${userBubbles}.length === 2`);
    say(`reply before retry: ${JSON.stringify(lastReplyText.slice(0, 60))}`);
    const ids = await js<{ chatId: string }[]>(`window.duet.getState().then(s => s.chats)`);
    say(`chat after retry: ${JSON.stringify(ids.at(-1))}`);

    // ---- Rewind code and conversation to before the second message ----
    await click(userAction(1, "Rewind…"));
    await waitFor("rewind dialog lists the file", `[...document.querySelectorAll('.rewind-files li')].some(li => li.textContent.endsWith('rewind-check.txt'))`, 30_000);
    await shot("dialog");
    await click(`[...document.querySelectorAll('.modal.rewind button')].find(b => b.textContent === 'Restore code and conversation')`);
    await waitFor("dialog closes", `!document.querySelector('.modal.rewind')`, 30_000);
    if (content() !== "one") throw new Error(`file after rewind: ${content()}`);
    say("ok: the file is back to 'one'");
    await check("the conversation ends before the second message", `${userBubbles}.length === 1`);
    await check("the second message is back in the composer", `${composerText} === ${JSON.stringify(second)}`);

    // ---- Edit the first message: starts afresh, then the edited one runs ----
    await type("");
    await click(userAction(0, "Edit"));
    await waitFor("the first message is back in the composer", `${composerText} === ${JSON.stringify(first)}`, 30_000);
    await check("the conversation is empty again", `${userBubbles}.length === 0`);
    await type(first.replace("exactly: one", "exactly: three"));
    await turn(first.replace("exactly: one", "exactly: three"), "edited first message");
    if (content() !== "three") throw new Error(`file after the edited message: ${content()}`);
    say("ok: the edited message ran (file now 'three')");
    await check("one message in the conversation", `${userBubbles}.length === 1`);

    // ---- Plain chat: editing keeps a pasted image ----
    await openOnHaiku("plain chat open", () => newPlainChat("personal"));
    const shotFile = join(app.getAppPath(), ".selftest", "clip.png");
    writeFileSync(shotFile, solidPng(48, 48, [20, 160, 40]));
    execFileSync("powershell.exe", [
      "-NoProfile", "-STA", "-Command",
      `Add-Type -AssemblyName System.Windows.Forms, System.Drawing; $i = [System.Drawing.Image]::FromFile('${shotFile.replace(/'/g, "''")}'); [System.Windows.Forms.Clipboard]::SetImage($i); $i.Dispose()`,
    ]);
    await js(`(document.querySelector('.composer textarea').focus(), true)`);
    win.webContents.paste();
    await waitFor("screenshot attached", `document.querySelectorAll('.composer-attachments .attachment').length === 1`, 15_000);
    await turn("What colour is this image? One word.", "image question");
    await click(userAction(0, "Edit"));
    await waitFor("edit gives back the text and the image", `${composerText}.startsWith('What colour') && !!document.querySelector('.composer-attachments .attachment.kind-image img.thumb')`, 30_000);
    await waitFor("the conversation is cleared", `${userBubbles}.length === 0 && ${results} === 0`, 10_000);
    await type("Name the colour of this image in one word, in capitals.");
    before = await js<number>(results);
    await click(`document.querySelector('.composer .send')`);
    await waitFor("edited image question answered", `${results} > ${before} && ${activeState} === 'done'`, 180_000);
    await check("Claude still sees the image", `/GREEN/.test(${lastAssistant})`);

    await closeAll();
    say("PASS rewind");
  }

  /**
   * How replies render, from a reply injected into a live chat (no model call): highlighted
   * code with a working Copy button, inline and display maths, money left as money, a
   * Mermaid diagram drawn as an image, and the reply's own Copy button.
   */
  async function runRender() {
    await closeAll();
    await newPlainChat("personal");
    await waitFor("plain chat open", `!!document.querySelector('.chat-head') && !!document.querySelector('.composer textarea')`);
    const chat = (await js<{ chats: { chatId: string }[] }>(`window.duet.getState()`)).chats.at(-1)!;

    // The context meter: measured as soon as the chat starts (it already holds the system
    // prompt and tools), shown as its size, and broken down on click. No model call.
    await waitFor("a new chat shows its context size before any message", `/^\\d+(\\.\\d)?k \\/ \\d+(\\.\\d)?(k|M)$/.test(document.querySelector('.composer .ctx-size')?.textContent ?? '')`, 60_000);
    say(`  meter reads: ${await js<string>(`document.querySelector('.composer .ctx').textContent`)}`);
    await click(`document.querySelector('.composer .ctx')`);
    await waitFor("the breakdown opens with what fills the window", `document.querySelectorAll('.ctx-panel .ctx-table tbody tr').length >= 3 && !!document.querySelector('.ctx-panel .ctx-total-num')`, 60_000);
    await check("the breakdown lists the system prompt, tools and free space", `(() => { const t = document.querySelector('.ctx-panel .ctx-table').textContent; return /System prompt/.test(t) && /System tools/.test(t) && /Free space/.test(t); })()`);
    await check("the breakdown fits in the window", `(() => { const r = document.querySelector('.ctx-panel').getBoundingClientRect(); return r.top >= 0 && r.left >= 0 && r.right <= innerWidth; })()`);
    await shot("context-breakdown");
    await js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);
    await waitFor("Escape closes the breakdown", `!document.querySelector('.ctx-panel')`, 5_000);
    await check("the size is kept with the chat (for after a restart)", `(async () => (await window.duet.getState()).chats.find(c => c.chatId === ${JSON.stringify(chat.chatId)})?.context?.usedTokens > 0)()`);

    // A working chat's tab shows the throbber (eight ticks fading round); other states keep the dot.
    const stateMsg = (state: "running" | "idle") =>
      hooks.inject(chat.chatId, { type: "system", subtype: "session_state_changed", state, uuid: crypto.randomUUID(), session_id: "selftest" } as unknown as SDKMessage);
    if (!stateMsg("running")) throw new Error("could not inject a state change (chat not live)");
    await waitFor("a working tab shows the throbber", `document.querySelectorAll('.tab .throbber i').length === 8 && !document.querySelector('.tab .state-dot')`, 10_000);
    await check("the throbber turns", `getComputedStyle(document.querySelector('.tab .throbber i')).animationName === 'throb'`);
    await shot("working-throbber");
    stateMsg("idle");
    await waitFor("back to a dot when it stops", `!document.querySelector('.tab .throbber') && !!document.querySelector('.tab .state-dot')`, 10_000);

    const reply = [
      "Here is some code:",
      "",
      "```ts",
      "export function area(r: number): number {",
      "  return Math.PI * r * r; // circle",
      "}",
      "```",
      "",
      "Inline maths $x^2 + y^2 = r^2$ and \\(\\alpha \\le \\beta\\), then a display block:",
      "",
      "\\[ \\int_0^1 x^2 \\, dx = \\frac{1}{3} \\]",
      "",
      "Plain prices stay text: it costs $5 and $10, and `echo $HOME` stays code.",
      "",
      "```mermaid",
      "flowchart LR",
      "  A[Start] --> B{Ready?}",
      "  B -- yes --> C[Ship]",
      "  B -- no --> A",
      "```",
    ].join("\n");
    const ok = hooks.inject(chat.chatId, {
      type: "assistant",
      message: { id: `msg_selftest_${Date.now()}`, type: "message", role: "assistant", model: "selftest", content: [{ type: "text", text: reply }], stop_reason: "end_turn", stop_sequence: null, usage: {} },
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
      session_id: "selftest",
    } as unknown as SDKMessage);
    if (!ok) throw new Error("could not inject a reply (chat not live)");
    const md = `[...document.querySelectorAll('.msg.assistant')].pop()`;
    await waitFor("the reply shows", `!!${md}`, 10_000);
    await check("code is highlighted with its language", `${md}.querySelector('.codeblock .codeblock-lang')?.textContent === 'ts' && !!${md}.querySelector('.codeblock .hljs-keyword')`);
    await check("inline maths renders", `${md}.querySelectorAll('.katex:not(.katex-display .katex)').length >= 2`);
    await check("display maths renders", `!!${md}.querySelector('.katex-display')`);
    await check("money stays text", `[...${md}.querySelectorAll('p')].some(p => p.textContent.includes('costs $5 and $10'))`);
    await check("shell variables in code stay code", `[...${md}.querySelectorAll('code')].some(c => c.textContent === 'echo $HOME')`);
    await waitFor("the Mermaid diagram is drawn as an image", `!!${md}.querySelector('.mermaid-diagram img[src^="data:image/svg+xml"]')`, 20_000);
    await shot("rendered");

    await click(`${md}.querySelector('.codeblock button.copy')`);
    await waitFor("code copy confirms", `${md}.querySelector('.codeblock button.copy').textContent === 'Copied'`, 5_000);
    const code = await clipboard.readText();
    if (!code.startsWith("export function area") || code.includes("Copy") || !code.trimEnd().endsWith("}")) throw new Error(`code copy gave: ${JSON.stringify(code)}`);
    say("ok: Copy on a code block copies exactly the code");
    await click(`${md}.querySelector('.msg-actions button.copy')`);
    await sleep(500);
    const whole = await clipboard.readText();
    if (!whole.includes("costs $5 and $10") || !whole.includes("```mermaid")) throw new Error(`reply copy gave: ${JSON.stringify(whole.slice(0, 120))}`);
    say("ok: Copy on a reply copies its Markdown");

    // Web images: a PNG and an SVG load (as checked data: URLs, the page never fetches);
    // one on this computer, a page that isn't an image, and any with the setting off stay links.
    const injectText = (text: string) =>
      hooks.inject(chat.chatId, {
        type: "assistant",
        message: { id: `msg_selftest_${Date.now()}`, type: "message", role: "assistant", model: "selftest", content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage: {} },
        parent_tool_use_id: null,
        uuid: crypto.randomUUID(),
        session_id: "selftest",
      } as unknown as SDKMessage);
    const stamp = Date.now();
    injectText([
      "| Company | Logo |",
      "|---|---|",
      `| Ginkgo | ![Ginkgo](https://companieslogo.com/img/orig/DNA_BIG-e33e9a8e.png?t=1720244491) |`,
      `| SVG | ![SVG logo](https://upload.wikimedia.org/wikipedia/commons/0/02/SVG_logo.svg?s=${stamp}) |`,
      "",
      `Local: ![router](http://192.168.1.1/logo.png?s=${stamp}) and not an image: ![page](https://example.com/?s=${stamp})`,
    ].join("\n"));
    const web = `[...document.querySelectorAll('.msg.assistant')].pop()`;
    await waitFor("web images load into the reply", `${web}.querySelectorAll('img.md-image[src^="data:image/"]').length === 2`, 30_000);
    await check("the PNG and the SVG are both shown", `[...${web}.querySelectorAll('img.md-image')].map(i => i.alt).join() === 'Ginkgo,SVG logo'`);
    await check("images in a table are kept small", `[...${web}.querySelectorAll('td img.md-image')].every(i => i.getBoundingClientRect().height <= 121)`);
    await waitFor("a local-network image and a page stay links", `[...${web}.querySelectorAll('a')].filter(a => a.textContent.startsWith('[image:')).length === 2`, 30_000);
    await shot("web-images");
    await click(`${web}.querySelector('img.md-image')`);
    await waitFor("a web image opens full size with Open in browser", `[...document.querySelectorAll('.lightbox-bar button')].some(b => b.textContent === 'Open in browser')`, 5_000);
    await click(`[...document.querySelectorAll('.lightbox-bar button')].find(b => b.textContent === 'Close')`);
    await js(`window.duet.setSettings({ remoteImages: false })`);
    injectText(`Off: ![off](https://upload.wikimedia.org/wikipedia/commons/0/02/SVG_logo.svg?off=${stamp})`);
    await waitFor("with the setting off, a web image is a link", `${web}.querySelector('a')?.textContent === '[image: off]' && !${web}.querySelector('img.md-image')`, 15_000);
    await js(`window.duet.setSettings({ remoteImages: true })`);

    // A clear line between one exchange and the next: before each of your messages but the
    // first item. Your messages are shown the way the main process shows them on send (no model call).
    const userMessage = (text: string) => win.webContents.send(EVENT_CHANNEL, { type: "chat", chatId: chat.chatId, event: { kind: "user", id: crypto.randomUUID(), text } });
    const usersBefore = await js<number>(`document.querySelectorAll('.messages .msg.user').length`);
    // Spaced out: a reply's id comes from the clock, and each must arrive after its question.
    for (const [q, a] of [["And the second question?", "The second answer."], ["And a third?", "The third answer."]] as const) {
      userMessage(q);
      await sleep(150);
      injectText(a);
      await sleep(150);
    }
    await waitFor("both messages show", `document.querySelectorAll('.messages .msg.user').length === ${usersBefore + 2}`, 10_000);
    await check("a line comes before each of your messages", `[...document.querySelectorAll('.messages .msg.user')].every(m => m.parentElement.firstElementChild === m || m.previousElementSibling?.matches('hr.turn-divider'))`);
    await check("and nowhere else", `document.querySelectorAll('.messages hr.turn-divider').length === document.querySelectorAll('.messages .msg.user').length - (document.querySelector('.messages').firstElementChild?.matches('.msg.user') ? 1 : 0)`);
    await check("the line spans the conversation", `(() => { const hr = document.querySelector('.messages hr.turn-divider'), m = document.querySelector('.messages'); return hr.getBoundingClientRect().width > m.clientWidth * 0.6; })()`);
    await js(`(document.querySelector('.messages hr.turn-divider').scrollIntoView({ block: 'center' }), true)`);
    await shot("turn-dividers");

    // "Start of this reply": a long reply scrolls its question away; the button brings it back.
    userMessage("Can I have a long one?");
    await sleep(150);
    injectText(Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1} of a long reply.`).join("\n\n"));
    await waitFor("the long reply shows", `/Paragraph 60/.test([...document.querySelectorAll('.msg.assistant')].pop()?.textContent ?? '')`, 10_000);
    // Read on to its end (the dividers' screenshot scrolled up, so the chat isn't following).
    await js(`(() => { const m = document.querySelector('.messages'); m.scrollTop = m.scrollHeight; m.dispatchEvent(new Event('scroll')); return true; })()`);
    await waitFor("at the end of a long reply, the button offers its start", `!!document.querySelector('.jump-start') && /Paragraph 60/.test([...document.querySelectorAll('.msg.assistant')].pop()?.textContent ?? '')`, 10_000);
    await shot("jump-to-start");
    await click(`document.querySelector('.jump-start')`);
    await waitFor("it scrolls back to the question that began it", `(() => { const q = [...document.querySelectorAll('.messages .msg.user')].pop(), m = document.querySelector('.messages').getBoundingClientRect(), r = q.getBoundingClientRect(); return r.top >= m.top && r.bottom <= m.top + m.height / 2; })()`, 5_000);
    await waitFor("and the button goes once the start is in view", `!document.querySelector('.jump-start')`, 5_000);
    await js(`(document.querySelector('.messages').scrollTop = 0, document.querySelector('.messages').dispatchEvent(new Event('scroll')), true)`);
    await sleep(100);
    await check("no button at the top of the chat", `!document.querySelector('.jump-start')`);

    // Drafts: what you typed and didn't send survives switching tabs, and the tab says so.
    await newPlainChat("personal");
    await waitFor("a second chat open", `${tabs}.length === 2 && document.querySelector('.tab.active') === document.querySelectorAll('.tab')[1]`, 30_000);
    await type("half-written thought\nsecond line");
    await sleep(100);
    await click(`document.querySelectorAll('.tab')[0]`);
    await waitFor("back on the first chat with an empty composer", `document.querySelector('.tab.active') === document.querySelectorAll('.tab')[0] && document.querySelector('.composer textarea').value === ''`, 10_000);
    await check("the other tab shows it has an unsent message", `document.querySelectorAll('.tab')[1].classList.contains('has-draft') && !document.querySelectorAll('.tab')[0].classList.contains('has-draft')`);
    await shot("draft-tab");
    await click(`document.querySelectorAll('.tab')[1]`);
    await waitFor("the draft is back where it was left", `document.querySelector('.composer textarea').value === 'half-written thought\\nsecond line'`, 10_000);
    await check("the cursor is at the end of the draft", `(() => { const t = document.querySelector('.composer textarea'); return document.activeElement === t && t.selectionStart === t.value.length; })()`);
    await sleep(400);
    await check("the draft is saved for a restart", `Object.values(JSON.parse(localStorage.getItem('duet.drafts') ?? '{}')).includes('half-written thought\\nsecond line')`);
    await type("");
    await sleep(100);
    await check("clearing the text clears the marker", `!document.querySelector('.tab.has-draft')`);
    await type("closing this one");
    await sleep(400);
    await click(`document.querySelectorAll('.tab')[1].querySelector('.tab-close')`);
    await waitFor("closing a tab with a draft asks first", `document.querySelector('[data-modal="discard-draft"] .draft-quote')?.textContent === 'closing this one'`, 5_000);
    await shot("discard-draft");
    await click(`[...document.querySelectorAll('[data-modal="discard-draft"] button')].find(b => b.textContent === 'Keep chat')`);
    await waitFor("Keep chat keeps it", `!document.querySelector('[data-modal="discard-draft"]') && ${tabs}.length === 2 && document.querySelectorAll('.tab')[1].classList.contains('has-draft')`, 5_000);
    await js(`(() => { const r = document.querySelectorAll('.tab')[1].getBoundingClientRect(); document.querySelectorAll('.tab')[1].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 20, clientY: r.top + 10 })); return true; })()`);
    await waitFor("the tab menu opens", `!!document.querySelector('.context-menu')`, 5_000);
    await click(`[...document.querySelectorAll('.context-menu button')].find(b => b.textContent.startsWith('Close chat'))`);
    await waitFor("Close chat from the tab menu asks too", `!!document.querySelector('[data-modal="discard-draft"]')`, 5_000);
    await js(`(document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true)`);
    await waitFor("Escape keeps it", `!document.querySelector('[data-modal="discard-draft"]') && ${tabs}.length === 2`, 5_000);
    await click(`document.querySelectorAll('.tab')[1].querySelector('.tab-close')`);
    await waitFor("asked again", `!!document.querySelector('[data-modal="discard-draft"]')`, 5_000);
    await click(`[...document.querySelectorAll('[data-modal="discard-draft"] button')].find(b => b.textContent === 'Discard and close')`);
    await waitFor("closing a chat forgets its draft (then: rearranging tabs)", `${tabs}.length === 1 && !Object.values(JSON.parse(localStorage.getItem('duet.drafts') ?? '{}')).includes('closing this one')`, 10_000);

    // A paste still being staged when you switch tabs lands in the chat it was pasted into,
    // not in the one now open. The tab switch happens in the same task as the paste, so it is
    // always done before staging (which reads the file, then goes to the main process) returns.
    const [pasteInto, other] = await js<string[]>(`[...document.querySelectorAll('.tab')].map(t => t.dataset.chatId)`).then(async (ids) => {
      if (ids.length >= 2) return ids;
      await newPlainChat("personal");
      await waitFor("a chat to switch to", `${tabs}.length === 2`, 30_000);
      return js<string[]>(`[...document.querySelectorAll('.tab')].map(t => t.dataset.chatId)`);
    });
    await click(`document.querySelector('.tab[data-chat-id="${pasteInto}"]')`);
    await waitFor("on the chat to paste into", `document.querySelector('.tab.active')?.dataset.chatId === ${JSON.stringify(pasteInto)}`, 5_000);
    await js(`(async () => {
      const c = Object.assign(document.createElement('canvas'), { width: 24, height: 24 });
      const g = c.getContext('2d'); g.fillStyle = '#c33'; g.fillRect(0, 0, 24, 24);
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      const dt = new DataTransfer();
      dt.items.add(new File([blob], '', { type: 'image/png' }));
      document.querySelector('.composer textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      document.querySelector('.tab[data-chat-id="${other}"]').click();
      return true;
    })()`);
    await waitFor("the paste lands in its own chat's draft while another is open", `document.querySelector('.tab.active')?.dataset.chatId === ${JSON.stringify(other)} && document.querySelector('.tab[data-chat-id="${pasteInto}"]').classList.contains('has-draft')`, 10_000);
    await check("the open chat didn't get it", `document.querySelectorAll('.composer-attachments .attachment').length === 0 && !document.querySelector('.tab[data-chat-id="${other}"]').classList.contains('has-draft')`);
    await click(`document.querySelector('.tab[data-chat-id="${pasteInto}"]')`);
    await waitFor("back in its chat, the pasted image is there", `document.querySelectorAll('.composer-attachments .attachment.kind-image').length === 1`, 10_000);
    await click(`document.querySelector('.composer-attachments .attachment-remove')`);
    await waitFor("removing it clears the draft", `!document.querySelector('.tab.has-draft')`, 5_000);
    await click(`document.querySelector('.tab[data-chat-id="${other}"] .tab-close')`);
    await waitFor("back to one tab", `${tabs}.length === 1`, 10_000);

    // Turn galleries go by who made a file: real watchers on a scratch folder, as three chats
    // working at once (one in a subfolder of the others' folder), no model calls.
    {
      const root = join(app.getAppPath(), ".selftest", "scratch", `owners-${Date.now()}`);
      const sub = join(root, "dashboard");
      mkdirSync(sub, { recursive: true });
      const turns: { cwd: string; files?: TurnFiles }[] = [{ cwd: root }, { cwd: root }, { cwd: sub }];
      for (const t of turns) t.files = new TurnFiles(t.cwd, (p) => claimOf(p, t.cwd, turns.filter((o) => o !== t).map((o) => o.cwd)));
      const [a, b, s] = turns.map((t) => t.files!) as [TurnFiles, TurnFiles, TurnFiles];
      await sleep(300); // the watchers settle
      const png = solidPng(4, 4, [200, 40, 40]);
      a.mention({ command: "python make.py --out made-by-a.png" });
      writeFileSync(join(root, "made-by-a.png"), png); // by a's shell command, in the folder a and b share
      a.note(join(root, "written-by-a.png"));
      writeFileSync(join(root, "written-by-a.png"), png); // by a's Write tool
      writeFileSync(join(sub, "made-in-sub.png"), png); // in the subfolder chat's folder
      await sleep(800);
      const names = async (t: TurnFiles) => (await t.collect()).map((f) => f.name).sort().join();
      const [ga, gb, gs] = [await names(a), await names(b), await names(s)];
      rmSync(root, { recursive: true, force: true });
      if (ga !== "made-by-a.png,written-by-a.png") throw new Error(`chat a's gallery: ${ga}`);
      if (gb !== "") throw new Error(`chat b (same folder, made nothing) got: ${gb}`);
      if (gs !== "made-in-sub.png") throw new Error(`the subfolder chat's gallery: ${gs}`);
      say("ok: turn galleries show only each chat's own images (shared folder, subfolder, file tools)");
    }

    // Rearranging tabs: drag one onto the far half of another, the tab menu, and the keyboard.
    // Each is checked in the tab bar and in the main process (whose order is what's saved).
    await newPlainChat("personal");
    await waitFor("a second tab", `${tabs}.length === 2`, 30_000);
    await newPlainChat(WORK);
    await waitFor("a third tab", `${tabs}.length === 3`, 30_000);
    const tabIds = `[...document.querySelectorAll('.tab')].map(t => t.dataset.chatId)`;
    const [a, b, c] = await js<string[]>(tabIds);
    const mainOrder = async () => (await js<{ chats: { chatId: string }[] }>(`window.duet.getState()`)).chats.map((x) => x.chatId).join();
    const expectOrder = async (what: string, ids: string[]) => {
      await waitFor(`${what} (tab bar)`, `${tabIds}.join() === ${JSON.stringify(ids.join())}`, 5_000);
      const m = await mainOrder();
      if (m !== ids.join()) throw new Error(`${what}: the main process has ${m}`);
      say(`ok: ${what} (kept by the main process)`);
    };
    // A real drag, as Chromium sends it: dragstart on the tab, dragover/drop on the target, dragend.
    const drag = (from: number, to: number, side: "before" | "after") =>
      js(`(() => {
        const t = document.querySelectorAll('.tab');
        const src = t[${from}], dst = t[${to}];
        const r = dst.getBoundingClientRect();
        const x = ${side === "after" ? "r.right - 4" : "r.left + 4"}, y = r.top + r.height / 2;
        const dt = new DataTransfer();
        src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
        return new Promise((done) => setTimeout(() => {
          dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
          setTimeout(() => {
            const marked = dst.classList.contains('drop-${side}');
            dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
            src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
            done(marked);
          }, 50);
        }, 50));
      })()`);
    if (!(await drag(0, 2, "after"))) throw new Error("no drop marker after the target tab while dragging");
    say("ok: dragging shows where the tab will land");
    await expectOrder("dragging the first tab past the last moves it to the end", [b!, c!, a!]);
    await check("no drag styling is left behind", `!document.querySelector('.tab.dragging, .tab.drop-before, .tab.drop-after')`);
    await drag(2, 0, "before");
    await expectOrder("dragging it before the first moves it back to the front", [a!, b!, c!]);
    await js(`(() => { const t = document.querySelectorAll('.tab')[1]; const r = t.getBoundingClientRect(); t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 20, clientY: r.top + 10 })); return true; })()`);
    await waitFor("the tab menu opens", `!!document.querySelector('.context-menu')`, 5_000);
    await click(`[...document.querySelectorAll('.context-menu button')].find(b => b.textContent.startsWith('Move tab right'))`);
    await expectOrder("Move tab right from the tab menu", [a!, c!, b!]);
    await js(`(() => { const t = document.querySelectorAll('.tab')[0]; const r = t.getBoundingClientRect(); t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 20, clientY: r.top + 10 })); return true; })()`);
    await waitFor("the first tab's menu opens", `!!document.querySelector('.context-menu')`, 5_000);
    await check("the first tab can't move left", `![...document.querySelectorAll('.context-menu button')].some(b => b.textContent.startsWith('Move tab left'))`);
    await js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);
    await click(`document.querySelectorAll('.tab')[2]`);
    await waitFor("the last tab active", `document.querySelector('.tab.active')?.dataset.chatId === ${JSON.stringify(b)}`, 5_000);
    await js(`(window.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', ctrlKey: true, shiftKey: true })), true)`);
    await expectOrder("Ctrl+Shift+PageUp moves the active tab left", [a!, b!, c!]);
    await check("the moved tab stays active", `document.querySelector('.tab.active')?.dataset.chatId === ${JSON.stringify(b)}`);
    await shot("tabs-rearranged");

    // Presets: standing instructions beside the message box. One short Haiku turn proves Claude
    // gets them; the bubble shows them as a tag, not inside your words.
    await closeAll();
    await newPlainChat("personal");
    await waitFor("a chat for presets", `!!document.querySelector('.composer .preset .preset-text')`, 30_000);
    await choose("Model", "haiku");
    await waitFor("model picker shows haiku", `${selectValue("Model")} === 'haiku'`, 10_000);
    await check("the preset box sits left of the message box", `(() => { const p = document.querySelector('.composer .preset').getBoundingClientRect(), m = document.querySelector('.composer-input > textarea:not(.preset-text)').getBoundingClientRect(); return p.right <= m.left && p.width >= 200; })()`);
    await check("there is a starter preset", `[...document.querySelectorAll('.preset-head select option')].some(o => o.value === 'CodeCruncher')`);
    const setField = (sel: string, value: string, proto: "HTMLTextAreaElement" | "HTMLInputElement" | "HTMLSelectElement", event = "input") =>
      js(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); Object.getOwnPropertyDescriptor(${proto}.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true })); return true; })()`);
    await setField(".preset-head select", "CodeCruncher", "HTMLSelectElement", "change");
    await waitFor("picking a preset fills the box", `document.querySelector('.preset-text').value.includes('CodeCruncher')`, 5_000);
    await setField(".preset-text", "The secret word is KUMQUAT. When asked for the secret word, reply with just that word.", "HTMLTextAreaElement");
    await waitFor("editing it marks it edited", `document.querySelector('.preset-head select option:checked')?.textContent === 'CodeCruncher (edited)'`, 5_000);
    await click(`[...document.querySelectorAll('.preset-head button')].find(b => b.textContent === 'Save')`);
    await waitFor("Save asks for a name, starting from the current one", `document.querySelector('.preset-name')?.value === 'CodeCruncher'`, 5_000);
    await setField(".preset-name", "Selftest word", "HTMLInputElement");
    await js(`(document.querySelector('.preset-name').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })), true)`);
    await waitFor("a new name saves a new preset, and it's picked", `document.querySelector('.preset-head select')?.value === 'Selftest word' && [...document.querySelectorAll('.preset-head select option')].some(o => o.value === 'CodeCruncher')`, 5_000);
    await click(`[...document.querySelectorAll('.preset-when button')].find(b => b.textContent === 'Next only')`);
    await waitFor("Next only is on", `document.querySelector('.preset-when button.on')?.textContent === 'Next only'`, 5_000);
    await shot("preset-box");
    await send("What is the secret word?", "the message with a preset is answered");
    await check("Claude got the preset", `/kumquat/i.test(${JSON.stringify("")} + ([...document.querySelectorAll('.msg.assistant')].pop()?.textContent ?? ''))`);
    await check("your message shows the preset as a tag, not in your words", `(() => { const b = [...document.querySelectorAll('.msg.user .bubble')].pop(); return b.querySelector('.preset-tag')?.textContent.includes('Selftest word') && !/KUMQUAT/.test(b.textContent.replace(b.querySelector('.preset-tag').textContent, '')); })()`);
    await check("Next only is used up by the message", `document.querySelector('.preset-text').value === '' && document.querySelector('.preset-head select').value === ''`);
    await check("Up recalls your words alone", `(() => { const ta = document.querySelector('.composer textarea'); ta.focus(); ta.setSelectionRange(0, 0); ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); return true; })()`);
    await waitFor("the recalled message has no preset in it", `document.querySelector('.composer textarea').value === 'What is the secret word?'`, 5_000);
    await type("");
    await setField(".preset-head select", "Selftest word", "HTMLSelectElement", "change");
    await click(`[...document.querySelectorAll('.preset-head button')].find(b => b.textContent === 'Del')`);
    await waitFor("Del removes the saved preset and clears the box", `![...document.querySelectorAll('.preset-head select option')].some(o => o.value === 'Selftest word') && document.querySelector('.preset-text').value === ''`, 5_000);

    await closeAll();
    say("PASS render");
  }

  /**
   * Files in and images out, through the UI: a pasted screenshot, a file pasted as Explorer
   * copies it, a dropped PDF, all reaching Claude; a picture Claude reads shown under the
   * tool call; images the turn makes gathered in a gallery; a local image in a reply; the
   * same after reloading from history; and what plain chats refuse.
   */
  async function runFiles() {
    await closeAll();
    await js(`window.duet.setSettings({ maxLiveChats: 6, idleCloseMinutes: 30 })`);
    const composerChips = `document.querySelectorAll('.composer-attachments .attachment')`;
    const lastResultImages = `([...document.querySelectorAll('.messages .result-images img')].length)`;
    const focusComposer = () => js(`(document.querySelector('.composer textarea').focus(), true)`);
    const activeChat = async () => {
      const st = await js<{ chats: { chatId: string; cwd: string; kind: string }[] }>(`window.duet.getState()`);
      const title = await js<string>(`document.querySelector('.tab.active')?.dataset.chatId ?? ''`);
      return st.chats.find((c) => c.chatId === title) ?? st.chats.at(-1)!;
    };
    // Turns that run tools: allow each card as it comes (only this stage's own commands run).
    const allowUntilDone = async (what: string, before: number, timeoutMs = 180_000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const state = await js<string>(activeState);
        if (state === "needs you") {
          say(`allow: ${await js<string>(pendingSummary)}`);
          await click(`document.querySelector('.messages .permission:not(.resolved) button.primary')`);
          await sleep(800);
          continue;
        }
        if ((await js<number>(results)) > before && state === "done") return say(`ok: ${what} (${Math.round((Date.now() - start) / 1000)} s)`);
        await sleep(500);
      }
      throw new Error(`timed out: ${what}`);
    };
    const openOnHaiku = async (what: string, start: () => Promise<unknown>) => {
      await start();
      await waitFor(what, `!!document.querySelector('.chat-head') && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
      await choose("Model", "haiku");
      await waitFor("haiku selected", `${selectValue("Model")} === 'haiku'`, 10_000);
    };
    const png = solidPng(64, 64, [220, 20, 20]);
    // Puts the picture on the clipboard through Windows itself, as a screenshot tool would.
    const shotFile = join(app.getAppPath(), ".selftest", "clip.png");
    writeFileSync(shotFile, png);
    const screenshotToClipboard = () =>
      execFileSync("powershell.exe", [
        "-NoProfile", "-STA", "-Command",
        `Add-Type -AssemblyName System.Windows.Forms, System.Drawing; $i = [System.Drawing.Image]::FromFile('${shotFile.replace(/'/g, "''")}'); [System.Windows.Forms.Clipboard]::SetImage($i); $i.Dispose()`,
      ]);

    if (process.env.DUET_SELFTEST_PLAIN_ONLY !== "1") await projectPart();
    await plainPart();
    await closeAll();
    say("PASS files");

  async function projectPart() {
    // ---- Project chat ----
    await openOnHaiku("project chat open", () => newProject("personal"));
    await choose("Permission", "default");
    const chat = await activeChat();
    say(`chat folder: ${chat.cwd}`);
    writeFileSync(join(chat.cwd, "probe-red.png"), png);
    for (const f of ["chart.svg", "copy.png"]) rmSync(join(chat.cwd, f), { force: true });
    const notes = join(app.getAppPath(), ".selftest", "notes.txt");
    writeFileSync(notes, "The fruit of the day is kumquat.\n");

    // A screenshot on the clipboard, pasted for real.
    screenshotToClipboard();
    await focusComposer();
    win.webContents.paste();
    await waitFor("pasted screenshot attaches as an image", `[...${composerChips}].some(a => a.classList.contains('kind-image') && a.querySelector('img.thumb'))`, 15_000);

    // A file copied in Explorer (CF_HDROP on the clipboard), pasted.
    execFileSync("powershell.exe", ["-NoProfile", "-Command", `Set-Clipboard -Path '${notes.replace(/'/g, "''")}'`]);
    await focusComposer();
    win.webContents.paste();
    await waitFor("pasted Explorer file attaches as text", `[...${composerChips}].some(a => a.classList.contains('kind-text') && a.textContent.includes('notes.txt'))`, 15_000);

    // A PDF dropped on the chat (built in the page, so it has no path and goes as data).
    const pdf = textPdf("The secret number is 4271").toString("base64");
    await js(`(() => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(pdf)}), c => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'secret.pdf', { type: 'application/pdf' }));
      const target = document.querySelector('.messages');
      target.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await waitFor("dropped PDF attaches", `[...${composerChips}].some(a => a.classList.contains('kind-pdf'))`, 15_000);
    await check("three attachments staged", `${composerChips}.length === 3`);
    await shot("staged");

    let before = await js<number>(results);
    await sendText("Answer in one line: what colour is the image, what is the secret number in the PDF, and what fruit is named in notes.txt? Use no tools.");
    await allowUntilDone("attachments answered", before);
    await check("the sent message shows its three attachments", `[...document.querySelectorAll('.msg.user')].pop().querySelectorAll('.attachment').length === 3`);
    await check("the composer is cleared", `${composerChips}.length === 0`);
    const answer = await js<string>(lastAssistant);
    say(`reply: ${answer.slice(0, 160)}`);
    if (!/red/i.test(answer) || !/4271/.test(answer) || !/kumquat/i.test(answer)) throw new Error("the attachments did not all reach Claude");
    say("ok: image, PDF and text file reached Claude");

    // A picture Claude reads shows under the tool call.
    before = await js<number>(results);
    await sendText("Use the Read tool on probe-red.png in the current folder, then say its colour in one word.");
    await allowUntilDone("image read", before);
    await check("the image Claude read is shown", `${lastResultImages} >= 1`);

    // Images the turn makes: an SVG written with Write, a PNG copied with Bash.
    before = await js<number>(results);
    await sendText(
      "Do exactly two things, then reply 'done': (1) use the Write tool to create chart.svg in the current folder containing " +
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"120\" height=\"120\"><circle cx=\"60\" cy=\"60\" r=\"50\" fill=\"blue\"/></svg>; " +
        "(2) run the Bash command `cp probe-red.png copy.png`.",
    );
    await allowUntilDone("images made", before);
    await waitFor("a gallery lists both images", `(() => { const g = [...document.querySelectorAll('.gallery')].pop(); return !!g && ['chart.svg', 'copy.png'].every(n => g.textContent.includes(n)) && g.querySelectorAll('img.thumb').length >= 2; })()`, 15_000);
    await shot("gallery");

    // A reply that shows a local image.
    before = await js<number>(results);
    await sendText("Reply with exactly this Markdown and nothing else: ![red square](probe-red.png)");
    await allowUntilDone("local image reply", before);
    await waitFor("the reply shows the local image", `!![...document.querySelectorAll('.msg.assistant')].pop()?.querySelector('img.md-image')`, 15_000);

    // Only files Duet has shown may be opened.
    await check("an arbitrary program can't be opened", `window.duet.openFile('C:\\\\Windows\\\\notepad.exe').then(r => !r.ok)`);
    await check("a shown file can't be launched unless it's an image or PDF", `window.duet.openFile(${JSON.stringify(notes)}).then(r => !r.ok)`);

    // The same conversation rebuilt from history keeps attachments and images.
    const events = await js<{ kind: string; attachments?: unknown[]; images?: unknown[] }[]>(`window.duet.loadTranscript(${JSON.stringify(chat.chatId)})`);
    const userWithFiles = events.find((e) => e.kind === "user" && (e.attachments?.length ?? 0) >= 3);
    const resultWithImage = events.find((e) => e.kind === "tool_result" && (e.images?.length ?? 0) >= 1);
    if (!userWithFiles || !resultWithImage) throw new Error(`history lost files: user=${!!userWithFiles} image=${!!resultWithImage}`);
    say("ok: history keeps the attachments and the tool's image");
  }

  async function plainPart() {
    // ---- Plain chat ----
    await openOnHaiku("plain chat open", () => newPlainChat("personal"));
    screenshotToClipboard();
    await focusComposer();
    win.webContents.paste();
    await waitFor("screenshot attaches in a plain chat", `${composerChips}.length === 1`, 15_000);
    await js(`(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([0x50, 0x4b, 3, 4, 0, 0, 0, 0, 0xff, 0xfe])], 'archive.zip', { type: 'application/zip' }));
      const target = document.querySelector('.messages');
      target.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await waitFor("a plain chat refuses a zip, saying why", `/archive\.zip: plain chats take images/.test(document.querySelector('.composer-error')?.textContent ?? '')`, 15_000);
    const before = await js<number>(results);
    await sendText("What colour is this image? One word.");
    await allowUntilDone("plain chat image answered", before);
    await check("Claude sees the image in a plain chat", `/red/i.test(${lastAssistant})`);

    // A Word document: its text reaches Claude (headings, paragraphs, a table).
    const docx = wordDocx("PELICAN").toString("base64");
    await js(`(() => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(docx)}), c => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'notes.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
      const target = document.querySelector('.messages');
      target.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await waitFor("a Word document attaches as Word", `[...${composerChips}].some(a => a.classList.contains('kind-doc') && a.textContent.includes('notes.docx') && a.textContent.includes('Word'))`, 15_000);
    const beforeDoc = await js<number>(results);
    await sendText("In one line: what is the code word in the attached document, and what is Ada's score in its table?");
    await allowUntilDone("Word document answered", beforeDoc);
    await check("Claude reads the Word document", `/PELICAN/i.test(${lastAssistant}) && /42/.test(${lastAssistant})`);
  }
  }

  /** New chats in an open tab's folder: the + menus, the tab's right-click menu, and history's group buttons. */
  async function runNewChat() {
    await closeAll();
    await js(`window.duet.setSettings({ maxLiveChats: 6, idleCloseMinutes: 30 })`);
    const [l1, l2] = [await labelOf("personal"), await labelOf(WORK)];
    say(`account labels: ${l1}, ${l2}`);
    type Snap = { chats: { profileId: string; cwd: string; kind: string }[] };
    const chatsNow = async () => (await js<Snap>(`window.duet.getState()`)).chats;
    const norm = (p: string) => p.replace(/[\\/]+$/, "").toLowerCase();
    const proceed = async (what: string, count: number) => {
      await waitFor(`${what}: folder-in-use prompt`, `!!document.querySelector('.modal')`, 10_000);
      await click(`[...document.querySelectorAll('.modal button')].find(b => b.textContent === 'Use this folder anyway')`);
      await waitFor(`${what}: tab ${count} open`, `${tabs}.length === ${count}`, 15_000);
    };

    await newProject("personal");
    await waitFor("project tab open", `${tabs}.length === 1 && !!document.querySelector('.chat-head')`, 15_000);
    const cwd = (await chatsNow())[0]!.cwd;

    // ---- The + menu offers the open tab's folder, just above Choose folder ----
    await click(`document.querySelector('.new-chat[data-profile="${WORK}"] > button')`);
    await waitFor("account 2 menu open", `!!document.querySelector('.new-chat-menu[data-profile="${WORK}"]')`, 5_000);
    await check(
      "menu has 'New chat in <folder>' right above 'Choose folder'",
      `(() => { const k = [...document.querySelectorAll('.new-chat-menu[data-profile="${WORK}"] [data-kind]')].map(b => b.dataset.kind); return k.includes('same') && k.indexOf('same') === k.indexOf('pick') - 1; })()`,
    );
    await shot("newchat-plus-menu");
    await click(`document.querySelector('.new-chat-menu[data-profile="${WORK}"] [data-kind="same"]')`);
    await proceed("+ menu", 2);
    let all = await chatsNow();
    if (!all.some((c) => c.profileId === WORK && norm(c.cwd) === norm(cwd))) throw new Error("+ menu chat is not account 2 in the tab's folder");
    say("ok: + menu opened an account 2 chat in the open tab's folder");

    // ---- Right-click a tab ----
    await js(`(() => {
      const t = document.querySelector('.tab'); const r = t.getBoundingClientRect();
      t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.bottom - 4 }));
      return true;
    })()`);
    await waitFor("tab menu open", `!!document.querySelector('.context-menu')`, 5_000);
    const items = await js<string[]>(`[...document.querySelectorAll('.context-menu button > span:first-child')].map(s => s.textContent)`);
    say(`tab menu: ${items.join(" | ")}`);
    // New chat in this folder for each account first, Close chat last (folder actions between).
    if (!items[0]?.startsWith(`New ${l1} chat in `) || !items[1]?.startsWith(`New ${l2} chat in `) || items.at(-1) !== "Close chat") throw new Error("tab menu items wrong");
    await check("tab menu fits in the window", `(() => { const r = document.querySelector('.context-menu').getBoundingClientRect(); return r.right <= innerWidth && r.bottom <= innerHeight; })()`);
    await shot("newchat-tab-menu");
    await js(`(document.querySelectorAll('.messages').forEach((m) => m.dispatchEvent(new Event('scroll'))), true)`);
    await sleep(150);
    await check("tab menu stays open while a chat scrolls", `!!document.querySelector('.context-menu')`);
    await click(`document.querySelector('.context-menu button')`);
    await proceed("tab menu", 3);
    all = await chatsNow();
    if (all.filter((c) => c.profileId === "personal" && norm(c.cwd) === norm(cwd)).length !== 2) throw new Error("tab menu chat is not account 1 in the tab's folder");
    say("ok: right-click opened another account 1 chat in the same folder");
    await js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);

    // ---- History, by project: a + on each group ----
    await click(`[...document.querySelectorAll('.topbar button')].find(b => b.textContent === 'History')`);
    await waitFor("history loaded", `!!document.querySelector('.sidebar') && ![...document.querySelectorAll('.sidebar')].some(s => s.textContent.includes('Loading'))`, 30_000);
    await click(`[...document.querySelectorAll('.history-mode button')].find(b => b.textContent === 'By project')`);
    const buttons = await js<number>(`document.querySelectorAll('.history-project .history-new').length`);
    say(`history groups with a + button: ${buttons}`);
    await shot("newchat-history");
    const plain = `document.querySelector('.history-group[data-profile="personal"] .history-project[data-group="Chats"]')`;
    if (await js<boolean>(`!!${plain}?.querySelector('.history-new')`)) {
      const wasOpen = await js<boolean>(`${plain}.open`);
      await click(`${plain}.querySelector('.history-new')`);
      await waitFor("history + opened a plain chat", `${tabs}.length === 4`, 15_000);
      await check("clicking + didn't fold or unfold the group", `${plain}.open === ${wasOpen}`);
      if ((await chatsNow()).filter((c) => c.kind === "chat").length !== 1) throw new Error("history + did not open a plain chat");
      say("ok: the + on history's Chats group opened a plain chat");
    } else say("NOTE: no plain-chat history on account 1, so the history + click wasn't exercised");
    await click(`[...document.querySelectorAll('.topbar button')].find(b => b.textContent === 'History')`);
    await closeAll();
    say("PASS newchat");
  }

  // Split view: a tab split off to the right, tabs dragged between the sides (onto a tab and onto
  // a side's conversation), shortcuts acting on the focused side, and the split closing again.
  async function runSplit() {
    await closeAll();
    await js(`localStorage.removeItem('duet.split'), true`);
    await newPlainChat("personal");
    await waitFor("a first tab", `${tabs}.length === 1`, 30_000);
    await check("splitting needs a second tab", `document.querySelector('.split-button')?.disabled === true`);
    await newPlainChat(WORK);
    await waitFor("a second tab", `${tabs}.length === 2`, 30_000);
    await newPlainChat("personal");
    await waitFor("a third tab", `${tabs}.length === 3`, 30_000);
    const [a, b, c] = await js<string[]>(`[...document.querySelectorAll('.tab')].map(t => t.dataset.chatId)`);
    const side = (p: "left" | "right") => `[...document.querySelectorAll('.tabs[data-pane="${p}"] .tab')].map(t => t.dataset.chatId).join()`;
    const activeOn = (p: "left" | "right") => `document.querySelector('.tabs[data-pane="${p}"] .tab.active')?.dataset.chatId`;
    const expectSides = async (what: string, left: string[], right: string[]) => {
      await waitFor(what, `${side("left")} === ${JSON.stringify(left.join())} && ${side("right")} === ${JSON.stringify(right.join())}`, 5_000);
    };
    const mainOrder = async () => (await js<{ chats: { chatId: string }[] }>(`window.duet.getState()`)).chats.map((x) => x.chatId).join();

    await click(`document.querySelector('.split-button')`);
    await expectSides("the split button sends the open tab to the right", [a!, b!], [c!]);
    await check("each side shows its own chat", `document.querySelectorAll('.panes.split .pane .chat').length === 2`);
    await check("the left shows the tab beside the one that left", `${activeOn("left")} === ${JSON.stringify(b)} && ${activeOn("right")} === ${JSON.stringify(c)}`);
    await shot("split");

    // Drag the left's first tab onto the far half of the right's tab: it lands after it, on the right.
    const ok = await js<boolean>(`(() => {
      const src = document.querySelector('.tab[data-chat-id="${a}"]'), dst = document.querySelector('.tab[data-chat-id="${c}"]');
      const r = dst.getBoundingClientRect(), x = r.right - 4, y = r.top + r.height / 2;
      const dt = new DataTransfer();
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return new Promise((done) => setTimeout(() => {
        dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
        setTimeout(() => {
          const marked = dst.classList.contains('drop-after');
          dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }));
          src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
          done(marked);
        }, 50);
      }, 50));
    })()`);
    if (!ok) throw new Error("no drop marker on the other side's tab while dragging across");
    await expectSides("dragging a tab onto the other side's tab moves it there", [b!], [c!, a!]);
    await check("the moved tab is open on its new side", `${activeOn("right")} === ${JSON.stringify(a)}`);
    if ((await mainOrder()) !== [b, c, a].join()) throw new Error(`the main process has the order ${await mainOrder()}`);
    say("ok: the main process keeps the order across the sides");

    // Drag it back onto the left side's conversation (the drop zone appears once the drag starts).
    const zoned = await js<boolean>(`(() => {
      const src = document.querySelector('.tab[data-chat-id="${a}"]');
      const dt = new DataTransfer();
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return new Promise((done) => setTimeout(() => {
        const zone = document.querySelector('.pane[data-pane="left"] .pane-drop');
        if (!zone || document.querySelector('.pane[data-pane="right"] .pane-drop')) return done(false);
        zone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        setTimeout(() => {
          const over = zone.classList.contains('over');
          zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
          src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
          done(over);
        }, 50);
      }, 80));
    })()`);
    if (!zoned) throw new Error("no drop zone on the other side's conversation (or one on its own side)");
    await expectSides("dropping a tab on the other side's conversation moves it there", [b!, a!], [c!]);
    await check("no drag styling is left behind", `!document.querySelector('.pane-drop, .tab.dragging, .tab.drop-before, .tab.drop-after, .tabs.drop-end')`);

    // Shortcuts act on the focused side: Ctrl+F opens one find bar, in the side you're in.
    await check("the left is focused after the drop", `!!document.querySelector('.pane.focused[data-pane="left"]')`);
    await js(`(window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true })), true)`);
    await waitFor("Ctrl+F opens a find bar on the focused side only", `document.querySelectorAll('.find-bar').length === 1 && !!document.querySelector('.pane[data-pane="left"] .find-bar')`, 5_000);

    // A new chat opens on the side you're working in.
    await js(`(() => {
      const btn = document.querySelector('.tabs[data-pane="right"] .new-chat[data-profile="${WORK}"] > button');
      btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      btn.click();
      return true;
    })()`);
    await click(`document.querySelector('.new-chat-menu[data-profile="${WORK}"] [data-kind="chat"]')`);
    await waitFor("a new chat from the right's menu opens on the right", `document.querySelectorAll('.tabs[data-pane="right"] .tab').length === 2`, 30_000);
    const d = await js<string>(activeOn("right"));
    if (d === c) throw new Error("the right side didn't switch to the new chat");
    say("ok: and is open there");

    // Ctrl+\ sends the focused tab across; closing the split puts everything back on one side.
    await js(`(window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\\\', ctrlKey: true })), true)`);
    await expectSides("Ctrl+\\ sends the focused tab to the other side", [b!, a!, d], [c!]);
    await click(`document.querySelector('.split-close')`);
    await waitFor("closing the split puts every tab back on one side", `!document.querySelector('.panes.split') && document.querySelectorAll('.tab').length === 4 && document.querySelectorAll('.chat').length === 1`, 5_000);

    // The last tab leaving a side closes the split by itself.
    await js(`(window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\\\', ctrlKey: true })), true)`);
    await waitFor("Ctrl+\\ splits an unsplit window", `document.querySelectorAll('.tabs[data-pane="right"] .tab').length === 1`, 5_000);
    await click(`document.querySelector('.tabs[data-pane="right"] .tab-close')`);
    await waitFor("closing the right's only tab closes the split", `!document.querySelector('.panes.split') && document.querySelectorAll('.tab').length === 3`, 10_000);
    await closeAll();
    say("PASS split");
  }

  // Copying and saving images: from the right-click menu and from the full-size view, for a PNG,
  // an SVG (copied drawn as a PNG), and a big local image (copied and saved at full size, not as
  // its preview). Checked on the real clipboard and on disk; no turns sent.
  async function runImages() {
    await closeAll();
    const scratch = join(app.getAppPath(), ".selftest", "scratch", "personal");
    mkdirSync(scratch, { recursive: true });
    const bigName = "selftest-big.png";
    const big = solidPng(2400, 1000, [30, 90, 200]);
    writeFileSync(join(scratch, bigName), big);
    const red = solidPng(40, 30, [220, 20, 20]);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="50" height="20"><rect width="50" height="20" fill="#2a7"/></svg>`;
    for (const f of ["saved-Red square.png", "saved-Diagram.svg", "saved-selftest-big.png"]) rmSync(join(out, f), { force: true });

    await newProject("personal");
    await waitFor("project chat open", `!!document.querySelector('.chat-head') && !!document.querySelector('.composer textarea')`, 60_000);
    const chat = (await js<{ chats: { chatId: string }[] }>(`window.duet.getState()`)).chats.at(-1)!;
    const reply = [
      "A red square:",
      "",
      `![Red square](data:image/png;base64,${red.toString("base64")})`,
      "",
      "A diagram:",
      "",
      `![Diagram](data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")})`,
      "",
      "And a big one from the folder:",
      "",
      `![Big](${bigName})`,
    ].join("\n");
    const ok = hooks.inject(chat.chatId, {
      type: "assistant",
      message: { id: `msg_selftest_${Date.now()}`, type: "message", role: "assistant", model: "selftest", content: [{ type: "text", text: reply }], stop_reason: "end_turn", stop_sequence: null, usage: {} },
      parent_tool_use_id: null,
      uuid: crypto.randomUUID(),
      session_id: "selftest",
    } as unknown as SDKMessage);
    if (!ok) throw new Error("could not inject a reply (chat not live)");
    const img = (alt: string) => `document.querySelector('.msg.assistant img.thumb[alt="${alt}"]')`;
    await waitFor("the three images show", `!!${img("Red square")} && !!${img("Diagram")} && !!${img("Big")}`, 15_000);
    await check("the big one is shown as a smaller preview", `${img("Big")}.naturalWidth < 2400`);

    // What's on the clipboard: the PNG Windows holds, as a size.
    const clipSize = async () => {
      const items = await clipboard.read();
      const item = items.find((i) => i.types.includes("image/png"));
      if (!item) return "no image";
      const blob = (await item.getType("image/png")) as Blob;
      const { width, height } = nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer())).getSize();
      return `${width}x${height}`;
    };
    const note = `document.querySelector('.image-note')?.textContent ?? ''`;
    const noteGone = () => waitFor("the note fades", `!document.querySelector('.image-note')`, 6_000);
    const menuOn = async (target: string, item: "Copy image" | "Save image as…") => {
      await js(`(() => { const t = ${target}; const r = t.getBoundingClientRect(); t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 5, clientY: r.top + 5 })); return true; })()`);
      await waitFor(`the image menu opens`, `!!document.querySelector('.image-menu')`, 5_000);
      await click(`[...document.querySelectorAll('.image-menu button')].find(b => b.textContent.startsWith(${JSON.stringify(item)}))`);
    };
    const expectClip = async (what: string, size: string) => {
      await waitFor(`${what}: says so`, `${note} === 'Image copied'`, 20_000);
      const got = await clipSize();
      if (got !== size) throw new Error(`${what}: the clipboard has ${got}, expected ${size}`);
      say(`ok: ${what} (${got} on the clipboard)`);
      await noteGone();
    };
    const expectSaved = async (what: string, file: string, test: (b: Buffer) => boolean) => {
      await waitFor(`${what}: says so`, `${note} === 'Image saved'`, 20_000);
      const p = join(out, file);
      if (!existsSync(p) || !test(readFileSync(p))) throw new Error(`${what}: ${p} missing or wrong`);
      say(`ok: ${what}`);
      await noteGone();
    };

    await clipboard.writeText("before");
    await menuOn(img("Red square"), "Copy image");
    await expectClip("Copy image on a PNG", "40x30");
    await menuOn(img("Diagram"), "Copy image");
    await expectClip("Copy image on an SVG copies it drawn at twice its size", "100x40");
    await menuOn(img("Big"), "Copy image");
    await expectClip("Copy image on a local image copies the original, not its preview", "2400x1000");

    await menuOn(img("Red square"), "Save image as…");
    await expectSaved("Save image as… writes the PNG as shown", "saved-Red square.png", (b) => b.equals(red));
    await menuOn(img("Diagram"), "Save image as…");
    await expectSaved("an SVG saves as SVG", "saved-Diagram.svg", (b) => b.toString("utf8") === svg);
    await menuOn(img("Big"), "Save image as…");
    await expectSaved("a local image saves as its original file", "saved-selftest-big.png", (b) => b.equals(big));

    // The full-size view: Copy and Save buttons, and the right-click menu over it, which doesn't close it.
    await click(img("Red square"));
    await waitFor("the full-size view opens", `!!document.querySelector('.lightbox')`, 5_000);
    await clipboard.writeText("before");
    await click(`[...document.querySelectorAll('.lightbox-bar button')].find(b => b.textContent === 'Copy')`);
    await expectClip("the full-size view's Copy", "40x30");
    rmSync(join(out, "saved-Red square.png"), { force: true });
    await menuOn(`document.querySelector('.lightbox img')`, "Save image as…");
    await expectSaved("the menu over the full-size view saves", "saved-Red square.png", (b) => b.equals(red));
    await check("and leaves the full-size view open", `!!document.querySelector('.lightbox')`);
    await shot("image-lightbox");
    await js(`(window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);
    await waitFor("Escape closes the full-size view", `!document.querySelector('.lightbox')`, 5_000);
    await closeAll();
    rmSync(join(scratch, bigName), { force: true });
    say("PASS images");
  }

  /**
   * Move chat to folder, on real Haiku turns: a chat in a folder of projects makes a new one, and
   * its Move button turns red naming it. Moving there carries the conversation on (Claude still
   * knows what was said) in the new folder (its shell runs there, and it knows it moved), with
   * the conversation's history under the new folder. Then "Keep it here" puts the button back.
   */
  async function runMove() {
    await closeAll();
    await js(`window.duet.setSettings({ maxLiveChats: 6, idleCloseMinutes: 30 })`);
    // Outside any git checkout, as a folder of projects is (.selftest is inside this repo's).
    const container = join(app.getPath("temp"), `duet-move-${Date.now()}`);
    const made = join(container, "pelican-app");
    mkdirSync(container, { recursive: true });
    const button = `document.querySelector('.chat-head .move-chat')`;
    const dialog = `document.querySelector('[data-modal="move-chat"]')`;
    const allowUntilDone = async (what: string, before: number, timeoutMs = 180_000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const state = await js<string>(activeState);
        if (state === "needs you") {
          say(`allow: ${await js<string>(pendingSummary)}`);
          await click(`document.querySelector('.messages .permission:not(.resolved) button.primary')`);
          await sleep(800);
          continue;
        }
        if ((await js<number>(results)) > before && state === "done") return say(`ok: ${what} (${Math.round((Date.now() - start) / 1000)} s)`);
        await sleep(500);
      }
      throw new Error(`timed out: ${what}`);
    };
    const turn = async (text: string, what: string) => {
      const before = await js<number>(results);
      await sendText(text);
      await allowUntilDone(what, before);
      return js<string>(lastAssistant);
    };
    const chatNow = async (id: string) =>
      (await js<{ chats: { chatId: string; cwd: string; sessionId?: string; folderHint?: string }[] }>(`window.duet.getState()`)).chats.find((c) => c.chatId === id)!;

    try {
      const opened = await js<{ chat?: { chatId: string } }>(`window.duet.openChat('personal', { cwd: ${JSON.stringify(container)}, onConflict: 'proceed' })`);
      const id = opened.chat?.chatId;
      if (!id) throw new Error("couldn't open a chat in the scratch folder");
      await waitFor("its tab shows", `!!document.querySelector('.tab[data-chat-id="${id}"]')`, 10_000);
      await click(`document.querySelector('.tab[data-chat-id="${id}"]')`);
      await waitFor("chat open in a folder of projects", `document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
      await choose("Model", "haiku");
      await waitFor("haiku selected", `${selectValue("Model")} === 'haiku'`, 10_000);
      await choose("Permission", "acceptEdits");
      await check("Move chat… starts in its usual colour", `${button}?.textContent === 'Move chat…' && !${button}.classList.contains('hint')`);

      await turn(
        `Remember the codeword "heron". Use the Write tool to create pelican-app/README.md, inside your working folder, containing the line "# Pelican". Then reply "done".`,
        "a turn that makes a project folder",
      );
      if (!existsSync(join(made, "README.md"))) throw new Error("the turn didn't make pelican-app/README.md");
      await waitFor("the Move button turns red and names the new folder", `${button}?.classList.contains('hint') && ${button}.textContent === 'Move to pelican-app'`, 10_000);
      await shot("move-hint");

      await js(`(() => { const t = document.querySelector('.tab.active'); const r = t.getBoundingClientRect(); t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 20, clientY: r.top + 10 })); return true; })()`);
      await waitFor("the tab menu opens", `!!document.querySelector('.context-menu')`, 5_000);
      await check("the tab menu has Move chat to folder…", `[...document.querySelectorAll('.context-menu button')].some(b => b.textContent.startsWith('Move chat to folder'))`);
      await js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);

      const old = await chatNow(id);
      await click(button);
      await waitFor("the dialog offers the folder it made", `!!${dialog} && ${dialog}.querySelector('button.primary')?.textContent === 'Move to pelican-app'`, 5_000);
      await shot("move-dialog");
      await click(`${dialog}.querySelector('button.primary')`);
      await waitFor("the chat now works in the new folder", `window.duet.getState().then(s => s.chats.find(c => c.chatId === ${JSON.stringify(id)})?.cwd === ${JSON.stringify(made)})`, 30_000);
      await check("the dialog closed and the button is back to normal", `!${dialog} && ${button}?.textContent === 'Move chat…' && !${button}.classList.contains('hint')`);
      await check("the header names the new project", `document.querySelector('.chat-head .head-project')?.textContent === 'pelican-app'`);
      const history = await js<{ sessionId: string; cwd?: string }[]>(`window.duet.listHistory('personal')`);
      const saved = history.find((h) => h.sessionId === old.sessionId);
      if (saved?.cwd !== made) throw new Error(`history files the conversation under ${saved?.cwd}, not ${made}`);
      say("ok: history lists the conversation under the new folder");

      const recall = await turn(
        `Without using any tools: what is the codeword I asked you to remember, and what is your working folder now? Reply only as: codeword | full path`,
        "the first turn after the move",
      );
      if (!/heron/i.test(recall)) throw new Error(`the conversation didn't carry on: ${recall}`);
      if (!/pelican-app/i.test(recall)) throw new Error(`Claude wasn't told it moved: ${recall}`);
      say(`ok: Claude remembers the conversation and knows its new folder (${recall.trim()})`);
      if ((await chatNow(id)).sessionId !== old.sessionId) throw new Error("the move started a new conversation instead of carrying on");
      say("ok: the same conversation carried on");

      // pwd -W: the Windows path. Plain pwd gives Git Bash's /tmp/... for the temp folder, which
      // Claude then reuses in file paths that land in C:\tmp instead.
      const shell = await turn(`Run the shell command pwd -W and reply with only its output.`, "a shell command after the move");
      if (!/pelican-app/i.test(shell)) throw new Error(`the shell isn't running in the new folder: ${shell}`);
      say("ok: the shell runs in the new folder");

      const transcript = await js<{ kind: string; text?: string }[]>(`window.duet.loadTranscript(${JSON.stringify(id)})`);
      if (transcript.some((e) => e.kind === "user" && /working-folder-moved|moved this chat/i.test(e.text ?? ""))) throw new Error("the move note shows as part of your message");
      say("ok: the note telling Claude it moved isn't shown as your words");

      // A second folder made in the new one: "Keep it here" stops the reminder without moving.
      await turn(`Use the Write tool to create the file ${join(made, "scratch-notes", "notes.md")} containing "x". Reply "done".`, "a turn that makes another folder");
      if (!existsSync(join(made, "scratch-notes", "notes.md"))) throw new Error("the turn didn't make scratch-notes/notes.md in the chat's folder");
      await waitFor("the button turns red for the second folder", `${button}?.textContent === 'Move to scratch-notes'`, 10_000);
      await click(button);
      await waitFor("the dialog opens", `!!${dialog}`, 5_000);
      await click(`[...${dialog}.querySelectorAll('button')].find(b => b.textContent === 'Keep it here')`);
      await waitFor("Keep it here puts the button back without moving", `!${dialog} && ${button}?.textContent === 'Move chat…'`, 5_000);
      const kept = await chatNow(id);
      if (kept.cwd !== made || kept.folderHint) throw new Error(`Keep it here moved the chat or kept the hint: ${JSON.stringify(kept)}`);
      say("ok: Keep it here leaves the chat where it is");
      await shot("move-done");
      await closeAll();
      say("PASS move");
    } finally {
      // Its chats' processes hold the folder until they close; a leftover temp folder isn't a failure.
      await closeAll().catch(() => {});
      await sleep(1500);
      try {
        rmSync(container, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      } catch (err) {
        say(`note: couldn't remove ${container}: ${(err as Error).message}`);
      }
    }
  }

  // Tab colours: a colour picked from a tab's menu colours every tab in its project folder (a
  // subfolder's and a worktree's too) and no other; automatic colours, None and Auto; a bypass tab
  // keeping its red edge; the colour following the folder when it's renamed, and a new chat there
  // showing it at once. No turns are sent, and only the second account is used (a second chat in
  // a folder already open makes the worktree), so it runs with the first signed out.
  async function runColours() {
    await closeAll();
    await js(`window.duet.setSettings({ maxLiveChats: 10, autoFolderColors: false, allowBypass: false })`);
    // Outside any git checkout (.selftest is inside this repo's), so the plain folder is its own project.
    const container = join(app.getPath("temp"), `duet-colours-${Date.now()}`);
    const repo = join(container, "repo");
    const other = join(container, "other");
    mkdirSync(join(repo, "sub"), { recursive: true });
    mkdirSync(other, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
    git("init", "-q");
    git("-c", "user.name=Duet", "-c", "user.email=duet@example.com", "commit", "-q", "--allow-empty", "-m", "first");
    const TEAL = "#12b886";
    const open = async (id: string, cwd: string, onConflict?: "worktree" | "proceed") => {
      const r = await js<{ chat?: { chatId: string; cwd: string } }>(`window.duet.openChat(${JSON.stringify(id)}, ${JSON.stringify({ kind: "code", cwd, onConflict })})`);
      if (!r?.chat) throw new Error(`couldn't open a chat in ${cwd}: ${JSON.stringify(r)}`);
      return r.chat.chatId;
    };
    const tab = (id: string) => `document.querySelector('.tab[data-chat-id="${id}"]')`;
    const colorOf = (id: string) => `(${tab(id)}?.style.getPropertyValue('--folder') ?? '')`;
    const all = (ids: string[], color: string) => ids.map((id) => `${colorOf(id)} === '${color}'`).join(" && ");
    const menuOn = async (id: string) => {
      await js(`(() => {
        const t = ${tab(id)}; const r = t.getBoundingClientRect();
        t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.bottom - 4 }));
        return true;
      })()`);
      await waitFor("the tab menu opens with its colours", `!!document.querySelector('.context-menu .folder-colors')`, 5_000);
    };
    const pick = (color: string) => click(`document.querySelector('.context-menu [data-color="${color}"]')`);
    const escape = () => js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);
    try {
      const a = await open(WORK, repo);
      const b = await open(WORK, join(repo, "sub"));
      const c = await open(WORK, other);
      const d = await open(WORK, repo, "worktree");
      const opened = (await js<{ chats: { chatId: string; cwd: string }[] }>(`window.duet.getState()`)).chats;
      say(`worktree chat in ${opened.find((x) => x.chatId === d)?.cwd}`);
      await waitFor("four tabs", `${tabs}.length === 4`, 30_000);
      await check("no tab is coloured before a colour is picked", `!document.querySelector('.tab.coloured')`);

      // ---- Picking a colour ----
      await menuOn(a);
      await check("the tab menu still starts with New chat", `!!document.querySelector('.context-menu button > span')?.textContent.startsWith('New ')`);
      await check("the colour row names the project", `document.querySelector('.folder-colors-head span')?.textContent === 'Colour for repo'`);
      await check("there's no Auto while automatic colours are off", `!document.querySelector('.context-menu [data-color="auto"]')`);
      await check("None is marked", `!!document.querySelector('.context-menu [data-color="none"]')?.classList.contains('on')`);
      await shot("colours-menu");
      await pick(TEAL);
      await waitFor("the repo's tabs turn teal (its subfolder's and its worktree's too)", `!document.querySelector('.context-menu') && ${all([a, b, d], TEAL)}`, 5_000);
      await check("the other folder's tab doesn't", `${colorOf(c)} === '' && !${tab(c)}.classList.contains('coloured')`);
      const saved = JSON.parse(readFileSync(join(app.getPath("userData"), "folder-colors.json"), "utf8")) as { picked: Record<string, string> };
      if (!Object.entries(saved.picked).some(([k, v]) => k.endsWith("\\repo") && v === TEAL)) throw new Error(`folder-colors.json has ${JSON.stringify(saved)}`);
      say("ok: saved for the folder in folder-colors.json");
      await menuOn(b);
      await check("the subfolder's menu marks the colour picked", `!!document.querySelector('.context-menu [data-color="${TEAL}"]')?.classList.contains('on')`);
      await escape();
      await click(tab(b));
      await waitFor("a coloured tab opens", `${tab(b)}.classList.contains('active') && !!document.querySelector('.chat')`, 10_000);
      await shot("colours-picked");
      await view("Overview");
      await waitFor(
        "the overview's cards for the folder carry its colour",
        `[...document.querySelectorAll('.card-strip')].filter(s => getComputedStyle(s).backgroundColor === 'rgb(18, 184, 134)').length === 3`,
        5_000,
      );
      await shot("colours-overview");
      await view("Tabs");

      // ---- Automatic colours, from the Settings checkbox ----
      const autoBox = `[...document.querySelectorAll('.popover label')].find(l => l.textContent.includes('a colour automatically'))`;
      await click(`document.querySelector('button[aria-label="Settings"]')`);
      await waitFor("settings open with the automatic colours checkbox", `!!${autoBox}`, 5_000);
      await click(`${autoBox}.querySelector('input')`);
      await waitFor("automatic colours: the other folder gets one of its own", `${colorOf(c)} !== '' && ${colorOf(c)} !== '${TEAL}'`, 5_000);
      await click(`document.querySelector('button[aria-label="Settings"]')`);
      await check("the picked colour stays", all([a, b, d], TEAL));
      const auto = await js<string>(colorOf(c));
      await shot("colours-auto");
      await menuOn(c);
      await check("its menu marks Auto", `!!document.querySelector('.context-menu [data-color="auto"]')?.classList.contains('on')`);
      await pick("none");
      await waitFor("None takes its colour away", `${colorOf(c)} === ''`, 5_000);
      await menuOn(c);
      await pick("auto");
      await waitFor("Auto gives it the same colour back", `${colorOf(c)} === '${auto}'`, 5_000);
      await js(`window.duet.setSettings({ autoFolderColors: false })`);
      await waitFor("automatic colours off: only the picked one stays", `${colorOf(c)} === '' && ${all([a, b, d], TEAL)}`, 5_000);

      // ---- Bypass keeps its red edge ----
      await js(`window.duet.setSettings({ allowBypass: true })`);
      const bypassed = await js<{ ok: boolean; error?: string }>(`window.duet.setPermissionMode(${JSON.stringify(a)}, 'bypassPermissions')`);
      if (!bypassed.ok) throw new Error(`couldn't switch to bypass: ${bypassed.error}`);
      await waitFor(
        "a bypass tab keeps its red top edge, with the folder's tint",
        `(() => {
          const t = ${tab(a)}; if (!t?.classList.contains('bypass')) return false;
          const probe = document.createElement('div'); probe.style.color = 'var(--red)'; document.body.append(probe);
          const red = getComputedStyle(probe).color; probe.remove();
          return getComputedStyle(t).borderTopColor === red && t.classList.contains('coloured');
        })()`,
        10_000,
      );
      await js(`window.duet.setSettings({ allowBypass: false })`);
      await waitFor("out of bypass, the edge is the folder's again", `!${tab(a)}.classList.contains('bypass')`, 10_000);

      // ---- The colour follows the folder ----
      const renamed = await js<{ ok: boolean; error?: string }>(`window.duet.renameProjectFolder(${JSON.stringify(a)}, 'repo-renamed')`);
      if (!renamed?.ok) throw new Error(`couldn't rename the folder: ${JSON.stringify(renamed)}`);
      await waitFor("renamed, the folder's tabs keep its colour (the worktree's too)", all([a, b, d], TEAL), 30_000);
      await menuOn(a);
      await check("the colour row has the new name", `document.querySelector('.folder-colors-head span')?.textContent === 'Colour for repo-renamed'`);
      await escape();
      const e = await open(WORK, join(container, "repo-renamed"), "proceed");
      await waitFor("a new chat in the folder shows its colour at once", all([e], TEAL), 10_000);
      await shot("colours-renamed");
      say("PASS colours");
    } finally {
      await js(`window.duet.setSettings({ autoFolderColors: false, allowBypass: false })`).catch(() => {});
      await closeAll().catch(() => {});
      await sleep(1500);
      try {
        rmSync(container, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      } catch (err) {
        say(`note: couldn't remove ${container}: ${(err as Error).message}`);
      }
    }
  }

  // Settings' version and Check for updates. A dev run never updates, so its check says so; the
  // installed app's is the same call, answered from GitHub's releases. No account is needed.
  async function runUpdates() {
    const version = (JSON.parse(readFileSync(join(app.getAppPath(), "package.json"), "utf8")) as { version: string }).version;
    const settingsButton = `document.querySelector('button[aria-label="Settings"]')`;
    const status = `document.querySelector('.update-row [role="status"]')?.textContent`;
    await click(settingsButton);
    await waitFor(`settings show Duet ${version}`, `[...document.querySelectorAll('.update-row span')].some(s => s.textContent === 'Duet ${version}')`, 5_000);
    await check("nothing to say before checking", `!document.querySelector('.update-row [role="status"]')`);
    await click(`[...document.querySelectorAll('.update-row button')].find(b => b.textContent === 'Check for updates')`);
    await waitFor("a dev run's check says only the installed app updates", `${status} === 'Only the installed app updates itself.'`, 10_000);
    await check("the button can be pressed again", `![...document.querySelectorAll('.update-row button')].find(b => b.textContent === 'Check for updates').disabled`);
    await shot("updates");
    await click(settingsButton);
    say("PASS updates");
  }

  try {
    if (stage === "updates") await waitFor("the window is up", `!!document.querySelector('button[aria-label="Settings"]')`);
    else if (stage === "colours") await waitFor("the second account signed in", `!![...document.querySelectorAll('.account-email')].at(-1)?.textContent.includes('@')`);
    else await waitFor("both accounts signed in", `(() => { const e = [...document.querySelectorAll('.account-email')]; return e.length === 2 && e.every(x => x.textContent.includes('@')); })()`);

    if (stage === "exit") {
      await runExitTask();
    } else if (stage === "checks") {
      await runChecks();
    } else if (stage === "logout") {
      await runLogout();
    } else if (stage === "chats") {
      await runChats();
    } else if (stage === "thinking") {
      await runThinking();
    } else if (stage === "newchat") {
      await runNewChat();
    } else if (stage === "input") {
      await runUserInput();
    } else if (stage === "files") {
      await runFiles();
    } else if (stage === "render") {
      await runRender();
    } else if (stage === "rewind") {
      await runRewind();
    } else if (stage === "activity") {
      await runActivity();
    } else if (stage === "search") {
      await runSearch();
    } else if (stage === "mcp") {
      await runMcp();
    } else if (stage === "artifacts") {
      await runArtifacts();
    } else if (stage === "split") {
      await runSplit();
    } else if (stage === "images") {
      await runImages();
    } else if (stage === "move") {
      await runMove();
    } else if (stage === "colours") {
      await runColours();
    } else if (stage === "updates") {
      await runUpdates();
    } else if (stage === 1) {
      await closeAll(); // cards left over from an earlier run
      await js(`window.duet.setSettings({ maxLiveChats: 6, idleCloseMinutes: 30, allowBypass: false })`);

      // ---- Personal: pickers before and during the session ----
      await click(`document.querySelector('.start-card[data-profile="personal"] [data-kind="code"]')`);
      await waitFor("personal chat open with the model list", `document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
      await choose("Model", "haiku");
      await waitFor("model picker shows haiku", `${selectValue("Model")} === 'haiku'`, 10_000);
      await send("Reply with exactly one word: alpha", "personal turn 1 done");
      await choose("Model", "sonnet");
      await choose("Effort", "low");
      await choose("Permission", "plan");
      await waitFor("mid-session switch shows sonnet / low / plan", `${selectValue("Model")} === 'sonnet' && ${selectValue("Effort")} === 'low' && ${selectValue("Permission")} === 'plan'`, 10_000);
      await choose("Permission", "default");
      await send("Reply with exactly one word: beta", "personal turn 2 done after the switch");
      await check("bypass not offered while the setting is off", `![...document.querySelectorAll('.controls select[title^="Permission"] option')].some(o => o.value === 'bypassPermissions')`);

      // ---- Slash-command menu ----
      await type("/");
      await waitFor("slash menu lists commands", `document.querySelectorAll('.slash-item').length > 3`, 30_000);
      await type("/comp");
      await waitFor("slash menu filters to /compact", `[...document.querySelectorAll('.slash-name')].some(e => e.textContent === '/compact')`, 5_000);
      await shot("slash-menu");
      await type("");

      // ---- Work: an edit with a diff, then a request approved from the overview card ----
      await newProject(WORK);
      await waitFor("work chat open", `${tabs}.length === 2 && document.querySelectorAll('.controls select[title^="Model"] option').length > 3`);
      await choose("Model", "haiku");
      await choose("Permission", "acceptEdits");
      await send("Create notes.txt in the current folder containing the three lines: one, two, three. Then use the Edit tool to change the line 'two' to 'TWO (edited)'. Then reply 'finished'.", "edits done in accept-edits mode");
      await check("diff view shows the edit", `!!document.querySelector('.diff .add') && !!document.querySelector('.diff .del')`);
      await js(`(document.querySelectorAll('.tool').forEach(d => d.open = true), true)`);
      await shot("diff");
      await choose("Permission", "default");
      const resultsBefore = await js<number>(results);
      await sendText("Use the Write tool to create approve-me.txt containing: approved. Then reply 'written'.");
      await view("Overview");
      await waitFor("overview card turns amber and offers Allow", `!!document.querySelector('.card.state-needs_you .permission button.primary')`);
      await check("needs-you filter counts it", `document.querySelector('.filter:nth-child(2) .count').textContent === '1'`);
      await shot("overview-needs-you");
      await click(`document.querySelector('.card.state-needs_you .permission button.primary')`);
      await waitFor("card answered in place", `!document.querySelector('.card.state-needs_you')`, 10_000);
      await click(`[...document.querySelectorAll('.card')].find(c => c.textContent.includes('${await labelOf(WORK)}'))`);
      await waitFor("chat finishes after the card's Allow", `${results} >= ${resultsBefore + 1} && ${activeState} === 'done'`);
      await view("Overview");
      if (!existsSync(join(app.getAppPath(), ".selftest", "scratch", WORK, "approve-me.txt"))) throw new Error("file not written after Allow on the card");
      say("ok: approve-me.txt written after Allow on the card");
      await shot("overview");

      // ---- Shared-folder warning ----
      await view("Tabs");
      await newProject("personal");
      await waitFor("a second chat in the same folder warns first", `!!document.querySelector('.modal')`, 15_000);
      await check("worktree offered for a git folder", `[...document.querySelectorAll('.modal button')].some(b => b.textContent.includes('worktree'))`);
      await shot("shared-folder");
      await click(`[...document.querySelectorAll('.modal button')].find(b => b.textContent === 'Cancel')`);

      // ---- History ----
      const historyButton = `[...document.querySelectorAll('.topbar > button')].find(b => b.textContent === 'History')`;
      await click(historyButton);
      await waitFor("history lists sessions for both profiles", `[...document.querySelectorAll('.history-group')].every(g => g.querySelectorAll('.history-item').length > 0)`, 20_000);
      await shot("history");
      await click(historyButton);

      // ---- Live-process cap: with a cap of 1, opening one tab puts the other to sleep ----
      await js(`window.duet.setSettings({ maxLiveChats: 1 })`);
      await click(`${tabs}[0]`);
      await waitFor("cap of 1 puts the other chat to sleep", `${tabs}[1].classList.contains('asleep') && !${tabs}[0].classList.contains('asleep')`, 15_000);
      await click(`${tabs}[1]`);
      await waitFor("sleeping chat resumes when opened", `!${tabs}[1].classList.contains('asleep') && ${tabs}[0].classList.contains('asleep')`, 15_000);
      await send("What is the name of the second file you created? Reply with just the file name.", "resumed chat answers");
      await check("resumed chat kept its context", `[...document.querySelectorAll('.msg.assistant')].pop().textContent.includes('approve-me')`);
      await js(`window.duet.setSettings({ maxLiveChats: 6 })`);
      say("PASS stage 1");
    } else {
      // ---- After a restart: cards come back asleep and resume when opened ----
      await waitFor("restored cards in the overview", `document.querySelectorAll('.card:not(.new-card)').length === 2`, 20_000);
      await check("restored cards are asleep", `[...document.querySelectorAll('.card:not(.new-card) .card-meta')].every(m => m.textContent.includes('asleep'))`);
      await shot("restored");
      await click(`[...document.querySelectorAll('.card:not(.new-card)')].find(c => c.textContent.includes('${await labelOf(WORK)}'))`);
      await waitFor("transcript reloaded from disk", `document.querySelectorAll('.messages .msg').length >= 4`, 30_000);
      await check("diff survives the reload", `!!document.querySelector('.diff')`);
      await send("Reply with just the name of the first file you created.", "resumed after the restart");
      await check("context survived the restart", `[...document.querySelectorAll('.msg.assistant')].pop().textContent.includes('notes')`);
      await shot("resumed");

      // ---- Rename, fork, and reopening from history ----
      await js(`(() => {
        document.querySelector('.chat-title').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        return true;
      })()`);
      await waitFor("rename field opens", `!!document.querySelector('.rename')`, 5_000);
      await js(`(() => {
        const i = document.querySelector('.rename');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'Selftest notes');
        i.dispatchEvent(new Event('input', { bubbles: true }));
        i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        return true;
      })()`);
      await waitFor("tab shows the new name", `document.querySelector('.tab.active .tab-title').textContent === 'Selftest notes'`, 5_000);
      await click(`[...document.querySelectorAll('.chat-head button')].find(b => b.textContent === 'Fork')`);
      await waitFor("fork opens as its own tab", `document.querySelector('.tab.active .tab-title').textContent.startsWith('Fork of')`, 15_000);
      await waitFor("fork carries the conversation", `document.querySelectorAll('.messages .msg').length >= 4`, 30_000);
      await click(`document.querySelector('.tab.active .tab-close')`);
      await waitFor("fork tab closed", `![...document.querySelectorAll('.tab-title')].some(t => t.textContent.startsWith('Fork of'))`, 5_000);
      const historyButton = `[...document.querySelectorAll('.topbar > button')].find(b => b.textContent === 'History')`;
      await click(historyButton);
      await waitFor("closed fork listed in history", `[...document.querySelectorAll('.history-title')].some(t => t.textContent.startsWith('Fork of'))`, 20_000);
      // Newest first, so this run's fork, not an older one whose folder may be long gone.
      await click(`[...document.querySelectorAll('.history-mode button')].find(b => b.textContent === 'Recent')`);
      await sleep(200);
      await click(`[...document.querySelectorAll('.history-item')].find(i => i.querySelector('.history-title').textContent.startsWith('Fork of'))`);
      await waitFor("history reopens it with its conversation", `document.querySelector('.tab.active .tab-title').textContent.startsWith('Fork of') && document.querySelectorAll('.messages .msg').length >= 4`, 30_000);
      await click(historyButton);
      await closeAll(); // leave nothing behind for the next run
      say("PASS stage 2");
    }
  } catch (err) {
    say(`FAIL: ${(err as Error).message}`);
    const page = await js<string>(`document.body.innerText.slice(0, 600)`).catch(() => "(page unreadable)");
    say(`page at failure: ${page.replace(/\s+/g, " ")}`);
    await shot("fail");
  } finally {
    writeFileSync(join(out, `selftest-${stage}.log`), log.join("\n"));
    app.quit();
  }
}
