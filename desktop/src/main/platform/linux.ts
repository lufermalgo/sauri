// Linux (unit L3): XDG folders, process groups and a private PostgreSQL socket as on macOS, an XDG autostart entry
// for open-at-login. Installed from the .deb, updates come as a .deb that the system installer installs (Requirement
// 12.2); run as an AppImage, the AppImage replaces its own file (design-linux-appimage §2).
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "./run.ts";
import { type AfterExitCommand, type AppPaths, type Platform, PlatformError, type UpdateStrategy } from "./types.ts";

const p = path.posix;

/** The autostart entry's file name under $XDG_CONFIG_HOME/autostart. */
export const AUTOSTART_FILE = "sauri.desktop";

function signal(pid: number, sig: NodeJS.Signals, group: boolean): void {
  try {
    process.kill(group ? -pid : pid, sig);
  } catch {
    // already gone
  }
}

interface XdgBases {
  config: string;
  data: string;
  state: string;
  cache: string;
}

/** The four XDG bases; a variable counts only when absolute (as the spec says). A test home ignores them all. */
export function xdgBases(home: string, env: NodeJS.ProcessEnv, testHome = false): XdgBases {
  const pick = (name: string, fallback: string) => {
    const value = env[name];
    return !testHome && value && p.isAbsolute(value) ? p.resolve(value) : fallback;
  };
  return {
    config: pick("XDG_CONFIG_HOME", p.join(home, ".config")),
    data: pick("XDG_DATA_HOME", p.join(home, ".local", "share")),
    state: pick("XDG_STATE_HOME", p.join(home, ".local", "state")),
    cache: pick("XDG_CACHE_HOME", p.join(home, ".cache")),
  };
}

/** Sauri's own folder in each XDG base: config (and internal secrets), data, state (logs) and cache. */
function sauriFolders(paths: AppPaths): string[] {
  return [p.dirname(paths.configFile), paths.dataDir, p.dirname(paths.logsDir), paths.cacheDir];
}

/** The autostart entry: the installed executable, quoted as the Desktop Entry spec asks. */
export function autostartEntry(execPath: string): string {
  const quoted = `"${execPath.replace(/(["`$\\])/g, "\\$1")}"`;
  return ["[Desktop Entry]", "Type=Application", "Name=Sauri", `Exec=${quoted}`, "NoDisplay=true", ""].join("\n");
}

function notOnLinux(): never {
  throw new PlatformError("not_implemented_on_linux");
}

/** The file to start Sauri again: an AppImage runs from a mount that changes on every start, so it is $APPIMAGE. */
export function launcher(execPath: string, env: NodeJS.ProcessEnv): string {
  return appImageFile(env) ?? execPath;
}

/**
 * The AppImage this process runs from, or null when it was not started as one (the .deb, development). Only an
 * absolute path to a regular `*.AppImage` file counts: the updater replaces it and the uninstaller may trash it.
 */
export function appImageFile(env: NodeJS.ProcessEnv): string | null {
  const file = env.APPIMAGE;
  if (!file || !p.isAbsolute(file) || !file.endsWith(".AppImage")) return null;
  try {
    return fs.lstatSync(file).isFile() ? p.normalize(file) : null;
  } catch {
    return null;
  }
}

/** Variables the AppImage's runtime and AppRun set for the old mount; the new start sets its own. */
const APPIMAGE_VARIABLES = ["APPDIR", "APPIMAGE", "ARGV0", "OWD"];
const APPIMAGE_PATH_LISTS = ["PATH", "LD_LIBRARY_PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR"];

/**
 * Opens the AppImage again after an update. Electron's relaunch helper runs from the old mount, which goes away with
 * the old process, so the system's own shell waits for `pid` to exit and starts $APPIMAGE, without the old mount's
 * paths. Null when this process is not an AppImage.
 */
export function appImageRelaunch(pid: number, args: string[], env: NodeJS.ProcessEnv): AfterExitCommand | null {
  const file = appImageFile(env);
  if (!file) return null;
  const mount = env.APPDIR;
  // env takes its -u options before any NAME=value.
  const unset: string[] = APPIMAGE_VARIABLES.flatMap((name) => ["-u", name]);
  const assigned: string[] = [];
  for (const name of APPIMAGE_PATH_LISTS) {
    const value = env[name];
    if (value === undefined || !mount) continue;
    const kept = value.split(":").filter((entry) => entry && entry !== mount && !entry.startsWith(`${mount}/`));
    if (kept.length) assigned.push(`${name}=${kept.join(":")}`);
    else unset.push("-u", name);
  }
  const script = 'pid="$1"; shift; while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done; exec "$@"';
  return {
    command: "/usr/bin/env",
    args: [...unset, ...assigned, "/bin/sh", "-c", script, "sauri-relaunch", String(pid), file, ...args],
  };
}

