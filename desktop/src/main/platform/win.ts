// Windows: data under %LOCALAPPDATA%\Sauri (D5), PostgreSQL on loopback TCP (D6), services stopped through stdin
// (D2/D3), private folders by ACL (D11), the zip updater with a helper that swaps the app after exit (D10) and the
// uninstall's second pass. Every console program runs hidden from System32 by absolute path.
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
  type SwapInfo,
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
const UNINSTALL_KEY = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
export const SWAP_SCRIPT = "apply-update.cmd";
export const SWAP_FAILED_FILE = "swap-failed.json";
export const SWAP_PENDING_FILE = "swap-failed.pending.json";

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

export interface SwapScriptInput {
  pid: number;
  current: string;
  staged: string;
  updatesDir: string;
  version: string;
  /** The NSIS uninstall entry whose InstallLocation is `current`; null leaves DisplayVersion as it is. */
  uninstallKey: string | null;
  env: NodeJS.ProcessEnv;
}

/**
 * The helper that replaces the app once Sauri has exited (design D10): the running folder cannot be renamed. On a
 * failure the previous folder comes back, `swap-failed.json` tells the next start to restore the database copy, and
 * the previous Sauri opens again.
 */
export function winSwapScript(input: SwapScriptInput): string {
  const { pid, env } = input;
  if (!validPid(pid)) throw new PlatformError("unsafe_path", String(pid));
  const previous = w.join(w.dirname(input.current), `.${w.basename(input.current)}-previous`);
  const reg = system32(env, "reg.exe");
  const ping = `"${system32(env, "PING.EXE")}" -n 2 127.0.0.1 >nul`;
  return crlf([
    ...scriptHeader(env),
    `set "CURRENT=${cmdValue(input.current)}"`,
    `set "STAGED=${cmdValue(input.staged)}"`,
    `set "STAGEDROOT=${cmdValue(w.dirname(input.staged))}"`,
    `set "PREVIOUS=${cmdValue(previous)}"`,
    `set "UPDATES=${cmdValue(input.updatesDir)}"`,
    'set "LOG=%UPDATES%\\apply-update.log"',
    `>"%LOG%" echo waiting for Sauri to close`,
    ...waitForPid(pid, env),
    'if exist "%PREVIOUS%" rmdir /s /q "%PREVIOUS%"',
    'if exist "%PREVIOUS%" goto untouched',
    // Sauri's helper processes may hold the folder a little longer than the main process.
    "set /a TRIES=0",
    ":aside",
    'move "%CURRENT%" "%PREVIOUS%" >nul 2>&1',
    'if not exist "%CURRENT%" if exist "%PREVIOUS%\\Sauri.exe" goto inplace',
    "set /a TRIES+=1",
    "if %TRIES% geq 30 goto untouched",
    ping,
    "goto aside",
    ":inplace",
    '>>"%LOG%" echo moving the new version in',
    'move "%STAGED%" "%CURRENT%" >nul 2>&1',
    'if not exist "%CURRENT%\\Sauri.exe" goto rollback',
    `if exist "%PREVIOUS%\\${UNINSTALLER}" copy /y "%PREVIOUS%\\${UNINSTALLER}" "%CURRENT%\\${UNINSTALLER}" >nul`,
    ...(input.uninstallKey
      ? [`"${reg}" add "${cmdValue(input.uninstallKey)}" /v DisplayVersion /t REG_SZ /d "${cmdValue(input.version)}" /f >nul 2>&1`]
      : []),
    `del /f /q "%UPDATES%\\${SWAP_PENDING_FILE}" >nul 2>&1`,
    'del /f /q "%UPDATES%\\staged.json" >nul 2>&1',
    '>>"%LOG%" echo opening the new version',
    'start "" /D "%CURRENT%" "%CURRENT%\\Sauri.exe"',
    'rmdir /s /q "%PREVIOUS%"',
    'rmdir /s /q "%STAGEDROOT%"',
    '(goto) 2>nul & del /f /q "%~f0"',
    ":rollback",
    '>>"%LOG%" echo the new version could not be moved in, putting the previous one back',
    'if exist "%CURRENT%" rmdir /s /q "%CURRENT%"',
    'move "%PREVIOUS%" "%CURRENT%" >nul 2>&1',
    ":untouched",
    `move /y "%UPDATES%\\${SWAP_PENDING_FILE}" "%UPDATES%\\${SWAP_FAILED_FILE}" >nul 2>&1`,
    '>>"%LOG%" echo update not applied, opening the previous version',
    'start "" /D "%CURRENT%" "%CURRENT%\\Sauri.exe"',
    "exit /b 1",
  ]);
}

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

