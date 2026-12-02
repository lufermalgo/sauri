// macOS: the values Sauri has always used (~/Library, a private PostgreSQL socket, process groups, ditto, plutil).
// Pinned by mac-characterization.test.ts and mac-process-characterization.test.ts (design property P5).
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AppPaths, type Platform, PlatformError, type UpdateStrategy } from "./types.ts";
import { run } from "./run.ts";

const p = path.posix;

function signal(pid: number, sig: NodeJS.Signals, group: boolean): void {
  try {
    process.kill(group ? -pid : pid, sig);
  } catch {
    // already gone
  }
}

/** Moves a bundle; across disks (EXDEV) it is copied with ditto and the source removed. */
async function moveBundle(from: string, to: string): Promise<void> {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    if ((await run("/usr/bin/ditto", [from, to])).code !== 0) {
      fs.rmSync(to, { recursive: true, force: true });
      throw new PlatformError("copy_failed");
    }
    fs.rmSync(from, { recursive: true, force: true });
  }
}

const update: UpdateStrategy = {
  assetName: (version) => `Sauri-${version}-mac-arm64.zip`,
  async unpack(zip, into) {
    // ditto keeps the bundle's links, modes and signature, as Finder does.
    if ((await run("/usr/bin/ditto", ["-x", "-k", zip, into])).code !== 0) return null;
    return p.join(into, "Sauri.app");
  },
  async stagedVersion(appPath) {
    const plist = p.join(appPath, "Contents", "Info.plist");
    const result = await run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist]);
    return result.code === 0 ? result.stdout.trim() : null;
  },
  bundleMarker: (appPath) => p.join(appPath, "Contents", "Info.plist"),
  resourcesDir: (appPath) => p.join(appPath, "Contents", "Resources"),
  async swap(current, staged) {
    const previous = p.join(p.dirname(current), `.${p.basename(current, ".app")}-previous.app`);
    fs.rmSync(previous, { recursive: true, force: true });
    fs.renameSync(current, previous);
    try {
      await moveBundle(staged, current);
    } catch (error) {
      fs.rmSync(current, { recursive: true, force: true });
      fs.renameSync(previous, current);
      throw error;
    }
    fs.rmSync(previous, { recursive: true, force: true });
  },
  relaunchesItself: false,
};

export const mac: Platform = {
  id: "mac",
  path: p,

  appPaths(opts): AppPaths {
    const home = p.resolve(opts.home ?? os.homedir());
    const name = opts.dev ? "Sauri-dev" : "Sauri";
    const dataDir = p.join(home, "Library", "Application Support", name);
    return {
      dev: opts.dev,
      home,
      dataDir,
      configFile: p.join(dataDir, "config.json"),
      secretsDir: p.join(dataDir, "secrets"),
      runDir: p.join(dataDir, "run"),
      enginesDir: p.join(dataDir, "engines"),
      componentsDir: p.join(dataDir, "components"),
      updatesDir: p.join(dataDir, "updates"),
      cacheDir: p.join(dataDir, "cache"),
      electronDir: p.join(dataDir, "electron"),
      logsDir: p.join(home, "Library", "Logs", name),
    };
  },

  ownedRoots: (paths) => [p.join(paths.home, "Library")],
  deletableRoots: () => [],

  internalPaths(paths, appId) {
    const library = p.join(paths.home, "Library");
    const list = [paths.dataDir, paths.logsDir];
    if (appId) {
      // What macOS keeps under the bundle id.
      list.push(
        p.join(library, "Caches", appId),
        p.join(library, "HTTPStorages", appId),
        p.join(library, "Preferences", `${appId}.plist`),
        p.join(library, "Saved Application State", `${appId}.savedState`),
      );
    }
    return list;
  },

  makePrivateDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  },

  pythonExecutable: (runtimeDir) => p.join(runtimeDir, "python", "bin", "python3"),
  executable: (dir, name) => p.join(dir, name),

  baseEnv({ runtimeDir, home, cacheDir, env }) {
    const out: Record<string, string> = {
      PATH: [p.join(runtimeDir, "bin"), p.join(runtimeDir, "pg", "bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
      HOME: env.HOME ?? home,
      LANG: env.LANG || "en_US.UTF-8",
      TMPDIR: env.TMPDIR || "/tmp",
      PYTHONNOUSERSITE: "1",
      PYTHONSAFEPATH: "1",
      PYTHONUNBUFFERED: "1",
      PYTHONPYCACHEPREFIX: p.join(cacheDir, "pycache"),
    };
    for (const key of ["USER", "LOGNAME"]) if (env[key]) out[key] = env[key] as string;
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
    return new Promise((resolve) => {
      execFile("/bin/ps", ["-p", String(pid), "-o", "command="], (error, stdout) => resolve(error ? "" : stdout));
    });
  },

  afterExitSweep(pid, targets) {
    // Same link refusal as the uninstaller (`[ -L ]`); `rm -R` never follows links inside the tree.
    const script = 'pid="$1"; shift; while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done; for p in "$@"; do [ -L "$p" ] || rm -rf -- "$p"; done';
    return { command: "/bin/sh", args: ["-c", script, "sauri-uninstall", String(pid), ...targets] };
  },

  setLaunchAtLogin(on, app) {
    app.setLoginItemSettings({ openAtLogin: on });
  },

  update,
};