/** Where the replaced AppImage waits until the new one has started: `.<name>-previous` beside it. */
export function previousAppImage(file: string): string {
  return p.join(p.dirname(file), `.${p.basename(file)}-previous`);
}

/** The verified AppImage inside a staged update, next to the copy it was extracted to (`squashfs-root`). */
const STAGED_APPIMAGE = "Sauri.AppImage";

/**
 * A new version arrives as a .deb (Requirement 12.2): downloaded and checked against its .sha256 like on macOS, then
 * kept as it is. /opt/Sauri belongs to root, so the updater never swaps it: Sauri stops, opens the verified file with
 * the system installer (which asks for the password) and quits; the next start migrates the data (migrateOnStart).
 */
export const debUpdate: UpdateStrategy = {
  install: "installer",
  assetName: (version) => `Sauri-${version}-linux-amd64.deb`,
  // Nothing to unpack: the verified .deb is what the person installs.
  unpack: async (file) => (fs.existsSync(file) ? file : null),
  async stagedVersion(debFile) {
    const result = await run("dpkg-deb", ["--field", debFile, "Version"]);
    return result.code === 0 ? result.stdout.trim() || null : null;
  },
  // The staged "app" is the verified .deb itself.
  bundleMarker: (debFile) => debFile,
  resourcesDir: (appPath) => p.join(appPath, "resources"),
  swap: notOnLinux,
};

/**
 * An AppImage is one file its owner may replace without root. The verified file is extracted under updates/<v>/app so
 * the new core can migrate the data first (as on macOS); then it is written beside $APPIMAGE, synced and renamed over
 * it in one step. The old file stays as `.<name>-previous` until the new version has started (`settle`).
 */
export const appImageUpdate: UpdateStrategy = {
  install: "swap",
  assetName: (version) => `Sauri-${version}-linux-x86_64.AppImage`,
  async unpack(file, into) {
    const staged = p.join(into, STAGED_APPIMAGE);
    try {
      fs.copyFileSync(file, staged);
      fs.chmodSync(staged, 0o755);
    } catch {
      return null;
    }
    // The verified file's own static runtime extracts it; nothing of this process's AppImage leaks into it.
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? into };
    const result = await run(staged, ["--appimage-extract"], { cwd: into, env });
    return result.code === 0 && fs.existsSync(p.join(into, "squashfs-root", "AppRun")) ? into : null;
  },
  async stagedVersion(appPath) {
    try {
      const entry = fs.readFileSync(p.join(appPath, "squashfs-root", "sauri.desktop"), "utf8");
      return /^X-AppImage-Version=(.+)$/m.exec(entry)?.[1].trim() || null;
    } catch {
      return null;
    }
  },
  bundleMarker: (appPath) => p.join(appPath, STAGED_APPIMAGE),
  resourcesDir: (appPath) => p.join(appPath, "squashfs-root", "resources"),
  async swap(current, staged) {
    const incoming = p.join(p.dirname(current), `.${p.basename(current)}-${process.pid}.new`);
    const previous = previousAppImage(current);
    try {
      fs.copyFileSync(p.join(staged, STAGED_APPIMAGE), incoming);
      fs.chmodSync(incoming, 0o755);
      const fd = fs.openSync(incoming, "r");
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.rmSync(previous, { force: true });
      // The old file is kept by a second name; renaming the new one over $APPIMAGE swaps them in one step.
      try {
        fs.linkSync(current, previous);
      } catch {
        fs.copyFileSync(current, previous);
      }
      fs.renameSync(incoming, current);
    } catch (error) {
      fs.rmSync(incoming, { force: true });
      if (!fs.existsSync(current) && fs.existsSync(previous)) fs.renameSync(previous, current);
      throw new PlatformError("copy_failed", error instanceof Error ? error.message : String(error));
    }
    syncDir(p.dirname(current));
  },
  settle(current) {
    fs.rmSync(previousAppImage(current), { force: true });
  },
};

function syncDir(dir: string): void {
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Best effort: the rename itself is already atomic.
  }
}

/** The strategy for how this process was started: the AppImage replaces itself, the .deb goes to the installer. */
export function linuxUpdate(env: NodeJS.ProcessEnv): UpdateStrategy {
  return appImageFile(env) ? appImageUpdate : debUpdate;
}

