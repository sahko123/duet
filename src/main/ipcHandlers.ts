import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { forkSession, getSessionInfo, getSessionMessages, renameSession, type EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import { app, clipboard, ClipboardItem, dialog, ipcMain, nativeImage, shell, type BrowserWindow } from "electron";
import type { ProfileManager } from "../core/profileManager.js";
import type { SessionManager } from "../core/sessionManager.js";
import {
  invokeChannel,
  type AppSnapshot, type ChatKind, type ContextDetail, type DuetApi, type Effort, type MainEvent, type MissingFolder, type Mode, type OpenResult,
  type AttachmentView, type ImageRef, type LocalApi, type PermissionAnswer, type PresetUse, type ProfileId, type StageResult, type ProfileView, type QuestionChoice, type Result, type Settings, type UpdateCheck,
} from "../shared/ipc.js";
import { withTimeout } from "../core/timeout.js";
import { isHexColor } from "../shared/helpers.js";
import type { Accounts } from "./accounts.js";
import { IMAGE_EXTS, type Attachments } from "./attachments.js";
import type { Artifacts } from "./artifacts.js";
import { isBusy, MissingFolderError, withMoveNote, type ChatRecord, type ChatRegistry } from "./chats.js";
import { cleanPreset } from "./presets.js";
import { RemoteImages } from "./remoteImages.js";
import { Rewinder } from "./rewind.js";
import { conversationMarkdown, HistorySearch } from "./historySearch.js";
import type { UserContent } from "../core/inputQueue.js";
import type { FolderColors } from "./folderColors.js";
import { badFolderName, findMissing, isUnder, samePath, swapPrefix } from "./folders.js";
import { refuse, type Projects } from "./projects.js";
import type { Store } from "./store.js";
import { transcriptToEvents } from "./translate.js";
import { addWorktree, duetWorktree, gitRoot, pruneWorktrees, removeWorktree, worktreeState } from "./worktree.js";

export interface IpcContext {
  appName: string;
  /** The self-test works in scratch folders, never in a real project. */
  selftest: boolean;
  appPath: string;
  profiles: ProfileManager;
  sessions: SessionManager;
  store: Store;
  chats: ChatRegistry;
  accounts: Accounts;
  projects: Projects;
  folderColors: FolderColors;
  attachments: Attachments;
  artifacts: Artifacts;
  emit: (e: MainEvent) => void;
  window: () => BrowserWindow | undefined;
  profileViews: () => ProfileView[];
  /** The downloaded update's version, if one is waiting. */
  updateReady: () => string | undefined;
  /** Shuts down like a quit, then installs the downloaded update; false if there isn't one. */
  installUpdate: () => boolean;
  /** Checks for a newer version now (Settings' button). */
  checkForUpdates: () => Promise<UpdateCheck>;
}

type Channel = Exclude<keyof DuetApi, LocalApi>;
type Handlers = { [K in Channel]: (...args: unknown[]) => ReturnType<DuetApi[K]> };

const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];
const MODES: Mode[] = ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"];

const OK: Result = { ok: true };
const fail = (error: string): Result => ({ ok: false, error });
const errorOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const optText = (v: unknown) => (v === undefined || typeof v === "string" ? (v as string | undefined) : null);

/** A card answer from the renderer, checked field by field; null if it's malformed. */
export function parseAnswer(raw: unknown): PermissionAnswer | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  switch (a.kind) {
    case "allow":
      return { kind: "allow", always: a.always === true };
    case "deny":
    case "keep_planning": {
      const feedback = optText(a.feedback);
      return feedback === null ? null : { kind: a.kind, feedback };
    }
    case "plan":
      return MODES.includes(a.mode as Mode) && a.mode !== "plan" ? { kind: "plan", mode: a.mode as Exclude<Mode, "plan"> } : null;
    case "elicit": {
      if (a.action !== "accept" && a.action !== "decline" && a.action !== "cancel") return null;
      if (a.content === undefined) return { kind: "elicit", action: a.action };
      if (!a.content || typeof a.content !== "object" || Array.isArray(a.content)) return null;
      const content: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(a.content as Record<string, unknown>)) {
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") return null;
        content[k] = v;
      }
      return { kind: "elicit", action: a.action, content };
    }
    case "questions": {
      if (!a.answers || typeof a.answers !== "object") return null;
      const answers: Record<string, QuestionChoice> = {};
      for (const [question, c] of Object.entries(a.answers as Record<string, unknown>)) {
        const choice = c as Record<string, unknown> | null;
        if (!choice || !Array.isArray(choice.selected) || !choice.selected.every((l) => typeof l === "string")) return null;
        const other = optText(choice.other);
        const notes = optText(choice.notes);
        if (other === null || notes === null) return null;
        answers[question] = { selected: choice.selected as string[], other, notes };
      }
      return { kind: "questions", answers };
    }
    default:
      return null;
  }
}

