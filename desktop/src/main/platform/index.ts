// The platform this process runs on.
import { linux } from "./linux.ts";
import { mac } from "./mac.ts";
import { type Platform, PlatformError } from "./types.ts";
import { win } from "./win.ts";

export { linux } from "./linux.ts";
export { mac } from "./mac.ts";
export { win } from "./win.ts";
export * from "./types.ts";

export function platformFor(os: NodeJS.Platform): Platform {
  if (os === "darwin") return mac;
  if (os === "win32") return win;
  if (os === "linux") return linux;
  throw new PlatformError("unsupported_platform", os);
}

export function currentPlatform(): Platform {
  return platformFor(process.platform);
}

/** Spawn options that keep a console program's window hidden on Windows; empty elsewhere, so other options stay as they were. */
export function hideWindow(platform: Platform): { windowsHide?: true } {
  return platform.serviceSpawn.windowsHide ? { windowsHide: true } : {};
}