export const linux: Platform = {
  id: "linux",
  path: p,

  appPaths(opts): AppPaths {
    const home = p.resolve(opts.home ?? os.homedir());
    const bases = xdgBases(home, opts.env, opts.home !== undefined);
    const name = opts.dev ? "sauri-dev" : "sauri";
    const configDir = p.join(bases.config, name);
    const dataDir = p.join(bases.data, name);
    return {
      dev: opts.dev,
      home,
      dataDir,
      configFile: p.join(configDir, "config.json"),
      secretsDir: p.join(configDir, "secrets"),
      runDir: p.join(dataDir, "run"),
      enginesDir: p.join(dataDir, "engines"),
      componentsDir: p.join(dataDir, "components"),
      updatesDir: p.join(dataDir, "updates"),
      cacheDir: p.join(bases.cache, name),
      electronDir: p.join(dataDir, "electron"),
      logsDir: p.join(bases.state, name, "logs"),
    };
  },

  /** The XDG bases: Sauri's folders sit strictly inside them, and a base itself is never deleted. */
  ownedRoots: (paths) => [...new Set(sauriFolders(paths).map((dir) => p.dirname(dir)))],
  deletableRoots: () => [],

  internalPaths(paths) {
    const list = sauriFolders(paths);
    // The autostart entry belongs to the installed app only; it lives in the config base, next to sauri/.
    if (!paths.dev) list.push(p.join(p.dirname(p.dirname(paths.configFile)), "autostart", AUTOSTART_FILE));
    return list;
  },

  makePrivateDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  },

  pythonExecutable: (runtimeDir) => p.join(runtimeDir, "python", "bin", "python3"),
  executable: (dir, name) => p.join(dir, name),
  engineToolDirs: { whisper: ["bin", "whisper"], llama: ["bin", "llama"] },

  baseEnv({ runtimeDir, home, cacheDir, env }) {
    const out: Record<string, string> = {
      PATH: [p.join(runtimeDir, "bin"), p.join(runtimeDir, "pg", "bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
      HOME: env.HOME ?? home,
      LANG: env.LANG || "C.UTF-8",
      TMPDIR: env.TMPDIR || "/tmp",
      PYTHONNOUSERSITE: "1",
      PYTHONSAFEPATH: "1",
      PYTHONUNBUFFERED: "1",
      PYTHONPYCACHEPREFIX: p.join(cacheDir, "pycache"),
      // numba (the speaker engine's clustering) keeps its compiled code here, not beside the read-only package.
      NUMBA_CACHE_DIR: p.join(cacheDir, "numba"),
    };
    // The session bus reaches the desktop keyring (libsecret) and systemd-logind (keep awake).
    for (const key of ["USER", "LOGNAME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
      if (env[key]) out[key] = env[key] as string;
    }
    return out;
  },
  pathListSeparator: ":",
  database: { transport: "socket" },

  serviceSpawn: { detached: true, windowsHide: false, stdin: "ignore" },
  requestStop({ pid }, opts) {
    signal(pid, opts.signal, opts.group);
    return true;
  },
  forceStop: (pid, group) => signal(pid, "SIGKILL", group),
  killGroupAfterExit: true,
  commandLine(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve("");
    return new Promise((resolve) => {
      execFile("/bin/ps", ["-p", String(pid), "-o", "args="], (error, stdout) => resolve(error ? "" : stdout));
    });
  },

  afterExitSweep(pid, targets) {
    // Same link refusal as the uninstaller (`[ -L ]`); `rm -R` never follows links inside the tree.
    const script = 'pid="$1"; shift; while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done; for p in "$@"; do [ -L "$p" ] || rm -rf -- "$p"; done';
    return { command: "/bin/sh", args: ["-c", script, "sauri-uninstall", String(pid), ...targets] };
  },

  /** Electron's login items do nothing on Linux: write or remove the XDG autostart entry instead. */
  setLaunchAtLogin(on) {
    const file = p.join(xdgBases(os.homedir(), process.env).config, "autostart", AUTOSTART_FILE);
    if (!on) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(p.dirname(file), { recursive: true });
    fs.writeFileSync(file, autostartEntry(launcher(process.execPath, process.env)), { mode: 0o644 });
  },

  /** An AppImage is its own file, which its owner may replace; the .deb's /opt/Sauri is not Sauri's to move. */
  installedApp: (_execPath, env) => appImageFile(env),
  relaunchCommand: appImageRelaunch,

  get update() {
    return linuxUpdate(process.env);
  },
};
