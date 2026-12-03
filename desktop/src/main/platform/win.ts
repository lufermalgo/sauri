// Windows: data under %LOCALAPPDATA%\Sauri (D5), PostgreSQL on loopback TCP (D6), services stopped through stdin
// (D2/D3), private folders by ACL (D11), updates through the verified installer (D10) and the uninstall's second
// pass. Every console program runs hidden from System32 by absolute path.
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run, startAfterExit } from "./run.ts";
import {
  type AfterExitCommand,
  type AppPaths,
  type Platform,
  PlatformError,
  type PortRange,
  type UpdateStrategy,
} from "./types.ts";

const w = path.win32;

/** The only parent variables a service inherits (design section 3, Requirement 8.5). */
export const WIN_INHERITED_VARIABLES = [
  "SYSTEMROOT",
  "WINDIR",
  "SYSTEMDRIVE",
  "USERPROFILE",
  "USERNAME",
  "USERDOMAIN",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "TEMP",
  "TMP",
  "PATHEXT",
  "COMSPEC",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
] as const;

/** NSIS (electron-builder) puts this next to Sauri.exe; the updater keeps it, the uninstall runs it. */
export const UNINSTALLER = "Uninstall Sauri.exe";
/** The per-user uninstall entries, where NSIS records InstallLocation and DisplayVersion. */

/** Windows variable names ignore case; a plain copy of the environment does not, so look them up by hand. */
export function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const wanted = name.toUpperCase();
  for (const key of Object.keys(env)) {
    const value = env[key];
    if (key.toUpperCase() === wanted && value) return value;
  }
  return undefined;
}

function systemRoot(env: NodeJS.ProcessEnv): string {
  return readEnv(env, "SYSTEMROOT") ?? readEnv(env, "WINDIR") ?? "C:\\Windows";
}

/** A System32 program by absolute path: never one found first on PATH. */
export function system32(env: NodeJS.ProcessEnv, program: string): string {
  return w.join(systemRoot(env), "System32", program);
}

function localAppData(env: NodeJS.ProcessEnv): string {
  return readEnv(env, "LOCALAPPDATA") ?? w.join(readEnv(env, "USERPROFILE") ?? os.homedir(), "AppData", "Local");
}

const validPid = (pid: number) => Number.isInteger(pid) && pid > 0;

let report: (text: string) => void = () => undefined;