const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`;

/**
 * Starts a helper script that must outlive Sauri. Node puts every child it does not detach in a job that Windows
 * kills when Sauri exits, and a detached cmd.exe has no console, so each console program it runs would open a window.
 * So a detached, console-less PowerShell starts the script with a hidden console of its own and ends at once.
 */
export function winAfterExitLauncher(script: string, cwd: string, env: NodeJS.ProcessEnv): AfterExitCommand {
  const inner = winScriptCommand(script, cwd, env);
  const command = [
    `Start-Process -FilePath ${psQuote(inner.command)}`,
    `-ArgumentList ${psQuote(inner.args.join(" "))}`,
    `-WorkingDirectory ${psQuote(cwd)} -WindowStyle Hidden`,
  ].join(" ");
  return {
    command: w.join(systemRoot(env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
    hidden: true,
    cwd,
  };
}

// --- updater (D10) ---------------------------------------------------------------------------------------------

/** PowerShell lists the per-user uninstall entries as `<key>|<InstallLocation>` lines, in UTF-8. */
export function winUninstallEntriesQuery(env: NodeJS.ProcessEnv): { command: string; args: string[] } {
  return {
    command: w.join(systemRoot(env), "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-ChildItem '${UNINSTALL_KEY}' | ForEach-Object { $_.Name + '|' + $_.GetValue('InstallLocation') }`,
    ],
  };
}

const normalized = (dir: string) => w.resolve(dir.trim().replace(/^"(.*)"$/, "$1")).replace(/\\+$/, "").toLowerCase();

/** The uninstall entry whose InstallLocation is `installDir` (case and a trailing backslash ignored), or null. */
export function findUninstallKey(text: string, installDir: string): string | null {
  const wanted = normalized(installDir);
  for (const line of text.split(/\r?\n/)) {
    const bar = line.indexOf("|");
    if (bar <= 0) continue;
    const key = line.slice(0, bar).trim();
    const location = line.slice(bar + 1);
    if (location.trim() && /^HKEY_CURRENT_USER\\/i.test(key) && normalized(location) === wanted) return key;
  }
  return null;
}

async function uninstallKeyOf(installDir: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const query = winUninstallEntriesQuery(env);
  const result = await run(query.command, query.args, { windowsHide: true });
  return result.code === 0 ? findUninstallKey(result.stdout, installDir) : null;
}

async function readBuildVersion(appPath: string): Promise<string | null> {
  try {
    const build = JSON.parse(fs.readFileSync(w.join(appPath, "resources", "build.json"), "utf8")) as { version?: unknown };
    return typeof build.version === "string" ? build.version : null;
  } catch {
    return null;
  }
}

const update: UpdateStrategy = {
  assetName: (version) => `Sauri-${version}-win-x64.zip`,
  async unpack(zip, into) {
    // electron-builder's zip holds win-unpacked's content: Sauri.exe sits at its root.
    const tar = system32(process.env, "tar.exe");
    if ((await run(tar, ["-xf", zip, "-C", into], { windowsHide: true })).code !== 0) return null;
    return into;
  },
  stagedVersion: readBuildVersion,
  bundleMarker: (appPath) => w.join(appPath, "Sauri.exe"),
  resourcesDir: (appPath) => w.join(appPath, "resources"),
  /**
   * Starts the helper that swaps the app after this process exits. Staged apps live at `updates\<version>\app`
   * (updater.stageRelease), so the updates folder is two levels up.
   */
  async swap(current, staged, info?: SwapInfo) {
    const env = process.env;
    const updatesDir = w.dirname(w.dirname(staged));
    const version = info?.version ?? (await readBuildVersion(staged)) ?? "";
    const pending = { version, backup: info?.backup ?? null };
    const script = winSwapScript({
      pid: process.pid,
      current,
      staged,
      updatesDir,
      version,
      uninstallKey: await uninstallKeyOf(current, env),
      env,
    });
    fs.writeFileSync(w.join(updatesDir, SWAP_PENDING_FILE), `${JSON.stringify(pending)}\n`, { mode: 0o600 });
    fs.rmSync(w.join(updatesDir, SWAP_FAILED_FILE), { force: true });
    const file = w.join(updatesDir, SWAP_SCRIPT);
    fs.writeFileSync(file, script, { mode: 0o600 });
    startAfterExit(winAfterExitLauncher(file, updatesDir, env));
  },
  relaunchesItself: true,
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
      // Windows defaults to cp1252; the services read and write UTF-8.
      PYTHONUTF8: "1",
      // The services stop when Electron closes their stdin (design D2).
      SAURI_STOP_ON_STDIN_EOF: "1",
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
