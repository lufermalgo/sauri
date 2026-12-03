// What differs between operating systems, behind one injectable object (design D4). Modules take a `Platform`
// parameter that defaults to `currentPlatform()`, so tests exercise every implementation on any host.
import type { ChildProcess } from "node:child_process";
import type { PlatformPath } from "node:path";

export type PlatformId = "mac" | "win" | "linux";

export type PlatformErrorCode =
  | "not_implemented_on_windows"
  | "not_implemented_on_linux"
  | "unsupported_platform"
  /** A bundle could not be copied into place during an update swap. */
  | "copy_failed"
  /** A path that a Windows helper script cannot carry safely (a quote or a line break). */
  | "unsafe_path";

export class PlatformError extends Error {
  constructor(
    readonly code: PlatformErrorCode,
    readonly detail = "",
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export interface AppPaths {
  dev: boolean;
  home: string;
  dataDir: string;
  configFile: string;
  secretsDir: string;
  runDir: string;
  enginesDir: string;
  /** Downloadable components (the speaker runtime) once installed (design D9, D11). */
  componentsDir: string;
  /** Downloaded and verified app versions waiting to be applied (design D12). */
  updatesDir: string;
  cacheDir: string;
  electronDir: string;
  logsDir: string;
}

/** How the core reaches PostgreSQL: a private socket folder, or TCP on 127.0.0.1 at `api + portOffset` (design D6). */
export type DatabaseTransport = { transport: "socket" } | { transport: "tcp"; portOffset: number };

/** What `setLaunchAtLogin` needs from Electron's `app`; kept structural so this layer never imports Electron. */
export interface LoginItems {
  setLoginItemSettings(settings: { openAtLogin: boolean; path?: string }): void;
}

/** A program that stops a service in order where a signal cannot (Windows: `pg_ctl stop -m fast`). */
export interface StopCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** A detached command that runs after this process exits (the uninstall's second pass). */
export interface AfterExitCommand {
  command: string;
  args: string[];
  /** Windows: a launcher run to completion with no window, which starts the real helper (winAfterExitLauncher). */
  hidden?: boolean;
  /** Windows: `args` are already quoted for cmd.exe and pass as they are. */
  verbatimArguments?: boolean;
  /** Where it runs: never inside a folder it deletes. */
  cwd?: string;
  /** Added to this process's environment. */
  env?: Record<string, string>;
}

/** A range of TCP ports the system keeps for itself (Windows `excludedportrange`), both ends included. */
export interface PortRange {
  start: number;
  end: number;
}

export interface UpdateStrategy {
  /**
   * "swap": the updater replaces the app itself after migrating the data (macOS). "installer": the verified file is
   * the system's own installer (.deb, later the Windows .exe); Sauri stops in order, opens it and quits, and the next
   * start migrates the data.
   */
  readonly install: "swap" | "installer";
  /** The release asset this platform installs: "Sauri-<v>-mac-arm64.zip", "Sauri-<v>-win-x64.exe"… */
  assetName(version: string): string;
  /** Unpacks a verified zip into the empty folder `into`; the staged app's path, or null when it cannot be unpacked. */
  unpack(zip: string, into: string): Promise<string | null>;
  /** The version a staged app declares, or null when it cannot be read. */
  stagedVersion(appPath: string): Promise<string | null>;
  /** A file whose presence shows a staged app is still whole on disk. */
  bundleMarker(appPath: string): string;
  /** Where an app carries its runtime, sources and portal (`Contents/Resources` on macOS). */
  resourcesDir(appPath: string): string;
  /** Puts the staged app in place of the current one; the old one comes back when that fails. */
  swap(current: string, staged: string): Promise<void>;
  /**
   * "installer": starts the verified installer; "" when it started, or why it could not. Absent: the system opens the
   * file (shell.openPath).
   */
  openInstaller?(file: string): Promise<string>;
  /** After a swap, once the new version has started: removes what the swap kept to go back (absent: nothing kept). */
  settle?(current: string): void;
}

export interface Platform {
  readonly id: PlatformId;
  /** `path.posix` or `path.win32`: every path this object returns is built with it. */
  readonly path: PlatformPath;

  /**
   * Internal locations (D5 on Windows); development uses "Sauri-dev". `home` is the SAURI_DESKTOP_HOME override for an
   * isolated test run: without it the user's real home folder is used.
   */
  appPaths(opts: { dev: boolean; home?: string; env: NodeJS.ProcessEnv }): AppPaths;
  /** Where the uninstaller may delete: every internal path must be strictly inside one of these… */
  ownedRoots(paths: AppPaths): string[];
  /** …or be one of these roots itself (never on macOS, where the only root is ~/Library). */
  deletableRoots(paths: AppPaths): string[];
  /** Everything the uninstaller removes besides the user's folders; `appId` adds what the OS keeps per app id. */
  internalPaths(paths: AppPaths, appId?: string): string[];
  /** Creates a folder only this user can read (POSIX 0700). */
  makePrivateDir(dir: string): void;

  /** The runtime's Python interpreter. */
  pythonExecutable(runtimeDir: string): string;
  /** A runtime binary by its bare name (Windows adds ".exe"). */
  executable(dir: string, name: string): string;
  /**
   * Where whisper.cpp and llama.cpp keep their programs next to their own ggml libraries, relative to the runtime
   * (Windows and Linux: `bin/whisper`, `bin/llama`). Absent on macOS, whose static builds sit in `bin` and are pinned
   * in engine-hashes.json; a platform with it vouches for them through the runtime's own manifest instead.
   */
  readonly engineToolDirs?: { whisper: string[]; llama: string[] };
  /**
   * The whole environment a service starts from: PATH into the runtime plus the few system variables the OS needs.
   * Nothing else from `env` (the parent's environment) may pass.
   */
  baseEnv(input: { runtimeDir: string; home: string; cacheDir: string; env: NodeJS.ProcessEnv }): Record<string, string>;
  /** Separator of PATH-like lists (PYTHONPATH). */
  readonly pathListSeparator: ":" | ";";
  readonly database: DatabaseTransport;

  /** Spawn options of a supervised service (POSIX: its own process group; Windows: hidden, stdin as a pipe). */
  readonly serviceSpawn: { detached: boolean; windowsHide: boolean; stdin: "ignore" | "pipe" };
  /**
   * Asks a service to stop: POSIX sends `signal` (to its group when `group`); Windows closes the child's stdin (D2).
   * `child` is absent for a copy left by an earlier session. False when no request could be delivered, so the caller
   * forces the stop right away instead of waiting.
   */
  requestStop(
    target: { pid: number; child?: ChildProcess },
    opts: { signal: NodeJS.Signals; group: boolean; stopCommand?: StopCommand },
  ): boolean;
  /** Ends a service now: POSIX SIGKILL (to its group when `group`); Windows `taskkill /T /F`. */
  forceStop(pid: number, group: boolean): void;
  /** After a group-stopped service exits, its leftover helpers are killed by group (POSIX only: Windows PIDs recycle). */
  readonly killGroupAfterExit: boolean;
  /** The command line of a running process, "" when it cannot be read. */
  commandLine(pid: number): Promise<string>;

  /**
   * A detached command that waits for `pid` to end, then removes `targets` again without following links; null when
   * this platform has no such second pass yet (the uninstall itself already removed them once).
   */
  afterExitSweep(pid: number, targets: string[], opts?: { appDir?: string }): AfterExitCommand | null;
  /**
   * Files in use cannot be deleted while Sauri runs (Windows): what the uninstall cannot remove now, and the app
   * itself (`appDir` of the sweep), go with the after-exit sweep. Absent: false.
   */
  readonly deletesAfterExit?: boolean;
  /** The installed app's folder for this executable, or null; absent where the app is a macOS-style bundle. */
  installedApp?(execPath: string, env: NodeJS.ProcessEnv): string | null;
  /**
   * A detached command that opens Sauri again once `pid` has exited, for an app Electron's own relaunch cannot
   * restart (an AppImage, whose mount goes away with the old process); null or absent: `app.relaunch`.
   */
  relaunchCommand?(pid: number, args: string[], env: NodeJS.ProcessEnv): AfterExitCommand | null;
  /** Ports the system reserves, where no service can listen (absent: none). */
  excludedPortRanges?(): Promise<PortRange[]>;
  /** Extra environment of the host and LLM engines: where provider keys are kept (absent: none). */
  providerSecretsEnv?(paths: AppPaths): Record<string, string>;
  /**
   * Where the downloadable CUDA component lives, for the engines that start whisper.cpp and llama.cpp and for the
   * host's device probe (Windows: `SAURI_GGML_CUDA_DIR`, design D7). Absent where no CUDA component exists.
   */
  gpuComponentEnv?(paths: AppPaths): Record<string, string>;
  /** The runtime of a development run without SAURI_RUNTIME_DIR (absent: the macOS build cache). */
  devRuntimeDir?(env: NodeJS.ProcessEnv): string;
  /** Where the platform reports a problem it does not fail on (an ACL it could not set). */
  useLog?(line: (text: string) => void): void;
  /** Registers the installed app to open at login (the caller skips development runs). */
  setLaunchAtLogin(on: boolean, app: LoginItems): void;
  readonly update: UpdateStrategy;
}
