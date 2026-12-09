// How Windows reads another process's program and command line. Shared with pg-watch, which runs as a plain script
// (Node's type stripping), so this file uses Node's built-ins only.
import path from "node:path";

function systemRoot(env: NodeJS.ProcessEnv): string {
  for (const name of ["SYSTEMROOT", "WINDIR"]) {
    const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name && env[candidate]);
    if (key) return env[key] as string;
  }
  return "C:\\Windows";
}

/**
 * A process's program and command line ("<program> <command line>") from WMI, asked through .NET with no cmdlet: a
 * cmdlet such as Get-CimInstance makes PowerShell load its modules, 20 to 30 s from the services' short environment.
 * null for a PID that is not a positive integer.
 */
export function winCommandLineQuery(pid: number, env: NodeJS.ProcessEnv): { command: string; args: string[] } | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const script = [
    "[void][Reflection.Assembly]::LoadWithPartialName('System.Management')",
    `$query = 'SELECT ExecutablePath, CommandLine FROM Win32_Process WHERE ProcessId=${pid}'`,
    "foreach ($p in [System.Management.ManagementObjectSearcher]::new($query).Get()) { [string]$p['ExecutablePath'] + ' ' + [string]$p['CommandLine'] }",
  ].join("; ");
  return {
    command: path.win32.join(systemRoot(env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-Command", script],
  };
}
