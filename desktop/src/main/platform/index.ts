// The platform this process runs on. Linux gets its own implementation in a later unit.
import { mac } from "./mac.ts";
import { type Platform, PlatformError } from "./types.ts";
import { win } from "./win.ts";

export { mac } from "./mac.ts";
export { win } from "./win.ts";
export * from "./types.ts";

export function platformFor(os: NodeJS.Platform): Platform {
  if (os === "darwin") return mac;
  if (os === "win32") return win;
  if (os === "linux") throw new PlatformError("not_implemented_on_linux");
  throw new PlatformError("unsupported_platform", os);
}

export function currentPlatform(): Platform {
  return platformFor(process.platform);
}
