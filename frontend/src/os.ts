import { desktopBridge, type OsFamily } from "./desktop-bridge";

export type { OsFamily };

const FAMILIES: readonly OsFamily[] = ["mac", "windows", "linux"];

/**
 * The family of a platform name from the browser (`navigator.userAgentData.platform` such as "macOS", "Windows",
 * "Linux", or `navigator.platform` such as "MacIntel", "Win32", "Linux x86_64"). Unknown names keep the Mac texts.
 */
export function osFamilyOf(platform: string | null | undefined): OsFamily {
  const name = (platform ?? "").toLowerCase();
  if (/mac|darwin|iphone|ipad/.test(name)) return "mac";
  if (/win/.test(name)) return "windows";
  if (/linux|x11|cros|chrome os|android/.test(name)) return "linux";
  return "mac";
}

interface NavigatorWithUaData {
  userAgentData?: { platform?: string };
  platform?: string;
}

/** The system whose names the portal's texts use: the desktop app says it; in a browser, the browser does. */
export function currentOs(): OsFamily {
  const fromApp = desktopBridge()?.os;
  if (fromApp && FAMILIES.includes(fromApp)) return fromApp;
  if (typeof navigator === "undefined") return "mac";
  const browser = navigator as NavigatorWithUaData;
  return osFamilyOf(browser.userAgentData?.platform || browser.platform);
}
