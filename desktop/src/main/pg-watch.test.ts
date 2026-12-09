// The Windows PostgreSQL watcher: its decisions with stand-ins, then real processes under the real supervisor, on any
// system. The fake pg_ctl answers `status` as the real one does: running only when the PID in postmaster.pid is a
// live postmaster (the real one asks its signal pipe; the fake postmaster keeps a "signal" file while it lives).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  databaseReadiness,
  isOurPostmaster,
  prepareStartLog,
  readPostmasterPid,
  watch,
  type WatchConfig,
  type WatchDeps,
} from "./pg-watch.ts";
import { Supervisor } from "./supervisor.ts";

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sauri-pg-watch-")));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("pg-watch decisions", () => {
  const PGDATA = "C:\\Users\\ana\\Sauri\\Database\\pgdata";
  const POSTGRES = "C:\\Users\\ana\\AppData\\Local\\Programs\\Sauri\\resources\\runtime\\pg\\bin\\postgres.exe";
  const OURS = `"${POSTGRES}" -D "${PGDATA}" -p 41756`;
  const pidFile = path.join(PGDATA, "postmaster.pid");
  const config: WatchConfig = { pgCtl: ["pg_ctl"], postgres: POSTGRES, pgdata: PGDATA, options: "-p 41756", startLog: "start.log" };

  /**
   * A machine: `postmasters` are the live PostgreSQL servers by PID (what `pg_ctl status` can see), `processes` every
   * live process's command line. `start` makes PID 77 our server; `stop` ends whichever server our pid file names.
   */
  function machine(pidText: string | null, processes: Record<number, string> = {}, postmasters: number[] = []) {
    const files = new Map<string, string>(pidText ? [[pidFile, pidText]] : []);
    const live = new Set(postmasters);
    const commands = new Map(Object.entries(processes).map(([pid, command]) => [Number(pid), command]));
    const calls: string[] = [];
    const lines: string[] = [];
    const ownPid = () => readPostmasterPid(files.get(pidFile) ?? null)?.pid;
    let stopWorks = true;
    const d: WatchDeps = {
      pgCtl: (args) => {
        calls.push(args[0] + (args.includes("-m") ? ` ${args.at(-1)}` : ""));
        const pid = ownPid();
        if (args[0] === "status") return pid !== undefined && live.has(pid) ? 0 : 3;
        if (args[0] === "stop") {
          if (!stopWorks || pid === undefined) return 1;
          live.delete(pid);
          files.delete(pidFile);
          return 0;
        }
        files.set(pidFile, `77\n${PGDATA}\n`);
        live.add(77);
        commands.set(77, OURS);
        return 0;
      },
      readFile: (file) => files.get(file) ?? null,
      removeFile: (file) => void files.delete(file),
      processCommand: (pid) => commands.get(pid) ?? null,
      // The server ends on its own during the first wait: a crash, which leaves the pid file.
      sleep: async () => void live.delete(77),
      log: (line) => void lines.push(line),
    };
    return { d, calls, lines, files, live, failStop: () => (stopWorks = false) };
  }

  it("knows our postmaster by its program and data folder, whatever the quotes, separators or case", () => {
    expect(isOurPostmaster(OURS, config)).toBe(true);
    expect(isOurPostmaster(OURS.replaceAll("\\", "/").toUpperCase(), config)).toBe(true);
    expect(isOurPostmaster(`"${POSTGRES}" -D "D:\\other\\pgdata"`, config)).toBe(false);
    // A folder whose path starts with ours is not ours, nor is a program whose path starts with ours.
    expect(isOurPostmaster(`"${POSTGRES}" -D "${PGDATA}2" -p 41756`, config)).toBe(false);
    expect(isOurPostmaster(`"${POSTGRES}" -D "${PGDATA}-old"`, config)).toBe(false);
    expect(isOurPostmaster(`"${POSTGRES}.bak" -D "${PGDATA}"`, config)).toBe(false);
    expect(isOurPostmaster(`"${POSTGRES}" -D "${PGDATA}\\"`, config)).toBe(true);
    expect(isOurPostmaster(`"${POSTGRES}" -D ${PGDATA}`, config)).toBe(true);
    expect(isOurPostmaster(`"C:\\Program Files\\PostgreSQL\\16\\bin\\postgres.exe" -D "${PGDATA}"`, config)).toBe(false);
    expect(isOurPostmaster(null, config)).toBe(false);
    expect(readPostmasterPid(`4242\r\n${PGDATA}\r\n`)).toEqual({ pid: 4242, dataDir: PGDATA });
    expect(readPostmasterPid("garbage")).toBeNull();
  });

  it("starts the server, waits while pg_ctl sees it, and exits 1 when it dies on its own", async () => {
    const m = machine(null);
    expect(await watch(config, m.d)).toBe(1);
    expect(m.calls).toEqual(["start", "status", "status"]);
  });

  it("exits 0 after a clean shutdown, which removes postmaster.pid", async () => {
    const m = machine(null);
    m.d.sleep = async () => {
      m.live.delete(77);
      m.files.delete(pidFile);
    };
    expect(await watch(config, m.d)).toBe(0);
  });

  it("stops our server that a crashed Sauri left running, in order, then starts a fresh one", async () => {
    const m = machine(`55\n${PGDATA}\n`, { 55: OURS.replace("41756", "41000") }, [55]);
    await watch(config, m.d);
    expect(m.calls.slice(0, 3)).toEqual(["status", "stop fast", "start"]);
    expect(m.lines[0]).toContain("left behind (PID 55)");
  });

  it("treats a server left behind whose command line cannot be read as ours: stops it in order, never drops its lock", async () => {
    // pg_ctl sees a postmaster at the PID our own pid file names, but asking for its command line failed (timed out).
    const m = machine(`55\n${PGDATA}\n`, {}, [55]);
    await watch(config, m.d);
    expect(m.calls.slice(0, 3)).toEqual(["status", "stop fast", "start"]);
    expect(m.live.has(55)).toBe(false);
    expect(m.lines[0]).toContain("could not read");
  });

  it("only ever stops a server left behind with a fast shutdown; when that fails it does not start", async () => {
    const m = machine(`55\n${PGDATA}\n`, { 55: OURS }, [55]);
    m.failStop();
    expect(await watch(config, m.d)).toBe(1);
    expect(m.calls).toEqual(["status", "stop fast"]);
  });

  it("starts over a stale pid file whose PID is gone", async () => {
    const m = machine(`55\n${PGDATA}\n`);
    await watch(config, m.d);
    expect(m.calls.slice(0, 2)).toEqual(["status", "start"]);
  });

  it("never stops an unrelated live process a stale pid file points at", async () => {
    // pg_ctl sees no postmaster at that PID (the real one finds no signal pipe there).
    const m = machine(`55\n${PGDATA}\n`, { 55: "C:\\Windows\\System32\\notepad.exe" });
    await watch(config, m.d);
    expect(m.calls.slice(0, 2)).toEqual(["status", "start"]);
    expect(m.calls.filter((call) => call.startsWith("stop"))).toEqual([]);
  });

  it("never stops another data folder's PostgreSQL a stale pid file points at, and removes only our stale file", async () => {
    const other = `"C:\\Program Files\\PostgreSQL\\16\\bin\\postgres.exe" -D "C:\\Program Files\\PostgreSQL\\16\\data"`;
    const m = machine(`55\n${PGDATA}\n`, { 55: other }, [55]);
    await watch(config, m.d);
    expect(m.calls.slice(0, 2)).toEqual(["status", "start"]);
    expect(m.calls.filter((call) => call.startsWith("stop"))).toEqual([]);
    expect(m.live.has(55)).toBe(true);
    expect(m.lines[0]).toContain("stale");
  });
});

