import { spawn, type SpawnOptions } from "node:child_process";
import type { AfterExitCommand } from "./types.ts";

/**
 * Starts a command that outlives this process. A hidden one is not detached: on Windows a detached cmd.exe has no
 * console, so every console program it runs would open a window of its own.
 */
export function startAfterExit(command: AfterExitCommand): void {
  const options: SpawnOptions = command.hidden
    ? {
        stdio: "ignore",
        windowsHide: true,
        ...(command.verbatimArguments ? { windowsVerbatimArguments: true } : {}),
        ...(command.cwd ? { cwd: command.cwd } : {}),
      }
    : { detached: true, stdio: "ignore" };
  const child = spawn(command.command, command.args, options);
  child.once("error", () => undefined);
  child.unref();
}

/**
 * Runs a command to completion and returns its exit code and stdout; stderr is dropped. `windowsHide` is passed only
 * when asked (Windows), so the macOS spawn options stay exactly as they were.
 */
export function run(
  command: string,
  args: string[],
  opts: { windowsHide?: boolean } = {},
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "ignore"],
      ...(opts.windowsHide ? { windowsHide: true } : {}),
    });
    const out: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.once("error", () => resolve({ code: null, stdout: "" }));
    child.once("close", (code) => resolve({ code, stdout: Buffer.concat(out).toString("utf8") }));
  });
}
