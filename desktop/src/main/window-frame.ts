// The portal and setup windows' frame on macOS: no title bar, the traffic lights on the 52px toolbar row the pages
// draw (frontend `styles/shell.css`, `desktop/src/setup/setup.css`), and optional native sidebar vibrancy.
import type { BrowserWindowConstructorOptions } from "electron";
import { portalTitleBar, VIBRANCY_ARG } from "../shared/portal-api.ts";

/** Centres the lights (about 14pt tall) on the 52px row; they end near x 78, which the pages leave free. */
export const TRAFFIC_LIGHTS = { x: 20, y: 19 } as const;

const LIGHT_CANVAS = "#faf9fe";
const DARK_CANVAS = "#161223";

/**
 * Native vibrancy under the portal's side panel is opt-in (`SAURI_NATIVE_VIBRANCY=1`) until it is checked on a real
 * Mac: by default the window stays opaque and the panel uses the CSS glass.
 */
export function nativeVibrancy(platform: string, env: Record<string, string | undefined>): boolean {
  return platform === "darwin" && env.SAURI_NATIVE_VIBRANCY === "1";
}

export function portalWindowFrame(platform: string, vibrancy: boolean): Partial<BrowserWindowConstructorOptions> {
  if (portalTitleBar(platform) !== "inset") return { backgroundColor: LIGHT_CANVAS };
  const frame: Partial<BrowserWindowConstructorOptions> = {
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { ...TRAFFIC_LIGHTS },
    backgroundColor: LIGHT_CANVAS,
  };
  if (!vibrancy) return frame;
  // A transparent window lets the material show where the page is transparent (only the side panel).
  return { ...frame, backgroundColor: "#00000000", vibrancy: "sidebar", visualEffectState: "followWindow" };
}

/** The arguments the portal's preload reads to tell the page about the vibrancy. */
export function portalPreloadArguments(vibrancy: boolean): string[] {
  return vibrancy ? [VIBRANCY_ARG] : [];
}

export function setupWindowFrame(platform: string, dark: boolean): Partial<BrowserWindowConstructorOptions> {
  const backgroundColor = dark ? DARK_CANVAS : LIGHT_CANVAS;
  return platform === "darwin"
    ? { titleBarStyle: "hiddenInset", trafficLightPosition: { ...TRAFFIC_LIGHTS }, backgroundColor }
    : { backgroundColor };
}