/**
 * What a channel answers when its handler throws, for channels whose answer can carry an error.
 * The rest (getState, loadTranscript, listHistory, projectFolder, setSettings) reject, and the
 * renderer handles that where it calls them.
 */
const ON_ERROR: { [K in Channel]?: (error: string) => Awaited<ReturnType<DuetApi[K]>> } = {
  openChat: (error) => ({ error }),
  forkChat: (error) => ({ error }),
  resumeHistory: (error) => ({ error }),
  locateFolder: (error) => ({ ok: false, error }),
  renameProjectFolder: (error) => ({ ok: false, error }),
  changeProjectFolder: (error) => ({ ok: false, error }),
  moveChat: (error) => ({ ok: false, error }),
  dismissFolderHint: fail,
  removeWorktree: fail,
  activateChat: fail,
  send: fail,
  interrupt: fail,
  closeChat: fail,
  answerPermission: fail,
  setModel: fail,
  setEffort: fail,
  setPermissionMode: fail,
  setFastMode: fail,
  renameChat: fail,
  setFolderColor: fail,
  checkForUpdates: (error) => ({ state: "error", error }),
  login: fail,
  openExternal: fail,
  listCommands: () => [],
};

/** Retries an operation Windows refuses while a just-stopped process still holds the folder. */
async function whileUnlocked<T>(fn: () => Promise<T>, attempts = 12): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts || !/permission denied|being used|busy|EPERM|EBUSY/i.test(errorOf(err))) throw err;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

