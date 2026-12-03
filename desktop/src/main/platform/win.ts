// Windows (unit W1): paths, the minimal environment, executables and the database transport. What later units add
// (update strategy, launch at login, the after-exit sweep, private folders with an ACL) throws
// `not_implemented_on_windows` rather than ever returning a macOS value.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AppPaths, type Platform, PlatformError, type UpdateStrategy } from "./types.ts";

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

const validPid = (pid: number) => Number.isInteger(pid) && pid > 0;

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

function notYet(): never {
  throw new PlatformError("not_implemented_on_windows");
}

/**
 * The Windows updater (design D10). Naming and reading a staged app work now, so a release check simply finds no
 * Windows asset; unpacking and swapping arrive in W4 and are only reachable once a Windows zip is published.
 */
const update: UpdateStrategy = {
  install: "swap",
  assetName: (version) => `Sauri-${version}-win-x64.zip`,
  unpack: notYet,
  async stagedVersion(appPath) {
    try {
      const build = JSON.parse(fs.readFileSync(w.join(appPath, "resources", "build.json"), "utf8")) as { version?: unknown };
      return typeof build.version === "string" ? build.version : null;
    } catch {
      return null;
    }
  },
  bundleMarker: (appPath) => w.join(appPath, "Sauri.exe"),
  resourcesDir: (appPath) => w.join(appPath, "resources"),
  swap: notYet,
};

export const win: Platform = {
  id: "win",
  path: w,

  appPaths(opts): AppPaths {
    // A test home stands in for USERPROFILE and brings its own AppData\Local.
    const home = opts.home ? w.resolve(opts.home) : w.resolve(readEnv(opts.env, "USERPROFILE") ?? os.homedir());
    const localAppData = opts.home
      ? w.join(home, "AppData", "Local")
      : (readEnv(opts.env, "LOCALAPPDATA") ?? w.join(home, "AppData", "Local"));
    const dataDir = w.join(localAppData, opts.dev ? "Sauri-dev" : "Sauri");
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

  /** Logs live inside the data folder, so it alone covers both; W4 adds what Windows keeps per app id. */
  internalPaths: (paths) => [paths.dataDir],

  /** W4 restricts the folder to the user with an ACL (design D11); until then it is a plain folder. */
  makePrivateDir(dir) {
    fs.mkdirSync(dir, { recursive: true });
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

  // The second pass after exit arrives with the Windows uninstaller (W4); the first pass already ran.
  afterExitSweep: () => null,
  /** The user's Run key (HKCU), pointing at this Sauri.exe. */
  setLaunchAtLogin(on, app) {
    app.setLoginItemSettings({ openAtLogin: on, path: process.execPath });
  },
  update,
};