describe("pg-watch start log", () => {
  /** The watcher runs as Sauri.exe with ELECTRON_RUN_AS_NODE: its Node, not the test runner's, deletes and opens files. */
  function watcherRuntime(): string[] {
    try {
      const pkg = path.dirname(createRequire(import.meta.url).resolve("electron/package.json"));
      const binary = path.join(pkg, "dist", fs.readFileSync(path.join(pkg, "path.txt"), "utf8").trim());
      if (fs.existsSync(binary)) return [binary];
    } catch {
      // No Electron here.
    }
    // On Windows the difference is the point (CI fetches the binary first); elsewhere the test runner's Node will do.
    if (process.platform === "win32") throw new Error("the Electron binary is missing: run `node -e \"require('electron')\"` in desktop/");
    return [process.execPath, ...("typescript" in process.features ? [] : ["--experimental-strip-types"])];
  }

  it("each start writes a fresh start log and keeps the last one beside it", () => {
    const file = path.join(dir, "logs", "start.log");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "the last start\n");
    expect(prepareStartLog(file)).toBe(file);
    expect(fs.readFileSync(file, "utf8")).toBe("");
    expect(fs.readFileSync(`${file}.previous`, "utf8")).toBe("the last start\n");
  });

  it("a server left behind that still holds the start log never stops the next start from writing it", async () => {
    // The postmaster inherits the start log from pg_ctl, so after a crash it keeps the file open (as Node opens files:
    // shared for reading, writing and deleting).
    const file = path.join(dir, "logs", "start.log");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "the server's start\n");
    const holder = spawn(process.execPath, ["-e", `require("node:fs").openSync(${JSON.stringify(file)}, "a"); console.log("open"); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    try {
      await new Promise((resolve) => holder.stdout.once("data", resolve));
      const module = pathToFileURL(path.join(import.meta.dirname, "pg-watch.ts")).href;
      const script = `
        import fs from "node:fs";
        const { prepareStartLog } = await import(${JSON.stringify(module)});
        const fd = fs.openSync(prepareStartLog(${JSON.stringify(file)}), "a");
        fs.writeSync(fd, "the next start\\n");
        fs.closeSync(fd);`;
      const [runtime, ...flags] = watcherRuntime();
      const next = spawnSync(runtime, [...flags, "--input-type=module", "-e", script], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        encoding: "utf8",
        windowsHide: true,
      });
      expect(next.stderr).toBe("");
      expect(next.status).toBe(0);
      const written = fs.readdirSync(path.dirname(file)).map((name) => fs.readFileSync(path.join(path.dirname(file), name), "utf8"));
      expect(written.join("")).toContain("the next start");
    } finally {
      holder.kill();
    }
  });
});

describe("pg-watch with real processes", () => {
  // A fake postmaster, `node postgres.cjs -D <pgdata>`: writes postmaster.pid and a "signal" file (the real one's signal
  // pipe) while it lives, and shuts down cleanly when a "stop" file appears.
  const POSTMASTER = `
    const fs = require("node:fs"), path = require("node:path");
    const pgdata = process.argv[process.argv.indexOf("-D") + 1];
    const signal = path.join(path.dirname(pgdata), "signal-" + process.pid);
    fs.writeFileSync(path.join(pgdata, "postmaster.pid"), process.pid + "\\n" + pgdata + "\\n");
    fs.writeFileSync(signal, "");
    setInterval(() => {
      if (!fs.existsSync(path.join(pgdata, "stop"))) return;
      for (const file of [path.join(pgdata, "stop"), path.join(pgdata, "postmaster.pid"), signal]) fs.rmSync(file, { force: true });
      process.exit(0);
    }, 50);`;
  // A fake pg_ctl: "start" launches the postmaster detached (outside the caller's tree, as the real one does) and waits
  // until it runs; "stop" asks it to stop and waits; "status" is 0 only for a live postmaster. Calls go to calls.log.
  const PG_CTL = `
    const fs = require("node:fs"), path = require("node:path"), { spawn } = require("node:child_process");
    const args = process.argv.slice(2), pgdata = args[args.indexOf("-D") + 1];
    fs.appendFileSync(path.join(path.dirname(pgdata), "calls.log"), args[0] + (args.includes("-m") ? " " + args.at(-1) : "") + "\\n");
    const pidFile = path.join(pgdata, "postmaster.pid");
    const pid = () => { try { return Number(fs.readFileSync(pidFile, "utf8").split("\\n")[0]); } catch { return 0; } };
    const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
    const running = () => pid() > 0 && alive(pid()) && fs.existsSync(path.join(path.dirname(pgdata), "signal-" + pid()));
    const until = (done) => { const end = Date.now() + 20000; while (!done() && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); return done(); };
    if (args[0] === "status") process.exit(running() ? 0 : 3);
    if (args[0] === "start") {
      const postmaster = spawn(process.execPath, [path.join(__dirname, "postgres.cjs"), "-D", pgdata], { detached: true, stdio: "ignore", windowsHide: true });
      postmaster.unref();
      // Like the real one, a postmaster that dies while starting fails the start at once.
      process.exit(until(() => running() || !alive(postmaster.pid)) && running() ? 0 : 1);
    }
    if (args[0] === "stop") {
      if (!running()) process.exit(1);
      fs.writeFileSync(path.join(pgdata, "stop"), "");
      process.exit(until(() => !fs.existsSync(pidFile)) ? 0 : 1);
    }`;

  type Install = { pgdata: string; pgCtl: string; postgres: string };
  const runner = path.join(import.meta.dirname, "pg-watch-main.ts");
  const typescript = "typescript" in process.features ? [] : ["--experimental-strip-types"];
  let ours: Install;
  const installs: Install[] = [];
  const strays: number[] = [];

  /** A data folder with its own fake pg_ctl and postgres, as a separate installation would have. */
  function installation(name: string): Install {
    const root = path.join(dir, name);
    const install = { pgdata: path.join(root, "pgdata"), pgCtl: path.join(root, "pg_ctl.cjs"), postgres: path.join(root, "postgres.cjs") };
    fs.mkdirSync(install.pgdata, { recursive: true });
    fs.writeFileSync(install.pgCtl, PG_CTL);
    fs.writeFileSync(install.postgres, POSTMASTER);
    installs.push(install);
    return install;
  }
  const pgCtl = (install: Install, ...args: string[]) => spawnSync(process.execPath, [install.pgCtl, ...args, "-D", install.pgdata]).status;
  const pidOf = (install: Install) => {
    const file = path.join(install.pgdata, "postmaster.pid");
    return readPostmasterPid(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null)?.pid;
  };
  const calls = (install: Install) =>
    fs.readFileSync(path.join(path.dirname(install.pgdata), "calls.log"), "utf8").trim().split("\n").filter((call) => call !== "status");
  const config = (): WatchConfig => ({ pgCtl: [process.execPath, ours.pgCtl], postgres: ours.postgres, pgdata: ours.pgdata, options: "-p 18106", startLog: path.join(dir, "logs", "start.log"), pollMs: 50 });
  const runWatcher = () => spawn(process.execPath, [...typescript, runner, JSON.stringify(config())], { stdio: "ignore", windowsHide: true });

  beforeEach(() => {
    ours = installation("ours");
  });
  afterEach(() => {
    // Whatever a test left running stops cleanly.
    for (const install of installs.splice(0)) if (pgCtl(install, "status") === 0) pgCtl(install, "stop", "-m", "fast");
    for (const pid of strays.splice(0)) {
      try {
        process.kill(pid);
      } catch {
        // Gone already.
      }
    }
  });

  it("is restarted by the supervisor when the postmaster dies on its own, and starts the server again", async () => {
    const supervisor = new Supervisor(
      { name: "postgres", command: process.execPath, args: [...typescript, runner, JSON.stringify(config())], env: { ...process.env } as Record<string, string>, logFile: path.join(dir, "postgres.log") },
      { healthIntervalMs: 20, readyAfterMs: 100, initialBackoffMs: 50 },
    );
    try {
      await supervisor.start();
      // Not just `pg_ctl status`: it reports a postmaster that is still starting, and a crash then fails the start
      // instead. The crash under test comes after the watcher saw `pg_ctl start` succeed.
      const log = () => (fs.existsSync(path.join(dir, "postgres.log")) ? fs.readFileSync(path.join(dir, "postgres.log"), "utf8") : "");
      await vi.waitFor(() => expect(log()).toContain("[pg-watch] server running"), { timeout: 20_000, interval: 100 });
      const first = pidOf(ours) as number;
      process.kill(first, "SIGKILL"); // a crash: postmaster.pid and its signal file stay behind
      await vi
        .waitFor(() => expect([pidOf(ours) !== first, pgCtl(ours, "status")]).toEqual([true, 0]), { timeout: 20_000, interval: 100 })
        .catch((error: Error) => {
          throw new Error(`${error.message}\nsupervisor: ${supervisor.state}\ncalls: ${calls(ours).join(", ")}\nlog:\n${log() || "(none)"}`);
        });
      expect(calls(ours)).toEqual(["start", "start"]);
    } finally {
      await supervisor.stop();
    }
  }, 60_000);

  it("after a Sauri crash, the database counts as ready only once the watcher has replaced the server left running", async () => {
    // The server left behind still answers (pg_isready), but the watcher is about to stop it in order: services that
    // connect to it now lose their connections.
    expect(pgCtl(ours, "start")).toBe(0);
    const left = pidOf(ours) as number;
    const run = path.join(dir, "run");
    fs.mkdirSync(run, { recursive: true });
    const files = { readyFile: path.join(run, "postgres.ready"), pidFile: path.join(run, "postgres.pid") };
    const supervisor = new Supervisor(
      {
        name: "postgres",
        command: process.execPath,
        args: [...typescript, runner, JSON.stringify({ ...config(), readyFile: files.readyFile })],
        env: { ...process.env } as Record<string, string>,
        logFile: path.join(dir, "postgres.log"),
        pidFile: files.pidFile,
        health: databaseReadiness(async () => pgCtl(ours, "status") === 0, files),
      },
      { healthIntervalMs: 20, readyAfterMs: 100, initialBackoffMs: 50 },
    );
    try {
      await supervisor.start();
      expect(await supervisor.waitReady(20_000)).toBe(true);
      expect([pidOf(ours) !== left, pgCtl(ours, "status")]).toEqual([true, 0]);
    } finally {
      await supervisor.stop();
    }
  }, 60_000);

  it("after a Sauri crash, stops our server left running, in order, and starts a fresh one", async () => {
    expect(pgCtl(ours, "start")).toBe(0);
    const left = pidOf(ours) as number;
    const child = runWatcher();
    try {
      await vi.waitFor(() => expect([pidOf(ours) !== left, pgCtl(ours, "status")]).toEqual([true, 0]), { timeout: 20_000, interval: 100 });
      expect(calls(ours)).toEqual(["start", "stop fast", "start"]);
    } finally {
      child.kill();
    }
  }, 60_000);

  it("starts over a stale pid file whose PID is gone", async () => {
    fs.writeFileSync(path.join(ours.pgdata, "postmaster.pid"), `999999\n${ours.pgdata}\n`);
    const child = runWatcher();
    try {
      await vi.waitFor(() => expect(pgCtl(ours, "status")).toBe(0), { timeout: 20_000, interval: 100 });
      expect(calls(ours)).toEqual(["start"]);
    } finally {
      child.kill();
    }
  }, 60_000);

  it("never stops an unrelated live process a stale pid file points at", async () => {
    const stranger = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    strays.push(stranger.pid as number);
    fs.writeFileSync(path.join(ours.pgdata, "postmaster.pid"), `${stranger.pid}\n${ours.pgdata}\n`);
    const child = runWatcher();
    try {
      await vi.waitFor(() => expect(pgCtl(ours, "status")).toBe(0), { timeout: 20_000, interval: 100 });
      expect(calls(ours)).toEqual(["start"]);
      expect(stranger.exitCode).toBeNull();
    } finally {
      child.kill();
    }
  }, 60_000);

  it("never stops another installation's PostgreSQL a stale pid file points at", async () => {
    const other = installation("other");
    expect(pgCtl(other, "start")).toBe(0);
    const otherPid = pidOf(other) as number;
    // Our pid file, stale after a power cut, names that PID, and pg_ctl finds a live postmaster there.
    fs.writeFileSync(path.join(ours.pgdata, "postmaster.pid"), `${otherPid}\n${ours.pgdata}\n`);
    fs.writeFileSync(path.join(path.dirname(ours.pgdata), `signal-${otherPid}`), "");
    const child = runWatcher();
    try {
      await vi.waitFor(() => expect([pidOf(ours) !== otherPid, pgCtl(ours, "status")]).toEqual([true, 0]), { timeout: 20_000, interval: 100 });
      expect(calls(ours)).toEqual(["start"]);
      expect(pgCtl(other, "status")).toBe(0);
      expect(pidOf(other)).toBe(otherPid);
    } finally {
      child.kill();
    }
  }, 60_000);
});