export function createHandlers(c: IpcContext): Handlers {
  const { chats, profiles, sessions, store, accounts, projects, attachments } = c;
  const isProfileId = (v: unknown): v is ProfileId => typeof v === "string" && profiles.all().some((p) => p.id === v);

  const rewinder = new Rewinder({ chats, sessions, attachments, emit: c.emit });
  const historySearch = new HistorySearch(sessions);
  const remoteImages = new RemoteImages();

  /** Starts a turn: shows the message in the log, then sends it under the same id. */
  function dispatch(rec: ChatRecord, content: UserContent, text: string, shown: AttachmentView[], preset?: PresetUse): void {
    const chat = chats.ensureLive(rec);
    const id = crypto.randomUUID();
    c.emit({ type: "chat", chatId: rec.chatId, event: { kind: "user", id, text, attachments: shown.length ? shown : undefined, ...(preset ? { preset } : {}) } });
    chats.beginTurn(rec);
    // The first message after the chat moved folder tells Claude where it is now.
    const moved = chats.takeMoved(rec);
    try {
      chat.send(moved ? withMoveNote(content, moved) : content, id);
    } catch (err) {
      if (moved) rec.moved = moved; // not sent: the next message tells it instead
      throw err;
    }
  }

  async function guarded(fn: () => Promise<unknown> | unknown): Promise<Result> {
    try {
      await fn();
      return OK;
    } catch (err) {
      if (err instanceof MissingFolderError) return { ok: false, error: err.message, missingFolder: projects.missingFolder(err.cwd) };
      return fail(errorOf(err));
    }
  }

  /** Opens a card, after a chat opened right at launch waits for its account check. */
  async function openRecord(profileId: ProfileId, cwd: string, opts: { resume?: string; title?: string; kind?: ChatKind } = {}): Promise<OpenResult> {
    await accounts.whenReady(profileId);
    const kind = opts.kind ?? projects.kindOf(profileId, cwd);
    const project = kind === "code" ? await projects.of(cwd) : undefined;
    try {
      return { chat: chats.view(chats.create(profileId, cwd, { ...opts, kind, project })) };
    } catch (err) {
      if (err instanceof MissingFolderError) return { missingFolder: projects.missingFolder(err.cwd) };
      return { error: errorOf(err) };
    }
  }

  async function pickFolder(title: string, defaultPath?: string): Promise<string | undefined> {
    const picked = await dialog.showOpenDialog(c.window()!, { title, defaultPath, properties: ["openDirectory"] });
    return picked.canceled ? undefined : picked.filePaths[0];
  }

  // Arguments come from the renderer, so each is checked here.
  return {
    async getState(): Promise<AppSnapshot> {
      return {
        appName: c.appName,
        appVersion: app.getVersion(),
        profiles: c.profileViews(),
        status: profiles.all().map((p) => accounts.statusView(profiles.getStatus(p.id))),
        models: accounts.models(),
        usage: accounts.usageViews(),
        chats: chats.views(),
        settings: store.prefs.settings,
        updateReady: c.updateReady(),
      };
    },

    async installUpdate() {
      return c.installUpdate() ? OK : fail("No update has been downloaded.");
    },

    async checkForUpdates() {
      return c.checkForUpdates();
    },

    async openChat(profileId, req) {
      if (!isProfileId(profileId)) return { error: "unknown profile" };
      const r = (req ?? {}) as { kind?: unknown; pickFolder?: unknown; cwd?: unknown; onConflict?: unknown };
      if (r.kind === "chat") return openRecord(profileId, projects.chatsDir(profileId), { kind: "chat" });
      let cwd = typeof r.cwd === "string" ? r.cwd
        : c.selftest ? join(c.appPath, ".selftest", "scratch", profileId)
        : profiles.get(profileId).defaultCwd;
      if (c.selftest) mkdirSync(cwd, { recursive: true });
      if (r.pickFolder === true) {
        const picked = await pickFolder("Folder for the new chat", cwd);
        if (!picked) return null;
        cwd = picked;
      }
      if (!existsSync(cwd)) return { missingFolder: projects.missingFolder(cwd) };
      const others = chats.usingFolder(cwd);
      if (others.length && r.onConflict !== "proceed" && r.onConflict !== "worktree") {
        return { conflict: { cwd, chatTitles: others.map((o) => `${profiles.get(o.profileId).label}: ${o.title}`), canWorktree: !!(await gitRoot(cwd)) } };
      }
      if (r.onConflict === "worktree") {
        try {
          cwd = await addWorktree(cwd);
        } catch (err) {
          return { error: `Couldn't create a worktree: ${errorOf(err)}` };
        }
      }
      return openRecord(profileId, cwd);
    },

    async activateChat(chatId) {
      const rec = chats.get(chatId);
      if (!rec) return fail("no such chat");
      if (profiles.blockReason(rec.profileId)) return OK; // shown asleep; sending explains why
      await accounts.whenReady(rec.profileId);
      return guarded(() => chats.ensureLive(rec));
    },

    async loadTranscript(chatId) {
      const rec = chats.get(chatId);
      if (!rec?.sessionId) return [];
      const sessionId = rec.sessionId;
      const messages = await sessions.withProfileFiles(rec.profileId, () => getSessionMessages(sessionId, { dir: rec.cwd }));
      return transcriptToEvents(messages);
    },

    async send(chatId, text, attachmentIds, rawPreset) {
      const rec = chats.get(chatId);
      if (!rec) return fail("no such chat");
      const ids = attachmentIds === undefined ? [] : attachmentIds;
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return fail("bad attachments");
      if (typeof text !== "string" || (!text.trim() && !ids.length)) return fail("empty message");
      if (text.length > 200_000) return fail("message too long");
      const preset = cleanPreset(rawPreset);
      if (preset === null) return fail("bad preset");
      const blocked = profiles.blockReason(rec.profileId) ?? accounts.limitReason(rec.profileId);
      if (blocked) return fail(blocked);
      let items, content;
      try {
        items = attachments.take(rec.chatId, ids);
        content = await attachments.buildContent(text, items, rec.kind, preset);
      } catch (err) {
        return fail(errorOf(err));
      }
      const shown = await Promise.all(items.map((s) => attachments.viewOf(s)));
      return guarded(() => {
        chats.noteFirstPrompt(rec, text.trim() || items.map((s) => s.name).join(", "));
        dispatch(rec, content, text, shown, preset);
        attachments.done(items);
      });
    },

    async previewRewind(chatId, messageId) {
      const rec = chats.get(chatId);
      if (!rec || typeof messageId !== "string") return fail("no such message");
      try {
        return await rewinder.preview(rec, messageId);
      } catch (err) {
        return fail(errorOf(err));
      }
    },

    async rewind(chatId, messageId, what) {
      const rec = chats.get(chatId);
      if (!rec || typeof messageId !== "string") return fail("no such message");
      const w = (what ?? {}) as { code?: unknown; conversation?: unknown };
      try {
        return await rewinder.rewind(rec, messageId, { code: w.code === true, conversation: w.conversation === true });
      } catch (err) {
        return fail(errorOf(err));
      }
    },

    async retry(chatId) {
      const rec = chats.get(chatId);
      if (!rec) return fail("no such chat");
      const blocked = profiles.blockReason(rec.profileId) ?? accounts.limitReason(rec.profileId);
      if (blocked) return fail(blocked);
      try {
        const res = await rewinder.retry(rec, (content, shown) => dispatch(rec, content as UserContent, shown.text, shown.attachments ?? [], shown.preset));
        return res.ok ? OK : res;
      } catch (err) {
        return fail(errorOf(err));
      }
    },

    async stageFiles(chatId, paths) {
      const rec = chats.get(chatId);
      if (!rec || !Array.isArray(paths) || !paths.every((p) => typeof p === "string")) return { attachments: [], errors: ["bad request"] };
      return attachments.stageFiles(rec.chatId, rec.kind, paths as string[]);
    },

    async stageData(chatId, name, mediaType, base64) {
      const rec = chats.get(chatId);
      if (!rec || typeof name !== "string" || typeof mediaType !== "string" || typeof base64 !== "string") return { attachments: [], errors: ["bad request"] };
      return attachments.stageData(rec.chatId, rec.kind, name, mediaType, Buffer.from(base64, "base64"));
    },

    async pickFiles(chatId) {
      const rec = chats.get(chatId);
      const w = c.window();
      if (!rec || !w) return { attachments: [], errors: [] } satisfies StageResult;
      const picked = await dialog.showOpenDialog(w, {
        title: "Attach files",
        defaultPath: rec.kind === "code" ? rec.cwd : undefined,
        properties: ["openFile", "multiSelections"],
      });
      return picked.canceled ? { attachments: [], errors: [] } : attachments.stageFiles(rec.chatId, rec.kind, picked.filePaths);
    },

    async openFile(path) {
      if (typeof path !== "string" || !attachments.isAllowed(path)) return fail("not a file Duet has shown");
      // Opening runs the file's default app: only for images and PDFs, never programs or scripts.
      const ext = extname(path).toLowerCase();
      if (!IMAGE_EXTS.has(ext) && ext !== ".pdf") return fail("only images and PDFs open from Duet; use Show in folder");
      const err = await shell.openPath(path);
      return err ? fail(err) : OK;
    },

    async showInFolder(path) {
      if (typeof path !== "string" || !attachments.isAllowed(path)) return fail("not a file Duet has shown");
      shell.showItemInFolder(path);
      return OK;
    },

    async copyImage(image) {
      if (!validImageRef(image)) return fail("not an image");
      const path = image.path && attachments.isAllowed(image.path) ? image.path : undefined;
      const candidates = [
        () => (path ? nativeImage.createFromPath(path) : undefined),
        async () => {
          const web = image.href && store.prefs.settings.remoteImages ? await remoteImages.original(image.href) : undefined;
          return web ? nativeImage.createFromBuffer(web.buf) : undefined;
        },
        () => nativeImage.createFromDataURL(image.src),
        () => (image.png ? nativeImage.createFromDataURL(image.png) : undefined),
      ];
      for (const read of candidates) {
        const img = await read();
        if (img && !img.isEmpty()) {
          await clipboard.write([new ClipboardItem({ "image/png": new Blob([new Uint8Array(img.toPNG())], { type: "image/png" }) })]);
          return OK;
        }
      }
      return fail("couldn't read this image");
    },

    async saveImage(image) {
      const w = c.window();
      if (!w || !validImageRef(image)) return fail("not an image");
      const path = image.path && attachments.isAllowed(image.path) && existsSync(image.path) ? image.path : undefined;
      const web = !path && image.href && store.prefs.settings.remoteImages ? await remoteImages.original(image.href) : undefined;
      const shown = path || web ? undefined : decodeImageDataUrl(image.src);
      const ext = path ? extname(path).toLowerCase() : `.${IMAGE_EXT_OF[(web ?? shown)?.mediaType ?? ""] ?? "png"}`;
      if (!path && !web && !shown) return fail("couldn't read this image");
      const base = (path ? basename(path, extname(path)) : imageBaseName(image)).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").slice(0, 100) || "image";
      // The self-test can't answer a native dialog: it saves into its results folder, named as offered.
      const target = c.selftest
        ? { canceled: false, filePath: join(c.appPath, ".selftest", "results", `saved-${base}${ext}`) }
        : await dialog.showSaveDialog(w, {
            title: "Save image",
            defaultPath: join(app.getPath("pictures"), base + ext),
            filters: [{ name: `${ext.slice(1).toUpperCase()} image`, extensions: [ext.slice(1)] }, { name: "All files", extensions: ["*"] }],
          });
      if (target.canceled || !target.filePath) return null;
      if (path) copyFileSync(path, target.filePath);
      else writeFileSync(target.filePath, (web ?? shown)!.buf);
      return OK;
    },

    async loadImage(chatId, src) {
      const rec = chats.get(chatId);
      if (!rec || typeof src !== "string") return null;
      // Web images load through Duet when the setting allows (the page itself can't reach the web).
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(src) && !src.startsWith("file:")) {
        const url = store.prefs.settings.remoteImages ? await remoteImages.load(src) : null;
        return url ? { url } : null;
      }
      return attachments.loadImage(src, rec.cwd);
    },

    async interrupt(chatId) {
      const rec = chats.get(chatId);
      return guarded(() => rec?.live?.interrupt());
    },

    async closeChat(chatId) {
      const rec = chats.get(chatId);
      if (!rec) return fail("no such chat");
      chats.remove(rec);
      return OK;
    },

    async contextDetail(chatId) {
      const rec = chats.get(chatId);
      if (!rec) return { ok: false, error: "no such chat" } as const;
      try {
        const u = await withTimeout(chats.ensureLive(rec).getContextUsage("full"), 60_000, "counting the context");
        chats.noteContext(rec, u);
        const mcp = [...u.mcpTools].sort((a, b) => b.tokens - a.tokens);
        const detail: ContextDetail = {
          model: u.model,
          percent: u.percentage,
          usedTokens: u.totalTokens,
          maxTokens: u.maxTokens,
          categories: u.categories.map((c) => ({ name: c.name, tokens: c.tokens, kind: c.kind })),
          memoryFiles: u.memoryFiles.map((m) => ({ path: m.path, type: m.type, tokens: m.tokens })),
          mcpTools: mcp.slice(0, 8).map((t) => ({ name: t.name, server: t.serverName, tokens: t.tokens })),
          mcpToolCount: mcp.length,
          skills: u.skills ? { included: u.skills.includedSkills, total: u.skills.totalSkills, tokens: u.skills.tokens } : undefined,
        };
        return { ok: true, detail } as const;
      } catch (err) {
        return { ok: false, error: errorOf(err) } as const;
      }
    },

    async reorderChats(chatIds) {
      if (!Array.isArray(chatIds) || !chatIds.every((id) => typeof id === "string")) return fail("not a list of chats");
      chats.reorder(chatIds as string[]);
      return OK;
    },

    async answerPermission(chatId, requestId, raw) {
      const rec = chats.get(chatId);
      if (!rec?.live || typeof requestId !== "string") return fail("no such request");
      const answer = parseAnswer(raw);
      if (!answer) return fail("bad answer");
      rec.live.respond(requestId, answer);
      return OK;
    },

    async setModel(chatId, model) {
      const rec = chats.get(chatId);
      if (!rec || typeof model !== "string") return fail("bad request");
      return guarded(() => chats.setModel(rec, model));
    },

    async setEffort(chatId, effort) {
      const rec = chats.get(chatId);
      if (!rec || !EFFORTS.includes(effort as Effort)) return fail("bad request");
      return guarded(() => chats.setEffort(rec, effort as EffortLevel));
    },

    async setPermissionMode(chatId, mode) {
      const rec = chats.get(chatId);
      if (!rec || !MODES.includes(mode as Mode)) return fail("bad request");
      return guarded(() => chats.setPermissionMode(rec, mode as Mode));
    },

    async setFastMode(chatId, on) {
      const rec = chats.get(chatId);
      if (!rec || typeof on !== "boolean") return fail("bad request");
      return guarded(() => chats.setFastMode(rec, on));
    },

    async listCommands(chatId) {
      const rec = chats.get(chatId);
      if (!rec) return [];
      try {
        const cmds = await chats.ensureLive(rec).supportedCommands();
        return cmds.map((x) => ({ name: x.name, description: x.description, argumentHint: x.argumentHint }));
      } catch {
        return [];
      }
    },

    async renameChat(chatId, title) {
      const rec = chats.get(chatId);
      if (!rec || typeof title !== "string" || !title.trim()) return fail("bad request");
      const clean = title.trim().slice(0, 120);
      chats.rename(rec, clean);
      const sessionId = rec.sessionId;
      if (sessionId) await sessions.withProfileFiles(rec.profileId, () => renameSession(sessionId, clean, { dir: rec.cwd })).catch(() => {});
      return OK;
    },

    async forkChat(chatId) {
      const rec = chats.get(chatId);
      if (!rec?.sessionId) return { error: "Send a message before forking this chat" };
      const sessionId = rec.sessionId;
      if (rec.kind === "code" && !existsSync(rec.cwd)) return { missingFolder: projects.missingFolder(rec.cwd) };
      try {
        const forked = await sessions.withProfileFiles(rec.profileId, () => forkSession(sessionId, { dir: rec.cwd, title: `Fork of ${rec.title}` }));
        return openRecord(rec.profileId, rec.cwd, { resume: forked.sessionId, title: `Fork of ${rec.title}`, kind: rec.kind });
      } catch (err) {
        return { error: errorOf(err) };
      }
    },

    async listHistory(profileId) {
      if (!isProfileId(profileId)) return [];
      const list = await sessions.listHistory(profileId, undefined, 120);
      return Promise.all(
        list.map(async (s) => {
          const kind = s.cwd ? projects.kindOf(profileId, s.cwd) : "code";
          return {
            sessionId: s.sessionId,
            title: s.customTitle || s.summary || s.firstPrompt || "Untitled",
            kind,
            project: kind === "code" && s.cwd ? await projects.name(s.cwd) : undefined,
            cwd: s.cwd,
            gitBranch: s.gitBranch,
            lastModified: s.lastModified,
          };
        }),
      );
    },

    async resumeHistory(profileId, sessionId) {
      if (!isProfileId(profileId) || typeof sessionId !== "string") return { error: "bad request" };
      const open = chats.findBySession(sessionId);
      if (open) return { chat: chats.view(open) };
      const info = await sessions.withProfileFiles(profileId, () => getSessionInfo(sessionId));
      if (!info) return { error: "That session no longer exists" };
      return openRecord(profileId, info.cwd ?? profiles.get(profileId).defaultCwd, {
        resume: sessionId,
        title: info.customTitle || info.summary || info.firstPrompt || "Resumed chat",
      });
    },

    async locateFolder(req) {
      const m = (req ?? {}) as Partial<MissingFolder>;
      if (typeof m.missing !== "string" || typeof m.path !== "string") return refuse("bad request");
      const path = m.path;
      const missing = resolve(m.missing);
      if (existsSync(missing)) return { ok: true, from: missing, to: missing, chats: 0, sessions: 0, path }; // it's back
      const to = await pickFolder(`Where is “${basename(missing)}” now?`, findMissing(missing).existingParent);
      if (!to) return null;
      const res = await projects.move(missing, to, false);
      return res?.ok ? { ...res, path: isUnder(path, missing) ? swapPrefix(path, missing, to) : path } : res;
    },

    async projectFolder(chatId) {
      const rec = chats.get(chatId);
      if (!rec || rec.kind !== "code") return undefined;
      const root = await projects.root(rec);
      const inside = chats.under(root);
      return { root, name: basename(root), exists: existsSync(root), chats: inside.map((r) => r.title), busy: inside.filter(isBusy).map((r) => r.title) };
    },

    async renameProjectFolder(chatId, name) {
      const rec = chats.get(chatId);
      if (!rec || rec.kind !== "code" || typeof name !== "string") return refuse("bad request");
      const clean = name.trim();
      const bad = badFolderName(clean);
      if (bad) return refuse(bad);
      const root = await projects.root(rec);
      if (!existsSync(root)) return refuse(`${root} no longer exists. Use “Change project folder…” to find it.`);
      const to = join(dirname(root), clean);
      if (existsSync(to) && !samePath(to, root)) return refuse(`There's already a folder named ${clean} there.`);
      return projects.move(root, to, true);
    },

    async changeProjectFolder(chatId) {
      const rec = chats.get(chatId);
      if (!rec || rec.kind !== "code") return refuse("bad request");
      const root = await projects.root(rec);
      const exists = existsSync(root);
      const to = await pickFolder(
        exists ? `New folder for “${basename(root)}” (files aren't moved)` : `Where is “${basename(root)}” now?`,
        exists ? dirname(root) : findMissing(root).existingParent,
      );
      if (!to || samePath(to, root)) return null;
      return projects.move(root, to, false);
    },

    async moveChat(chatId, toHint) {
      const rec = chats.get(chatId);
      if (!rec || rec.kind !== "code") return refuse("bad request");
      if (isBusy(rec)) return refuse("Wait for this chat to finish its turn first.");
      let to: string | undefined;
      if (toHint === true) {
        to = rec.folderHint;
        if (!to || !existsSync(to)) return refuse("That folder isn't there any more. Choose another one.");
      } else {
        to = await pickFolder(`Move “${rec.title}” to another folder`, rec.folderHint ?? rec.cwd);
        if (!to) return null;
      }
      const wasLive = !!rec.live;
      const res = await projects.moveChat(rec, to);
      if (res?.ok) {
        c.emit({ type: "chat", chatId: rec.chatId, event: { kind: "notice", level: "info", text: `Moved to ${res.to}. The conversation carries on there.` } });
        // Running before: back at once, so its context (other CLAUDE.md files now) is measured again.
        if (wasLive) {
          try {
            chats.ensureLive(rec);
          } catch {
            // it starts with the next message instead, which says what's wrong
          }
        }
      }
      return res;
    },

    async dismissFolderHint(chatId) {
      const rec = chats.get(chatId);
      if (!rec) return fail("no such chat");
      chats.dismissFolderHint(rec);
      return OK;
    },

    async removeWorktree(chatId) {
      const rec = chats.get(chatId);
      if (!rec || rec.kind !== "code") return fail("bad request");
      const wt = await duetWorktree(rec.cwd);
      if (!wt) return fail("This chat isn't working in one of Duet's worktrees.");
      const inside = chats.under(wt.path);
      const busy = inside.filter(isBusy);
      if (busy.length) return fail(`Wait for these chats to finish first: ${busy.map((r) => r.title).join(", ")}`);
      const state = await worktreeState(wt.path);
      if (state.changed) return fail(`${basename(wt.path)} has ${plural(state.changed, "uncommitted change")}. Commit or discard them first.`);

      const { response } = await dialog.showMessageBox(c.window()!, {
        type: "warning",
        title: "Remove worktree",
        message: `Remove the worktree ${basename(wt.path)}?`,
        detail: [
          `The folder ${wt.path} is deleted${state.ignored ? `, including ${plural(state.ignored, "git-ignored item")} (build output, .env files and the like)` : ""}.`,
          inside.length ? `${plural(inside.length, "open chat")} in it will close.` : "",
          `Branch ${wt.branch} is deleted too if it's fully merged; otherwise it's kept with its commits.`,
        ].filter(Boolean).join("\n\n"),
        buttons: ["Remove", "Cancel"],
        defaultId: 1,
        cancelId: 1,
      });
      if (response !== 0) return null;

      chats.freeze(wt.path);
      try {
        for (const r of inside) chats.sleep(r); // their processes hold the folder
        try {
          await whileUnlocked(() => removeWorktree(wt));
        } catch (err) {
          // If git got part way, it can be left listing a worktree whose folder is half gone.
          await pruneWorktrees(wt.main);
          throw err;
        }
        for (const r of inside) chats.remove(r);
        return OK;
      } finally {
        chats.thaw(wt.path);
      }
    },

    async setSettings(patch) {
      const p = (patch ?? {}) as Partial<Settings>;
      const s = { ...store.prefs.settings };
      if (typeof p.allowBypass === "boolean") s.allowBypass = p.allowBypass;
      if (typeof p.remoteImages === "boolean") s.remoteImages = p.remoteImages;
      if (typeof p.idleCloseMinutes === "number" && p.idleCloseMinutes >= 0) s.idleCloseMinutes = Math.min(24 * 60, Math.round(p.idleCloseMinutes));
      if (typeof p.maxLiveChats === "number" && p.maxLiveChats >= 1) s.maxLiveChats = Math.min(20, Math.round(p.maxLiveChats));
      if (typeof p.autoFolderColors === "boolean") s.autoFolderColors = p.autoFolderColors;
      const recolor = s.autoFolderColors !== store.prefs.settings.autoFolderColors;
      store.prefs.settings = s;
      sessions.setAllowBypass(s.allowBypass);
      // Applied before saving, so a failed write can't leave chats in bypass that was just turned off.
      if (!s.allowBypass) await chats.leaveBypass();
      chats.applyCap();
      c.emit({ type: "settings", settings: s });
      if (recolor) chats.recolor();
      store.savePrefs();
      return s;
    },

    async setFolderColor(chatId, color) {
      const rec = chats.get(chatId);
      if (!rec || rec.kind !== "code") return fail("Only project chats have a folder to colour.");
      if (color !== null && color !== "none" && !isHexColor(color)) return fail("bad request");
      // A chat opened a moment ago may not know its project folder yet.
      if (!rec.home) chats.setProject(rec, await projects.of(rec.cwd));
      c.folderColors.pick(rec.home!, color);
      chats.recolor(rec.home);
      return OK;
    },

    async login(profileId) {
      if (!isProfileId(profileId)) return fail("unknown profile");
      const child = profiles.openLogin(profileId);
      // A window that can't even start would otherwise be an uncaught error in the main process.
      child.once("error", (err) => console.error(`[login ${profileId}] couldn't open the login window:`, err.message));
      // Re-check the account once the login window is dismissed.
      child.once("exit", () =>
        void accounts.start(profileId).then(() => {
          if (profiles.getStatus(profileId).signedIn) chats.restartIdle(profileId); // pick up the new login
        }),
      );
      child.unref();
      return OK;
    },

    async searchHistory(query) {
      if (typeof query !== "string" || query.length > 200) return [];
      return historySearch.search(profiles.all().map((p) => p.id), query);
    },

    async exportChat(chatId) {
      const rec = chats.get(chatId);
      const w = c.window();
      if (!rec || !w) return fail("no such chat");
      const sessionId = rec.sessionId;
      if (!sessionId) return fail("Nothing to export yet");
      const messages = await sessions.withProfileFiles(rec.profileId, () => getSessionMessages(sessionId, { dir: rec.cwd }));
      const label = profiles.get(rec.profileId).label;
      const meta = [label, rec.kind === "chat" ? "Chat" : (rec.project ?? rec.cwd), rec.model, `exported ${new Date().toLocaleString()}`].filter(Boolean).join(" · ");
      const markdown = conversationMarkdown(rec.title, meta, transcriptToEvents(messages));
      const safe = rec.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").slice(0, 80).trim() || "conversation";
      // The self-test can't answer a native dialog: it exports into its results folder.
      if (c.selftest) {
        writeFileSync(join(c.appPath, ".selftest", "results", "export.md"), markdown, "utf8");
        return OK;
      }
      const target = await dialog.showSaveDialog(w, {
        title: "Export conversation",
        defaultPath: join(app.getPath("documents"), `${safe}.md`),
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (target.canceled || !target.filePath) return null;
      writeFileSync(target.filePath, markdown, "utf8");
      return OK;
    },

    async artifactUrl(kind, source) {
      if ((kind !== "html" && kind !== "svg" && kind !== "react") || typeof source !== "string" || source.length > 2_000_000) throw new Error("bad artifact");
      return c.artifacts.put(kind, source);
    },

    async saveArtifact(name, source) {
      const w = c.window();
      if (!w || typeof name !== "string" || typeof source !== "string") return fail("bad request");
      const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").slice(0, 100) || "artifact.html";
      const target = await dialog.showSaveDialog(w, { title: "Save artifact", defaultPath: join(app.getPath("documents"), safe) });
      if (target.canceled || !target.filePath) return null;
      writeFileSync(target.filePath, source, "utf8");
      return OK;
    },

    async mcpStatus(chatId) {
      const live = chats.get(chatId)?.live;
      if (!live) return null;
      const list = await live.mcpStatus();
      return list.map((s) => ({ name: s.name, status: s.status, scope: s.scope, error: s.error, tools: (s.tools ?? []).map((t) => t.name) }));
    },

    async mcpAction(chatId, server, action) {
      const live = chats.get(chatId)?.live;
      if (!live || typeof server !== "string") return fail("Start the chat first");
      if (action === "reconnect") return guarded(() => live.reconnectMcp(server));
      if (action === "enable" || action === "disable") return guarded(() => live.toggleMcp(server, action === "enable"));
      return fail("unknown action");
    },

    async taskOutput(chatId, taskId) {
      const rec = chats.get(chatId);
      if (!rec?.tasks || typeof taskId !== "string" || !rec.tasks.has(taskId)) return null;
      return rec.tasks.output(taskId);
    },

    async stopTask(chatId, taskId) {
      const rec = chats.get(chatId);
      if (!rec?.live || !rec.tasks || typeof taskId !== "string" || !rec.tasks.has(taskId)) return fail("no such task");
      return guarded(() => rec.live!.stopTask(taskId));
    },

    async copyText(text) {
      if (typeof text !== "string" || text.length > 5_000_000) return fail("nothing to copy");
      await clipboard.writeText(text);
      return OK;
    },

    async openExternal(url) {
      if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return fail("only http(s) links open externally");
      await shell.openExternal(url);
      return OK;
    },
  };
}

/** The file extension for an image's media type. */
const IMAGE_EXT_OF: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp", "image/svg+xml": "svg", "image/avif": "avif", "image/apng": "png",
};
const MAX_IMAGE_URL = 64 * 1024 * 1024;

