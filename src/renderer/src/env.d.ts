import type { DuetApi } from "../../shared/ipc";

declare global {
  interface Window {
    duet: DuetApi;
  }
}
