// Updates. The installed app checks this repo's GitHub releases (package.json's "publish"; CI
// publishes each new version) when it starts, every few hours, and whenever Settings' "Check for
// updates" asks; it downloads a newer installer in the background, and installs it from the
// banner's Restart, or else silently the next time Duet quits. The repo is public, so no token is
// needed or kept. Dev runs and the self-test never check.
import { app } from "electron";
import electronUpdater from "electron-updater";
import type { UpdateCheck } from "../shared/ipc.js";

const { autoUpdater } = electronUpdater;
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

/** The first line of an updater error (they can run on with HTTP headers and stacks). */
const firstLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim();

export class Updater {
  /** The downloaded version waiting to be installed, if any. */
  ready?: string;
  /** A newer version being downloaded. */
  private downloading?: string;
  private started = false;

  constructor(private readonly onReady: (version: string) => void) {}

  start(): void {
    if (!app.isPackaged) return;
    this.started = true;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on("update-available", (info) => (this.downloading = info.version));
    autoUpdater.on("update-downloaded", (info) => {
      this.downloading = undefined;
      this.ready = info.version;
      this.onReady(info.version);
    });
    // Offline or GitHub unreachable: say nothing in the window, try again at the next check.
    autoUpdater.on("error", (err) => {
      this.downloading = undefined;
      console.warn("[update]", err.message);
    });
    const check = () => {
      if (!this.ready) autoUpdater.checkForUpdates().catch((err: Error) => console.warn("[update] check:", err.message));
    };
    check();
    setInterval(check, CHECK_EVERY_MS).unref();
  }

  /**
   * A check asked for from Settings, answered with what it found. A newer version downloads in the
   * background and, once it's in, shows the banner like one the timed checks found.
   */
  async checkNow(): Promise<UpdateCheck> {
    if (!this.started) return { state: "off" };
    if (this.ready) return { state: "ready", version: this.ready };
    if (this.downloading) return { state: "downloading", version: this.downloading };
    try {
      const found = await autoUpdater.checkForUpdates();
      if (!found) return { state: "off" };
      if (this.ready) return { state: "ready", version: this.ready }; // it finished while we asked
      if (found.isUpdateAvailable) return { state: "downloading", version: found.updateInfo.version };
      return { state: "latest", version: app.getVersion() };
    } catch (err) {
      return { state: "error", error: firstLine(err) };
    }
  }

  /** Runs the downloaded installer silently, quits, and starts the new version when it's done. */
  install(): void {
    if (this.ready) autoUpdater.quitAndInstall(true, true);
  }
}