/** PowerShell's CIM query for a process's command line; null for a PID that is not a positive integer. */
export function winCommandLineQuery(pid: number, env: NodeJS.ProcessEnv): { command: string; args: string[] } | null {
  if (!validPid(pid)) return null;
  return {
    command: w.join(systemRoot(env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
    ],
  };
}

/** `taskkill /PID <pid> /T /F`: the process and every descendant (design D3). */
export function winForceStopCommand(pid: number, env: NodeJS.ProcessEnv): { command: string; args: string[] } | null {
  if (!validPid(pid)) return null;
  return { command: w.join(systemRoot(env), "System32", "taskkill.exe"), args: ["/PID", String(pid), "/T", "/F"] };
}

// --- private folders (D11) -------------------------------------------------------------------------------------

/** The SID in `whoami /user /fo csv /nh` output (`"pc\ana","S-1-5-21-…"`), or null. */
export function parseWhoamiSid(text: string): string | null {
  return /"(S-1-\d+(?:-\d+)+)"/.exec(text)?.[1] ?? null;
}

/** Only this user, with nothing inherited from the parent folder; files and subfolders inherit the same. */
export function winPrivateDirCommand(dir: string, sid: string, env: NodeJS.ProcessEnv): { command: string; args: string[] } {
  return { command: system32(env, "icacls.exe"), args: [dir, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`] };
}

let userSid: string | null = null;

function currentUserSid(env: NodeJS.ProcessEnv): string {
  if (userSid) return userSid;
  const out = execFileSync(system32(env, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  const sid = parseWhoamiSid(out);
  if (!sid) throw new Error("whoami gave no SID");
  userSid = sid;
  return sid;
}

/** Forgets the cached SID (tests). */
export function resetUserSid(): void {
  userSid = null;
}

// --- reserved ports (Requirement 9.2) --------------------------------------------------------------------------

/**
 * The ranges in `netsh interface ipv4 show excludedportrange protocol=tcp`: lines of a start and an end port, an
 * administered range marked with "*". Headers and notes (translated with the system language) are skipped.
 */
export function parseExcludedPortRanges(text: string): PortRange[] {
  const ranges: PortRange[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d{1,5})\s+(\d{1,5})(?:\s+\*)?\s*$/.exec(line);
    if (!match) continue;
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (start <= end && end <= 65535) ranges.push({ start, end });
  }
  return ranges;
}

export function winExcludedPortsCommand(env: NodeJS.ProcessEnv): { command: string; args: string[] } {
  return { command: system32(env, "netsh.exe"), args: ["interface", "ipv4", "show", "excludedportrange", "protocol=tcp"] };
}

// --- helper scripts --------------------------------------------------------------------------------------------

/** A value inside a .cmd file's `set "NAME=value"`: `%` doubled; a quote or a line break cannot be carried. */
export function cmdValue(value: string): string {
  if (/["\r\n]/.test(value)) throw new PlatformError("unsafe_path", value);
  return value.replace(/%/g, "%%");
}

/** cmd.exe reads a batch file in the console code page: UTF-8 first, so non-ASCII user names survive. */
function scriptHeader(env: NodeJS.ProcessEnv): string[] {
  return [
    "@echo off",
    `"${system32(env, "chcp.com")}" 65001 >nul`,
    "setlocal EnableExtensions DisableDelayedExpansion",
  ];
}

/** Waits until `pid` is gone (at most about five minutes, then goes on: a recycled PID must not block forever). */
function waitForPid(pid: number, env: NodeJS.ProcessEnv): string[] {
  return [
    "set /a WAITED=0",
    ":wait",
    `"${system32(env, "tasklist.exe")}" /FI "PID eq ${pid}" /NH 2>nul | "${system32(env, "find.exe")}" "${pid}" >nul`,
    "if errorlevel 1 goto closed",
    "set /a WAITED+=1",
    "if %WAITED% geq 300 goto closed",
    `"${system32(env, "PING.EXE")}" -n 2 127.0.0.1 >nul`,
    "goto wait",
    ":closed",
  ];
}

const crlf = (lines: string[]) => `${lines.join("\r\n")}\r\n`;

/**
 * The uninstall's second pass: waits for `pid`, removes each target unless it is a link or junction (its
 * attributes carry "l"; `rmdir /s` never follows one inside the tree), then runs the app's own uninstaller.
 */
export function winSweepScript(input: { pid: number; targets: string[]; appDir?: string; env: NodeJS.ProcessEnv }): string {
  if (!validPid(input.pid)) throw new PlatformError("unsafe_path", String(input.pid));
  const lines = [...scriptHeader(input.env), ...waitForPid(input.pid, input.env)];
  for (const target of input.targets) lines.push(`set "TARGET=${cmdValue(target)}"`, "call :remove");
  if (input.appDir) {
    const uninstaller = w.join(input.appDir, UNINSTALLER);
    lines.push(`set "TARGET=${cmdValue(uninstaller)}"`, 'if exist "%TARGET%" "%TARGET%" /S');
  }
  lines.push(
    '(goto) 2>nul & del /f /q "%~f0"',
    ":remove",
    'set "ATTR="',
    'for %%I in ("%TARGET%") do set "ATTR=%%~aI"',
    "if not defined ATTR goto :eof",
    'if not "%ATTR:l=%"=="%ATTR%" goto :eof',
    'if /i "%ATTR:~0,1%"=="d" (rmdir /s /q "%TARGET%") else (del /f /q "%TARGET%")',
    "goto :eof",
  );
  return crlf(lines);
}

/** `cmd.exe /d /s /c ""<script>""`, the quoting Node itself uses for a shell command on Windows. */
export function winScriptCommand(script: string, cwd: string, env: NodeJS.ProcessEnv): AfterExitCommand {
  return {
    command: system32(env, "cmd.exe"),
    args: ["/d", "/s", "/c", `""${script}""`],
    hidden: true,
    verbatimArguments: true,
    cwd,
  };
}

/**
 * Starts a helper script that must outlive Sauri. Node puts its children in a job that Windows kills when Sauri exits,
 * but what they start is not in it (the job lets them break away). So a hidden PowerShell, run to completion by
 * startAfterExit, starts the script in a console of its own that has no window (CreateNoWindow) and ends at once.
 */
export function winAfterExitLauncher(script: string, cwd: string, env: NodeJS.ProcessEnv): AfterExitCommand {
  const inner = winScriptCommand(script, cwd, env);
  // Paths travel as environment variables, never inside the command: no quoting to get wrong (O’Neil, ‘ ‚ ‛).
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "$i = [System.Diagnostics.ProcessStartInfo]::new()",
    "$i.FileName = $env:SAURI_LAUNCH_PROGRAM",
    `$i.Arguments = '/d /s /c ""' + $env:SAURI_LAUNCH_SCRIPT + '""'`,
    "$i.WorkingDirectory = $env:SAURI_LAUNCH_FOLDER",
    "$i.UseShellExecute = $false",
    "$i.CreateNoWindow = $true",
    "[void][System.Diagnostics.Process]::Start($i)",
  ].join("; ");
  return {
    command: w.join(systemRoot(env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
    hidden: true,
    cwd,
    env: { SAURI_LAUNCH_PROGRAM: inner.command, SAURI_LAUNCH_SCRIPT: script, SAURI_LAUNCH_FOLDER: cwd },
  };
}

// --- updater (D10) ---------------------------------------------------------------------------------------------

/** The version electron-builder writes into the installer's version resource ("0.3.0", or "0.3.0.0"), or null. */
async function installerVersion(file: string): Promise<string | null> {
  const powershell = w.join(systemRoot(process.env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // The path travels as an environment variable: no quoting to get wrong.
  const query = "(Get-Item -LiteralPath $env:SAURI_INSTALLER).VersionInfo.ProductVersion";
  const result = await run(powershell, ["-NoProfile", "-NonInteractive", "-Command", query], {
    windowsHide: true,
    env: { ...process.env, SAURI_INSTALLER: file },
  });
  const match = result.code === 0 ? /^(\d+\.\d+\.\d+)(?:\.0)?$/.exec(result.stdout.trim()) : null;
  return match ? match[1] : null;
}

/** Waits for Sauri to exit, then runs the installer: it closes a Sauri it finds running, so it must not find one. */
export function winInstallerScript(input: { pid: number; installer: string; env: NodeJS.ProcessEnv }): string {
  if (!validPid(input.pid)) throw new PlatformError("unsafe_path", String(input.pid));
  return crlf([
    ...scriptHeader(input.env),
    ...waitForPid(input.pid, input.env),
    `set "INSTALLER=${cmdValue(input.installer)}"`,
    'start "" "%INSTALLER%"',
    '(goto) 2>nul & del /f /q "%~f0"',
  ]);
}

/**
 * The verified installer is the staged update (D10): Sauri stops in order and quits, the per-user NSIS installer
 * replaces the app and opens it, and that start migrates the data (migrateOnStart).
 */
const update: UpdateStrategy = {
  install: "installer",
  assetName: (version) => `Sauri-${version}-win-x64.exe`,
  unpack: async (file) => (fs.existsSync(file) ? file : null),
  stagedVersion: installerVersion,
  bundleMarker: (file) => file,
  resourcesDir: (file) => w.join(w.dirname(file), "resources"),
  swap: async () => {
    throw new PlatformError("unsupported_platform", "Windows installs updates with its installer");
  },
  async openInstaller(file) {
    try {
      const env = process.env;
      const temp = readEnv(env, "TEMP") ?? os.tmpdir();
      const script = w.join(temp, `sauri-install-${process.pid}.cmd`);
      fs.writeFileSync(script, winInstallerScript({ pid: process.pid, installer: file, env }), { mode: 0o600 });
      return startAfterExit(winAfterExitLauncher(script, temp, env));
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  },
};

export const win: Platform = {
  id: "win",
  path: w,

  appPaths(opts): AppPaths {
    // A test home stands in for USERPROFILE and brings its own AppData\Local.
    const home = opts.home ? w.resolve(opts.home) : w.resolve(readEnv(opts.env, "USERPROFILE") ?? os.homedir());
    const local = opts.home ? w.join(home, "AppData", "Local") : (readEnv(opts.env, "LOCALAPPDATA") ?? w.join(home, "AppData", "Local"));
    const dataDir = w.join(local, opts.dev ? "Sauri-dev" : "Sauri");
    return {
      dev: opts.dev,
      home,
      dataDir,
      configFile: w.join(dataDir, "config.json"),
      secretsDir: w.join(dataDir, "secrets"),
      runDir: w.join(dataDir, "run"),
      enginesDir: w.join(dataDir, "engines"),
      componentsDir: w.join(dataDir, "components"),
      updatesDir: w.join(dataDir, "updates"),
      cacheDir: w.join(dataDir, "cache"),
      electronDir: w.join(dataDir, "electron"),
      logsDir: w.join(dataDir, "logs"),
    };
  },

  /** The data folder and the per-user install folder (NSIS, design D5). */
  ownedRoots: (paths) => [paths.dataDir, w.join(w.dirname(paths.dataDir), "Programs", "Sauri")],

  /** The data folder may go as a whole, but only when it is an absolute …\Sauri (or …\Sauri-dev) folder. */
  deletableRoots: (paths) =>
    w.isAbsolute(paths.dataDir) && /^Sauri(-dev)?$/.test(w.basename(paths.dataDir)) ? [paths.dataDir] : [],

  /** Logs and the Electron profile live inside the data folder, so it alone covers everything. */
  internalPaths: (paths) => [paths.dataDir],

  /** The folder, then an ACL for this user alone (design D11); without the ACL the folder still works. */
  makePrivateDir(dir) {
    fs.mkdirSync(dir, { recursive: true });
    try {
      const acl = winPrivateDirCommand(dir, currentUserSid(process.env), process.env);
      execFileSync(acl.command, acl.args, { stdio: "ignore", windowsHide: true, timeout: 10_000 });
    } catch (error) {
      report(`private folder ACL not applied to ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  },

  pythonExecutable: (runtimeDir) => w.join(runtimeDir, "python", "python.exe"),
  executable: (dir, name) => w.join(dir, `${name}.exe`),
  engineToolDirs: { whisper: ["bin", "whisper"], llama: ["bin", "llama"] },

  baseEnv({ runtimeDir, home, cacheDir, env }) {
    const root = systemRoot(env);
    const out: Record<string, string> = {
      PATH: [
        w.join(runtimeDir, "bin"),
        w.join(runtimeDir, "bin", "whisper"),
        w.join(runtimeDir, "bin", "llama"),
        w.join(runtimeDir, "pg", "bin"),
        w.join(root, "System32"),
        root,
        w.join(root, "System32", "Wbem"),
        w.join(root, "System32", "WindowsPowerShell", "v1.0"),
      ].join(";"),
    };
    for (const name of WIN_INHERITED_VARIABLES) {
      const value = readEnv(env, name);
      if (value) out[name] = value;
    }
    Object.assign(out, {
      HOME: readEnv(env, "USERPROFILE") ?? home,
      PYTHONNOUSERSITE: "1",
      PYTHONSAFEPATH: "1",
      PYTHONUNBUFFERED: "1",
      PYTHONPYCACHEPREFIX: w.join(cacheDir, "pycache"),
      // numba (the speaker engine's clustering) keeps its compiled code here, not inside the checked component.
      NUMBA_CACHE_DIR: w.join(cacheDir, "numba"),
      // Windows defaults to cp1252; the services read and write UTF-8.
      PYTHONUTF8: "1",
      // The services stop when Electron closes their stdin (design D2).
      SAURI_STOP_ON_STDIN_EOF: "1",
      // Without it Windows PowerShell rebuilds its module cache on every start: 18 to 30 s instead of a fraction of one.
      PSModulePath: w.join(root, "System32", "WindowsPowerShell", "v1.0", "Modules"),
    });
    return out;
  },
  pathListSeparator: ";",
  database: { transport: "tcp", portOffset: 6 },

  serviceSpawn: { detached: false, windowsHide: true, stdin: "pipe" },
  requestStop({ child }, { stopCommand }) {
    if (stopCommand) {
      // PostgreSQL ignores stdin: its own fast shutdown (Requirement 8.2), never a kill first.
      spawn(stopCommand.command, stopCommand.args, { env: stopCommand.env, stdio: "ignore", windowsHide: true }).once(
        "error",
        () => undefined,
      );
      return true;
    }
    const stdin = child?.stdin;
    if (!stdin || stdin.destroyed) return false;
    stdin.end();
    return true;
  },
  forceStop(pid) {
    const kill = winForceStopCommand(pid, process.env);
    if (!kill) return;
    spawn(kill.command, kill.args, { stdio: "ignore", windowsHide: true }).once("error", () => undefined);
  },
  killGroupAfterExit: false,
  commandLine(pid) {
    const query = winCommandLineQuery(pid, process.env);
    if (!query) return Promise.resolve("");
    return new Promise((resolve) => {
      execFile(query.command, query.args, { windowsHide: true, timeout: 10_000 }, (error, stdout) =>
        resolve(error ? "" : stdout),
      );
    });
  },

  /** A hidden script in %TEMP% (the data folder is one of its targets), deleting itself at the end. */
  afterExitSweep(pid, targets, opts = {}) {
    const env = process.env;
    const temp = readEnv(env, "TEMP") ?? os.tmpdir();
    const script = winSweepScript({ pid, targets, appDir: opts.appDir, env });
    const file = w.join(temp, `sauri-uninstall-${pid}.cmd`);
    fs.writeFileSync(file, script, { mode: 0o600 });
    return winAfterExitLauncher(file, temp, env);
  },
  deletesAfterExit: true,

  /** Sauri.exe's folder, only for the per-user install under %LOCALAPPDATA%\Programs\Sauri (NSIS). */
  installedApp(execPath, env) {
    if (w.basename(execPath).toLowerCase() !== "sauri.exe") return null;
    const dir = w.dirname(w.resolve(execPath));
    return w.relative(w.join(localAppData(env), "Programs", "Sauri"), dir) === "" ? dir : null;
  },

  excludedPortRanges() {
    const query = winExcludedPortsCommand(process.env);
    return new Promise((resolve) => {
      execFile(query.command, query.args, { windowsHide: true, timeout: 10_000 }, (error, stdout) =>
        resolve(error ? [] : parseExcludedPortRanges(stdout)),
      );
    });
  },

  /** Provider keys encrypted with DPAPI, one file each (design D11). */
  providerSecretsEnv: (paths) => ({ SAURI_SECRET_STORE: "dpapi", SAURI_SECRETS_DIR: w.join(paths.secretsDir, "providers") }),

  devRuntimeDir: (env) => w.join(localAppData(env), "sauri-runtime-build", "runtime-current"),

  useLog(line) {
    report = line;
  },

  /** The user's Run key (HKCU), pointing at this Sauri.exe. */
  setLaunchAtLogin(on, app) {
    app.setLoginItemSettings({ openAtLogin: on, path: process.execPath });
  },
  update,
};
