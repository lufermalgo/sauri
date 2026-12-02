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
  pgdata: string;
  /** What pg_ctl passes on to postgres (`-o`). */
  options: string;
  /** pg_ctl's own output and the server's until its log collector starts; emptied before each start. */
  startLog: string;
  pollMs?: number;
}

export interface WatchDeps {
  /** Runs pg_ctl with these arguments to its end; its exit code, or null when it could not run. */
  pgCtl(args: string[]): number | null;
  readFile(file: string): string | null;
  alive(pid: number): boolean;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

/** The first two lines of postmaster.pid: the postmaster's PID and its data directory. */
export function readPostmasterPid(text: string | null): { pid: number; dataDir: string } | null {
  if (!text) return null;
  const [pidLine, dataDir] = text.split(/\r?\n/);
  const pid = Number.parseInt(pidLine ?? "", 10);
  return Number.isInteger(pid) && pid > 0 && dataDir ? { pid, dataDir: dataDir.trim() } : null;
}

/** The same folder, whatever the separators, the case or a trailing separator (Windows paths). */
export function sameFolder(a: string, b: string): boolean {
  const norm = (dir: string) => path.win32.resolve(dir).replace(/[\\/]+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/** Starts the server and waits for it to end; the exit code: 0 after a clean shutdown, 1 otherwise. */
export async function watch(config: WatchConfig, deps: WatchDeps): Promise<number> {
  const pidFile = path.join(config.pgdata, "postmaster.pid");
  const left = readPostmasterPid(deps.readFile(pidFile));
  if (left && deps.alive(left.pid)) {
    // Never another PostgreSQL: only a server whose own pid file names exactly this data folder.
    if (!sameFolder(left.dataDir, config.pgdata)) {
      deps.log(`postmaster.pid names ${left.dataDir}, not ${config.pgdata}; not touching it`);
      return 1;
    }
    // A Sauri that crashed leaves its server running: stop it, so this start uses our current settings.
    deps.log(`a server left behind (PID ${left.pid}) is still running; stopping it first`);
    const base = ["stop", "-D", config.pgdata, "-w", "-t", "60"];
    if (deps.pgCtl([...base, "-m", "fast"]) !== 0 && deps.pgCtl([...base, "-m", "immediate"]) !== 0) {
      deps.log("the server left behind did not stop");
      return 1;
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
  while (deps.alive(started.pid)) await deps.sleep(config.pollMs ?? 1000);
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
    alive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (line) => console.log(`[pg-watch] ${line}`),
  };
}

/** The command line: one JSON argument with the WatchConfig. */
export async function main(argv: string[]): Promise<number> {
  const config = JSON.parse(argv[0] ?? "{}") as WatchConfig;
  fs.mkdirSync(path.dirname(config.startLog), { recursive: true });
  // Only the server's current start is kept: the log collector holds everything after it. A server left behind may
  // still hold the file open; then it stays, and the next start empties it.
  try {
    fs.rmSync(config.startLog, { force: true });
  } catch {
    // Still in use.
  }
  return watch(config, liveDeps(config));
}
