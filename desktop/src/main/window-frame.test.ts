import { describe, expect, it } from "vitest";
import { VIBRANCY_ARG } from "../shared/portal-api.ts";
import { nativeVibrancy, portalPreloadArguments, portalWindowFrame, setupWindowFrame, TRAFFIC_LIGHTS } from "./window-frame.ts";

describe("portal window frame", () => {
  it("hides the title bar on macOS and centres the traffic lights on the 52px toolbar row", () => {
    expect(portalWindowFrame("darwin", false)).toEqual({
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 20, y: 19 },
      backgroundColor: "#faf9fe",
    });
    // About 14pt lights centred on 52px.
    expect(TRAFFIC_LIGHTS.y + 7).toBeCloseTo(52 / 2, 0);
  });

  it("keeps the system's title bar elsewhere", () => {
    expect(portalWindowFrame("win32", true)).toEqual({ backgroundColor: "#faf9fe" });
    expect(portalWindowFrame("linux", false)).not.toHaveProperty("vibrancy");
  });

  it("asks for the native sidebar material only when the flag is on, on a Mac", () => {
    expect(nativeVibrancy("darwin", {})).toBe(false);
    expect(nativeVibrancy("darwin", { SAURI_NATIVE_VIBRANCY: "0" })).toBe(false);
    expect(nativeVibrancy("win32", { SAURI_NATIVE_VIBRANCY: "1" })).toBe(false);
    expect(nativeVibrancy("darwin", { SAURI_NATIVE_VIBRANCY: "1" })).toBe(true);
    expect(portalWindowFrame("darwin", true)).toMatchObject({
      vibrancy: "sidebar",
      visualEffectState: "followWindow",
      backgroundColor: "#00000000",
      titleBarStyle: "hiddenInset",
    });
  });

  it("tells the preload about the vibrancy only when it is on", () => {
    expect(portalPreloadArguments(false)).toEqual([]);
    expect(portalPreloadArguments(true)).toEqual([VIBRANCY_ARG]);
  });
});

describe("setup window frame", () => {
  it("has no title bar on macOS and paints the canvas of the system theme before the page loads", () => {
    expect(setupWindowFrame("darwin", false)).toEqual({
      titleBarStyle: "hiddenInset", trafficLightPosition: { x: 20, y: 19 }, backgroundColor: "#faf9fe",
    });
    expect(setupWindowFrame("darwin", true).backgroundColor).toBe("#161223");
    expect(setupWindowFrame("linux", false)).toEqual({ backgroundColor: "#faf9fe" });
  });
});
