// Open at login (Requirement 8.3): off by default, only for the installed app.
import { app } from "electron";
import { currentPlatform, type Platform } from "./platform/index.ts";

export function setLaunchAtLogin(on: boolean, platform: Platform = currentPlatform()): void {
  // A development run would register the bare Electron binary as a login item.
  if (!app.isPackaged) return;
  platform.setLaunchAtLogin(on, app);
}