/** What the page sends about an image it shows: data: URLs only (the page never names anything else to read). */
function validImageRef(v: unknown): v is ImageRef {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  const dataUrl = (x: unknown) => typeof x === "string" && x.length <= MAX_IMAGE_URL && /^data:image\//i.test(x);
  const optString = (x: unknown) => x === undefined || (typeof x === "string" && x.length <= 4096);
  return dataUrl(r.src) && (r.png === undefined || dataUrl(r.png)) && optString(r.name) && optString(r.path) && optString(r.href);
}

/** The bytes of an image data: URL (base64, or URL-encoded text for SVG). */
function decodeImageDataUrl(src: string): { buf: Buffer; mediaType: string } | undefined {
  const m = /^data:(image\/[\w.+-]+)((?:;[^,]*)?),(.*)$/is.exec(src);
  if (!m) return undefined;
  try {
    const buf = /;base64/i.test(m[2]!) ? Buffer.from(m[3]!, "base64") : Buffer.from(decodeURIComponent(m[3]!), "utf8");
    return buf.length ? { buf, mediaType: m[1]!.toLowerCase() } : undefined;
  } catch {
    return undefined;
  }
}

/** A file name for an image with no file of its own: from its web address, else its caption. */
function imageBaseName(image: ImageRef): string {
  if (image.href) {
    try {
      const last = decodeURIComponent(new URL(image.href).pathname).split("/").filter(Boolean).pop();
      if (last) return last.replace(/\.[a-z0-9]{1,5}$/i, "");
    } catch {
      // not a URL after all: fall through to the caption
    }
  }
  const name = image.name?.trim();
  return name && !/^image( \d+)?$/i.test(name) ? name.replace(/\.[a-z0-9]{1,5}$/i, "") : `Image ${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}`;
}

/** One ipcMain handler per channel, answering only our own window. Errors are logged, then answered. */
export function registerIpc(handlers: Handlers, window: () => BrowserWindow | undefined): void {
  for (const [name, handler] of Object.entries(handlers) as [Channel, Handlers[Channel]][]) {
    ipcMain.handle(invokeChannel(name), async (event, ...args) => {
      if (event.sender !== window()?.webContents) throw new Error("unexpected sender");
      try {
        return await handler(...args);
      } catch (err) {
        console.error(`[ipc ${name}]`, err);
        const answer = ON_ERROR[name] as ((e: string) => unknown) | undefined;
        if (answer) return answer(errorOf(err));
        throw new Error(errorOf(err));
      }
    });
  }
}
