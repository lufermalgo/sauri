// Which operating system the texts name (Finder, File Explorer, the Trash or the Recycle Bin, the menu bar or the tray).
export type OsFamily = "mac" | "windows" | "linux";

/** `process.platform` to the family; anything else keeps today's Mac texts. */
export function osFamily(platform: string): OsFamily {
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return "mac";
}
