// Updates. The installed app checks this repo's GitHub releases (package.json's "publish"; CI
// publishes each new version) when it starts and every few hours, downloads a newer installer
// in the background, and installs it from the banner's Restart, or else silently the next time
// Duet quits. The repo is public, so no token is needed or kept.
// Dev runs and the self-test never check.
import { app } from "electron";
import electronUpdater from "electron-updater";

const { autoUpdater } = electronUpdater;
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

export class Updater {
  /** The downloaded version waiting to be installed, if any. */
  ready?: string;

  constructor(private readonly onReady: (version: string) => void) {}

  start(): void {
    if (!app.isPackaged) return;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on("update-downloaded", (info) => {
      this.ready = info.version;
      this.onReady(info.version);
    });
    // Offline or GitHub unreachable: say nothing in the window, try again at the next check.
    autoUpdater.on("error", (err) => console.warn("[update]", err.message));
    const check = () => {
      if (!this.ready) autoUpdater.checkForUpdates().catch((err: Error) => console.warn("[update] check:", err.message));
    };
    check();
    setInterval(check, CHECK_EVERY_MS).unref();
  }

  /** Runs the downloaded installer silently, quits, and starts the new version when it's done. */
  install(): void {
    if (this.ready) autoUpdater.quitAndInstall(true, true);
  }
}
