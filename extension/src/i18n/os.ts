/** Which system the texts name: the Mac's own names, or Windows' and Linux's. */
export type OsFamily = "mac" | "windows" | "linux";

type Tree = { [key: string]: string | Tree };

/**
 * The family of a platform name from Chrome (`navigator.userAgentData.platform` such as "macOS", "Windows", "Linux",
 * or `navigator.platform` such as "MacIntel", "Win32", "Linux x86_64"). Unknown names keep the Mac texts.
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

/** The system Chrome runs on; read synchronously so the texts are right before the first render. */
export function currentOs(): OsFamily {
  if (typeof navigator === "undefined") return "mac";
  const browser = navigator as NavigatorWithUaData;
  return osFamilyOf(browser.userAgentData?.platform || browser.platform);
}

/** `key_windows` and `key_linux` replace `key` on that system; on a Mac the tree is returned unchanged. */
export function withOsForms<T extends Tree>(tree: T, os: OsFamily): T {
  const out: Tree = {};
  for (const [key, value] of Object.entries(tree)) {
    const variant = os === "mac" ? undefined : tree[`${key}_${os}`];
    out[key] = typeof value !== "string" ? withOsForms(value, os) : typeof variant === "string" ? variant : value;
  }
  return out as T;
}
