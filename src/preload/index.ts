// Runs in the sandboxed renderer's isolated world. Exposes only the typed channels in
// shared/ipc.ts; the page never gets ipcRenderer, Node or the environment.
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import { EVENT_CHANNEL, INVOKE_CHANNELS, invokeChannel, type DuetApi, type LocalApi, type MainEvent } from "../shared/ipc.js";

const api = Object.fromEntries(
  INVOKE_CHANNELS.map((name) => [name, (...args: unknown[]) => ipcRenderer.invoke(invokeChannel(name), ...args)]),
) as Omit<DuetApi, LocalApi>;

const exposed: DuetApi = {
  ...api,
  onEvent(listener) {
    const wrapped = (_e: IpcRendererEvent, event: MainEvent) => listener(event);
    ipcRenderer.on(EVENT_CHANNEL, wrapped);
    return () => ipcRenderer.off(EVENT_CHANNEL, wrapped);
  },
  pathForFile: (file) => webUtils.getPathForFile(file),
};

contextBridge.exposeInMainWorld("duet", exposed);
