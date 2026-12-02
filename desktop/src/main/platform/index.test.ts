import path from "node:path";
import { describe, expect, it } from "vitest";
import { portPlan, portsToCheck } from "../ports.ts";
import { postgresPort, startupPortsToCheck } from "../services.ts";
import { currentPlatform, mac, PlatformError, platformFor, win } from "./index.ts";

describe("platform selection", () => {
  it.each([
    ["darwin", mac],
    ["win32", win],
    // Linux keeps the POSIX behaviour it had before the layer until platform/linux.ts exists.
    ["linux", mac],
  ] as const)("%s", (os, expected) => {
    expect(platformFor(os)).toBe(expected);
  });

  it.each([
    ["freebsd", "unsupported_platform"],
  ] as const)("%s throws %s", (os, code) => {
    let error: unknown;
    try {
      platformFor(os);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(PlatformError);
    expect((error as PlatformError).code).toBe(code);
  });

  it.runIf(process.platform === "darwin")("picks macOS on this Mac", () => {
    expect(currentPlatform()).toBe(mac);
  });
});

describe("mac platform object", () => {
  it("keeps the socket, process groups and ':' lists", () => {
    expect(mac.path).toBe(path.posix);
    expect(mac.database).toEqual({ transport: "socket" });
    expect(mac.serviceSpawn).toEqual({ detached: true, windowsHide: false, stdin: "ignore" });
    expect(mac.killGroupAfterExit).toBe(true);
    expect(mac.pathListSeparator).toBe(":");
    expect(mac.ownedRoots(mac.appPaths({ dev: false, home: "/Users/ana", env: {} }))).toEqual(["/Users/ana/Library"]);
  });

  it("checks only the port block, and names the socket after 5432", () => {
    expect(startupPortsToCheck(portPlan(18100), mac)).toEqual(portsToCheck(portPlan(18100)));
    expect(postgresPort(portPlan(18100), mac)).toBe(5432);
    expect(postgresPort(portPlan(18100), win)).toBe(18106);
  });

  it("registers the login item through Electron's app", () => {
    const seen: unknown[] = [];
    mac.setLaunchAtLogin(true, { setLoginItemSettings: (settings) => seen.push(settings) });
    mac.setLaunchAtLogin(false, { setLoginItemSettings: (settings) => seen.push(settings) });
    expect(seen).toEqual([{ openAtLogin: true }, { openAtLogin: false }]);
  });

  it("finds an app's code in Contents/Resources and checks Info.plist", () => {
    expect(mac.update.resourcesDir("/Applications/Sauri.app")).toBe("/Applications/Sauri.app/Contents/Resources");
    expect(mac.update.bundleMarker("/Applications/Sauri.app")).toBe("/Applications/Sauri.app/Contents/Info.plist");
  });
});
