// Linux (unit L3): XDG folders, process groups and a private PostgreSQL socket as on macOS, an XDG autostart entry
// for open-at-login. Updates come as a .deb that the system installer installs (Requirement 12.2), never a swap.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "./run.ts";
import { type AppPaths, type Platform, PlatformError, type UpdateStrategy } from "./types.ts";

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

/**
 * A new version arrives as a .deb (Requirement 12.2): downloaded and checked against its .sha256 like on macOS, then
 * kept as it is. /opt/Sauri belongs to root, so the updater never swaps it: Sauri stops, opens the verified file with
 * the system installer (which asks for the password) and quits; the next start migrates the data (migrateOnStart).
 */
const update: UpdateStrategy = {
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
    // An AppImage runs from a mount that changes on every start: the file to start is $APPIMAGE.
    fs.writeFileSync(file, autostartEntry(process.env.APPIMAGE || process.execPath), { mode: 0o644 });
  },

  update,
};
