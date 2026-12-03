// Windows: PostgreSQL refuses to run under an elevated token, and only pg_ctl starts it with administrative rights
// dropped. pg_ctl exits once the server is up, so the supervisor watches this small program instead: it starts the
// server through pg_ctl, then waits for the postmaster to end. Run as `<Sauri.exe> pg-watch.cjs <json>` with
// ELECTRON_RUN_AS_NODE=1; the supervisor restarts it, and stops the server with `pg_ctl stop`, as for any service.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface WatchConfig {
  /** pg_ctl, as a command and its leading arguments. */
  pgCtl: string[];
  /** Our postgres executable: a server left running counts as ours only when it runs this program on `pgdata`. */
  postgres: string;
  pgdata: string;
  /** What pg_ctl passes on to postgres (`-o`). */
  options: string;
  /** pg_ctl's own output and the server's until its log collector starts; emptied before each start. */
  startLog: string;
  /** Written with this watcher's PID once its own start succeeded: how the app knows the server is the one it started. */
  readyFile?: string;
  pollMs?: number;
}

export interface WatchDeps {
  /** Runs pg_ctl with these arguments to its end; its exit code, or null when it could not run. */
  pgCtl(args: string[]): number | null;
  readFile(file: string): string | null;
  removeFile(file: string): void;
  /** The executable path and command line of a running process, or null when there is none to read. */
  processCommand(pid: number): string | null;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  /** Tells the app this start succeeded. */
  started?(): void;
}

/** The first two lines of postmaster.pid: the postmaster's PID and its data directory. */
export function readPostmasterPid(text: string | null): { pid: number; dataDir: string } | null {
  if (!text) return null;
  const [pidLine, dataDir] = text.split(/\r?\n/);
  const pid = Number.parseInt(pidLine ?? "", 10);
  return Number.isInteger(pid) && pid > 0 && dataDir ? { pid, dataDir: dataDir.trim() } : null;
}

/** A command line as text to search in: one kind of separator, one case, no quotes. */
const flat = (text: string) => text.replace(/[\\/]+/g, "/").replace(/"/g, "").toLowerCase();

/** Whether `text` holds `value` as a whole item: followed by a space, the end, or a closing separator and then those. */
function holds(text: string, value: string): boolean {
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
    const rest = text.slice(at + value.length);
    if (rest === "" || rest.startsWith(" ") || /^\/( |$)/.test(rest)) return true;
  }
  return false;
}

/**
 * Whether a process is our postmaster: our postgres executable, started with `-D` on exactly our data folder (not a
 * folder whose path starts with ours, like `pgdata2`).
 */
export function isOurPostmaster(command: string | null, config: Pick<WatchConfig, "postgres" | "pgdata">): boolean {
  if (!command) return false;
  const text = flat(command);
  return holds(text, flat(config.postgres)) && holds(text, `-d ${flat(config.pgdata).replace(/\/$/, "")}`);
}

/**
 * Starts the server and waits for it to end; the exit code: 0 after a clean shutdown, 1 otherwise. Whether a server
 * runs is only ever pg_ctl's answer (`status` asks the postmaster itself), never a bare PID, which a stale
 * postmaster.pid may hand to any other process after a power cut.
 */
export async function watch(config: WatchConfig, deps: WatchDeps): Promise<number> {
  const pidFile = path.join(config.pgdata, "postmaster.pid");
  const running = () => deps.pgCtl(["status", "-D", config.pgdata]) === 0;
  const left = readPostmasterPid(deps.readFile(pidFile));
  if (left && running()) {
    const command = deps.processCommand(left.pid);
    if (command !== null && !isOurPostmaster(command, config)) {
      // pg_ctl found a server at that PID, but not ours on this folder: the pid file is stale (the PID went to
      // another PostgreSQL). It is never stopped; only our stale lock goes, so our server can start.
      deps.log(`postmaster.pid points at PID ${left.pid}, which is not this data folder's server; removing the stale file`);
      deps.removeFile(pidFile);
    } else {
      // A Sauri that crashed leaves its server running: stop it in order, so this start uses our current settings.
      // Unknown counts as ours: our own pid file names it and pg_ctl sees a postmaster there, while dropping the lock
      // of a running server only leaves two servers fighting over one folder.
      deps.log(
        command === null
          ? `could not read the command line of PID ${left.pid}, which our postmaster.pid names; stopping that server first`
          : `a server left behind (PID ${left.pid}) is still running; stopping it first`,
      );
      if (deps.pgCtl(["stop", "-D", config.pgdata, "-w", "-t", "60", "-m", "fast"]) !== 0) {
        deps.log("the server left behind did not stop");
        return 1;
      }
    }
  }
  if (deps.pgCtl(["start", "-w", "-t", "60", "-D", config.pgdata, "-o", config.options]) !== 0) {
    deps.log(`pg_ctl could not start the server; see ${config.startLog}`);
    return 1;
  }
  const started = readPostmasterPid(deps.readFile(pidFile));
  if (!started) {
    deps.log("the server started but wrote no postmaster.pid");
    return 1;
  }
  deps.log(`server running (PID ${started.pid})`);
  deps.started?.();
  while (running()) await deps.sleep(config.pollMs ?? 2000);
  // A clean shutdown removes postmaster.pid; a crash leaves it.
  const clean = deps.readFile(pidFile) === null;
  deps.log(clean ? "server stopped" : "server ended without a clean shutdown");
  return clean ? 0 : 1;
}

