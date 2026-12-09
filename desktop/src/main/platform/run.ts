import { spawn, spawnSync } from "node:child_process";
import type { AfterExitCommand } from "./types.ts";

/**
 * Starts a command that outlives this process. A hidden one (Windows) is a launcher that starts the real helper and
 * ends at once: it runs to completion here, because Node's children sit in a job that Windows kills with Sauri and a
 * detached PowerShell has no console to run in; what the launcher starts is outside that job (winAfterExitLauncher).
 */
export function startAfterExit(command: AfterExitCommand): string {
  if (command.hidden) {
    // "" once the launcher has started the helper, else why not (a policy that blocks PowerShell, a timeout…).
    const result = spawnSync(command.command, command.args, {
      stdio: "ignore",
      windowsHide: true,
      timeout: 60_000,
      ...(command.verbatimArguments ? { windowsVerbatimArguments: true } : {}),
      ...(command.cwd ? { cwd: command.cwd } : {}),
      ...(command.env ? { env: { ...process.env, ...command.env } } : {}),
    });
    if (result.error) return result.error.message;
    return result.status === 0 ? "" : `the launcher ended with ${result.status ?? result.signal}`;
  }
  const child = spawn(command.command, command.args, { detached: true, stdio: "ignore" });
  child.once("error", () => undefined);
  child.unref();
  return "";
}

/**
 * Runs a command to completion and returns its exit code and stdout; stderr is dropped. `windowsHide` is passed only
 * when asked (Windows), so the macOS spawn options stay exactly as they were.
 */
export function run(
  command: string,
  args: string[],
  opts: { windowsHide?: boolean; env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "ignore"],
      ...(opts.windowsHide ? { windowsHide: true } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
    const out: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.once("error", () => resolve({ code: null, stdout: "" }));
    child.once("close", (code) => resolve({ code, stdout: Buffer.concat(out).toString("utf8") }));
  });
}
