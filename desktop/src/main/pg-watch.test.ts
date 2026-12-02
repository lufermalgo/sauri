// The Windows PostgreSQL watcher: its decisions with stand-ins, then real processes (a fake pg_ctl that starts a
// fake postmaster outside the watcher's tree, as the real one does) under the real supervisor, on any system.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPostmasterPid, sameFolder, watch, type WatchConfig, type WatchDeps } from "./pg-watch.ts";
import { isAlive, Supervisor } from "./supervisor.ts";

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sauri-pg-watch-")));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("pg-watch decisions", () => {
  const PGDATA = "C:\\Users\\ana\\Sauri\\Database\\pgdata";
  const pidFile = path.join(PGDATA, "postmaster.pid");

  /** Stand-ins: `files` is the disk, `living` the running PIDs; pg_ctl calls are recorded and answered by `answer`. */
  function deps(files: Map<string, string>, living: Set<number>, answer: (args: string[]) => number = () => 0) {
    const calls: string[][] = [];
    const lines: string[] = [];
    const d: WatchDeps = {
      pgCtl: (args) => {
        calls.push(args);
        return answer(args);
      },
      readFile: (file) => files.get(file) ?? null,
      alive: (pid) => living.has(pid),
      sleep: async () => undefined,
      log: (line) => void lines.push(line),
    };
    return { d, calls, lines };
  }
  const config: WatchConfig = { pgCtl: ["pg_ctl"], pgdata: PGDATA, options: "-p 18106", startLog: "start.log" };

  it("reads postmaster.pid's PID and data folder, and compares Windows folders loosely", () => {
    expect(readPostmasterPid(`4242\r\n${PGDATA}\r\n1700000000\r\n`)).toEqual({ pid: 4242, dataDir: PGDATA });
    expect(readPostmasterPid("garbage")).toBeNull();
    expect(readPostmasterPid(null)).toBeNull();
    expect(sameFolder("C:/Users/Ana/Sauri/Database/PGDATA/", PGDATA)).toBe(true);
    expect(sameFolder("C:\\Other\\pgdata", PGDATA)).toBe(false);
  });

  it("starts the server, waits while it runs, and exits 1 when it dies on its own", async () => {
    const files = new Map<string, string>();
    const living = new Set<number>();
    const { d, calls } = deps(files, living, (args) => {
      if (args[0] === "start") {
        files.set(pidFile, `77\n${PGDATA}\n`);
        living.add(77);
      }
      return 0;
    });
    let polls = 0;
    d.sleep = async () => {
      polls += 1;
      if (polls === 3) living.delete(77); // the postmaster crashes: its pid file stays
    };
    expect(await watch(config, d)).toBe(1);
    expect(calls).toEqual([["start", "-w", "-t", "60", "-D", PGDATA, "-o", "-p 18106"]]);
    expect(polls).toBe(3);
  });

  it("exits 0 after a clean shutdown, which removes postmaster.pid", async () => {
    const files = new Map<string, string>();
    const living = new Set<number>();
    const { d } = deps(files, living, () => {
      files.set(pidFile, `77\n${PGDATA}\n`);
      living.add(77);
      return 0;
    });
    d.sleep = async () => {
      living.delete(77);
      files.delete(pidFile);
    };
    expect(await watch(config, d)).toBe(0);
  });

  it("stops a server a crashed Sauri left running in this data folder, then starts a fresh one", async () => {
    const files = new Map([[pidFile, `55\n${PGDATA.toLowerCase()}\n`]]);
    const living = new Set([55]);
    const { d, calls, lines } = deps(files, living, (args) => {
      if (args[0] === "stop") living.delete(55);
      if (args[0] === "start") {
        files.set(pidFile, `77\n${PGDATA}\n`);
        living.add(77);
      }
      return 0;
    });
    d.sleep = async () => void living.delete(77);
    await watch(config, d);
    expect(calls.map((args) => args.slice(0, 1).concat(args.slice(-2)))).toEqual([
      ["stop", "-m", "fast"],
      ["start", "-o", "-p 18106"],
    ]);
    expect(lines[0]).toContain("left behind (PID 55)");
  });

  it("falls back to an immediate stop, and gives up without starting when nothing stops it", async () => {
    const files = new Map([[pidFile, `55\n${PGDATA}\n`]]);
    const { d, calls } = deps(files, new Set([55]), () => 1);
    expect(await watch(config, d)).toBe(1);
    expect(calls.map((args) => args.at(-1))).toEqual(["fast", "immediate"]);
  });

  it("never touches a server whose pid file names another data folder", async () => {
    const files = new Map([[pidFile, "55\nD:\\Program Files\\PostgreSQL\\16\\data\n"]]);
    const { d, calls, lines } = deps(files, new Set([55]));
    expect(await watch(config, d)).toBe(1);
    expect(calls).toEqual([]);
    expect(lines[0]).toContain("not touching it");
  });

  it("starts at once over a stale pid file whose process is gone", async () => {
    const files = new Map([[pidFile, `55\n${PGDATA}\n`]]);
    const { d, calls } = deps(files, new Set(), () => 1);
    expect(await watch(config, d)).toBe(1);
    expect(calls.map((args) => args[0])).toEqual(["start"]);
  });
});