function liveDeps(config: WatchConfig): WatchDeps {
  return {
    pgCtl(args) {
      // pg_ctl's output (and the postmaster's, inherited) goes to a file, never to our pipe: a server that outlives
      // this watcher must not keep the supervisor's log pipe open.
      const fd = fs.openSync(config.startLog, "a");
      try {
        const [command, ...lead] = config.pgCtl;
        return spawnSync(command, [...lead, ...args], { stdio: ["ignore", fd, fd], windowsHide: true }).status;
      } finally {
        fs.closeSync(fd);
      }
    },
    readFile(file) {
      try {
        return fs.readFileSync(file, "utf8");
      } catch {
        return null;
      }
    },
    removeFile(file) {
      fs.rmSync(file, { force: true });
    },
    processCommand(pid) {
      // Only asked when pg_ctl says a server runs at that PID. The services' environment carries PSModulePath, so
      // PowerShell starts quickly; a query that still fails returns null, which never counts as another server.
      const result =
        process.platform === "win32"
          ? spawnSync(
              path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
              [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                `$ProgressPreference = 'SilentlyContinue'; $p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; if ($p) { $p.ExecutablePath + ' ' + $p.CommandLine }`,
              ],
              { encoding: "utf8", windowsHide: true, timeout: 30_000 },
            )
          : spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
      const text = result.status === 0 ? result.stdout.trim() : "";
      return text || null;
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (line) => console.log(`[pg-watch] ${line}`),
    started() {
      if (config.readyFile) fs.writeFileSync(config.readyFile, `${process.pid}\n`);
    },
  };
}

/** The command line: one JSON argument with the WatchConfig. */
export async function main(argv: string[]): Promise<number> {
  const config = JSON.parse(argv[0] ?? "{}") as WatchConfig;
  fs.mkdirSync(path.dirname(config.startLog), { recursive: true });
  const startLog = prepareStartLog(config.startLog);
  return watch({ ...config, startLog }, liveDeps({ ...config, startLog }));
}

/**
 * Only the server's current start is kept in the start log: the log collector holds everything after it. Returns the
 * file this start writes. The last one is set aside, never deleted: a server left behind may still hold it, and the
 * app's Node (Electron's) deletes with DeleteFileW, which leaves a held file pending deletion and unopenable (EPERM).
 */
export function prepareStartLog(file: string): string {
  try {
    fs.renameSync(file, `${file}.previous`);
  } catch {
    // Absent, or refused: this start appends to it.
  }
  try {
    fs.closeSync(fs.openSync(file, "a"));
    return file;
  } catch {
    return file.replace(/(\.log)?$/, `-${process.pid}.log`);
  }
}

/**
 * Whether the database is ready for the app's other services: the supervised watcher (its PID in `pidFile`) has
 * reported its own start in `readyFile`, and the server answers (`isReady`, pg_isready). pg_isready alone also
 * answers for a server a crash left behind, which this watcher is about to stop in order; a ready file a crashed
 * watcher left names another PID.
 */
export function databaseReadiness(isReady: () => Promise<boolean>, files: { readyFile: string; pidFile: string }): () => Promise<boolean> {
  const pidIn = (file: string) => {
    try {
      return Number.parseInt(fs.readFileSync(file, "utf8"), 10);
    } catch {
      return Number.NaN;
    }
  };
  return async () => {
    const watcher = pidIn(files.pidFile);
    return Number.isInteger(watcher) && watcher > 0 && pidIn(files.readyFile) === watcher && (await isReady());
  };
}
