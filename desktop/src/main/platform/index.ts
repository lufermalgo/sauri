// The platform this process runs on.
import { mac } from "./mac.ts";
import { type Platform, PlatformError } from "./types.ts";
import { win } from "./win.ts";

export { mac } from "./mac.ts";
export { win } from "./win.ts";
export * from "./types.ts";

export function platformFor(os: NodeJS.Platform): Platform {
  if (os === "darwin") return mac;
  if (os === "win32") return win;
  // Until platform/linux.ts lands, Linux keeps the POSIX behaviour it had before this layer existed.
  if (os === "linux") return mac;
  throw new PlatformError("unsupported_platform", os);
}

export function currentPlatform(): Platform {
  return platformFor(process.platform);
}