describe("pg-watch with real processes", () => {
  // A fake postmaster: writes postmaster.pid, then runs until a "stop" file appears (a clean shutdown).
  const POSTMASTER = `
    const fs = require("node:fs"), path = require("node:path");
    const pgdata = process.argv[1];
    fs.writeFileSync(path.join(pgdata, "postmaster.pid"), process.pid + "\\n" + pgdata + "\\n");
    setInterval(() => {
      if (!fs.existsSync(path.join(pgdata, "stop"))) return;
      fs.rmSync(path.join(pgdata, "stop"));
      fs.rmSync(path.join(pgdata, "postmaster.pid"));
      process.exit(0);
    }, 50);`;
  // A fake pg_ctl: "start" launches the postmaster detached (outside the caller's tree) and waits for its pid file;
  // "stop" asks it to stop and waits for its pid file to go. Every call is recorded in calls.log.
  const PG_CTL = `
    const fs = require("node:fs"), path = require("node:path"), { spawn } = require("node:child_process");
    const args = process.argv.slice(2), pgdata = args[args.indexOf("-D") + 1];
    fs.appendFileSync(path.join(pgdata, "..", "calls.log"), args.join(" ") + "\\n");
    const pidFile = path.join(pgdata, "postmaster.pid");
    const until = (done) => { const end = Date.now() + 20000; while (!done() && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); return done(); };
    if (args[0] === "start") {
      spawn(process.execPath, ["-e", ${JSON.stringify(POSTMASTER)}, pgdata], { detached: true, stdio: "ignore", windowsHide: true }).unref();
      process.exit(until(() => fs.existsSync(pidFile)) ? 0 : 1);
    }
    if (args[0] === "stop") {
      fs.writeFileSync(path.join(pgdata, "stop"), "");
      process.exit(until(() => !fs.existsSync(pidFile)) ? 0 : 1);
    }`;

  let pgdata: string;
  let pgCtl: string;
  beforeEach(() => {
    pgdata = path.join(dir, "pgdata");
    fs.mkdirSync(pgdata);
    pgCtl = path.join(dir, "pg_ctl.cjs");
    fs.writeFileSync(pgCtl, PG_CTL);
  });
  afterEach(() => {
    // Whatever the test left running stops cleanly.
    if (fs.existsSync(path.join(pgdata, "postmaster.pid"))) spawnSync(process.execPath, [pgCtl, "stop", "-D", pgdata]);
  });

  const postmasterPid = () => readPostmasterPid(fs.existsSync(path.join(pgdata, "postmaster.pid")) ? fs.readFileSync(path.join(pgdata, "postmaster.pid"), "utf8") : null)?.pid;
  const calls = () => fs.readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n").map((line) => line.split(" ")[0] + (line.includes("-m") ? ` ${line.split(" ").at(-1)}` : ""));
  const runner = path.join(import.meta.dirname, "pg-watch-main.ts");
  const typescript = "typescript" in process.features ? [] : ["--experimental-strip-types"];
  const config = (): WatchConfig => ({ pgCtl: [process.execPath, pgCtl], pgdata, options: "-p 18106", startLog: path.join(dir, "logs", "start.log"), pollMs: 50 });

  it("is restarted by the supervisor when the postmaster dies on its own, and starts the server again", async () => {
    const supervisor = new Supervisor(
      { name: "postgres", command: process.execPath, args: [...typescript, runner, JSON.stringify(config())], env: { ...process.env } as Record<string, string>, logFile: path.join(dir, "postgres.log") },
      { healthIntervalMs: 20, readyAfterMs: 100, initialBackoffMs: 50 },
    );
    try {
      await supervisor.start();
      await vi.waitFor(() => expect(postmasterPid()).toBeTypeOf("number"), { timeout: 20_000, interval: 50 });
      const first = postmasterPid() as number;
      process.kill(first, "SIGKILL"); // a crash: postmaster.pid stays behind
      await vi.waitFor(() => expect(postmasterPid()).not.toBe(first), { timeout: 20_000, interval: 50 });
      expect(isAlive(postmasterPid() as number)).toBe(true);
      expect(calls()).toEqual(["start", "start"]);
    } finally {
      await supervisor.stop();
    }
  }, 60_000);

  it("after a Sauri crash, stops the server it left running in this data folder and starts a fresh one", async () => {
    // The previous session's server, still running after Sauri died.
    expect(spawnSync(process.execPath, [pgCtl, "start", "-D", pgdata]).status).toBe(0);
    const left = postmasterPid() as number;
    const child = spawn(process.execPath, [...typescript, runner, JSON.stringify(config())], { stdio: "ignore" });
    try {
      await vi.waitFor(
        () => {
          const now = postmasterPid();
          expect(now).toBeTypeOf("number");
          expect(now).not.toBe(left);
        },
        { timeout: 20_000, interval: 50 },
      );
      expect(isAlive(left)).toBe(false);
      expect(calls()).toEqual(["start", "stop fast", "start"]);
    } finally {
      child.kill();
    }
  }, 60_000);
});
