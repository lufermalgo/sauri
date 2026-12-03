// The PostgreSQL watcher (desktop/src/main/pg-watch.ts) against the real PostgreSQL of an installed Windows runtime:
// what a power cut, a crash or a stale pid file leaves behind. Windows CI only; prints a JSON report, exits 1 at the
// first failure. Run with Node 22.18+ (it loads the watcher's TypeScript as is).
//
// Usage: node desktop/scripts/pg-watch-windows-check.mjs <runtime folder>
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const runtime = path.resolve(process.argv[2] ?? "");
const bin = path.join(runtime, "pg", "bin");
const runner = path.resolve(import.meta.dirname, "..", "src", "main", "pg-watch-main.ts");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pg-watch-check-"));
const report = { cases: {} };
const children = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pg = (tool, args) =>
  spawnSync(path.join(bin, `${tool}.exe`), args, { encoding: "utf8", windowsHide: true, timeout: 120_000 });
// The server pg_ctl starts inherits pg_ctl's handles: with pipes, spawnSync would wait for the server to end.
const pgStart = (target) => {
  const fd = fs.openSync(path.join(root, target.name, "pg_ctl.log"), "a");
  try {
    const options = `-p ${target.port} -c listen_addresses=127.0.0.1`;
    const log = path.join(root, target.name, "server.log");
    return spawnSync(path.join(bin, "pg_ctl.exe"), ["start", "-w", "-t", "60", "-D", target.pgdata, "-o", options, "-l", log], {
      stdio: ["ignore", fd, fd],
      windowsHide: true,
      timeout: 120_000,
    }).status;
  } finally {
    fs.closeSync(fd);
  }
};
const status = (pgdata) => pg("pg_ctl", ["status", "-D", pgdata]).status;
const postmasterPid = (pgdata) => {
  try {
    return Number(fs.readFileSync(path.join(pgdata, "postmaster.pid"), "utf8").split(/\r?\n/)[0]);
  } catch {
    return null;
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(what, probe, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await probe()) return;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A data folder initialised by the runtime's own initdb, listening on its own port. */
function cluster(name, port) {
  const pgdata = path.join(root, name, "pgdata");
  fs.mkdirSync(path.dirname(pgdata), { recursive: true });
  const init = pg("initdb", ["-D", pgdata, "-U", "sauri", "--auth=trust", "-E", "UTF8", "--no-locale"]);
  if (init.status !== 0) throw new Error(`initdb ${name}: ${init.stderr}`);
  return { name, pgdata, port };
}

function watcher(target) {
  const config = {
    pgCtl: [path.join(bin, "pg_ctl.exe")],
    postgres: path.join(bin, "postgres.exe"),
    pgdata: target.pgdata,
    options: `-p ${target.port} -c listen_addresses=127.0.0.1`,
    startLog: path.join(root, target.name, "start.log"),
    pollMs: 500,
  };
  const child = spawn(process.execPath, [runner, JSON.stringify(config)], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  children.push(child);
  return { child, exited, output: () => out, startLog: config.startLog };
}

// `pg_ctl status` says "running" as soon as postmaster.pid names a live PID, while the server may still be starting;
// a stop sent then cancels the start. The watcher logs "server running" only after `pg_ctl start -w` returned.
async function ready(w, extra = () => true) {
  await until("our server", async () => {
    if ((await Promise.race([w.exited, sleep(0).then(() => "running")])) !== "running") {
      const log = fs.existsSync(w.startLog) ? fs.readFileSync(w.startLog, "utf8") : "(no start log)";
      throw new Error(`the watcher ended before the server ran: ${w.output()}\n${log}`);
    }
    return w.output().includes("server running") && extra();
  });
}

async function check(name, run) {
  const t0 = Date.now();
  console.log(`--- ${name}`);
  report.cases[name] = { ...(await run()), seconds: Math.round((Date.now() - t0) / 100) / 10 };
  console.log(`    ok ${JSON.stringify(report.cases[name])}`);
}

const ours = cluster("ours", 18150);
const other = cluster("other", 18151);

try {
  await check("a stale pid file whose PID is gone", async () => {
    fs.writeFileSync(path.join(ours.pgdata, "postmaster.pid"), `999999\n${ours.pgdata}\n`);
    const w = watcher(ours);
    await ready(w);
    pg("pg_ctl", ["stop", "-D", ours.pgdata, "-m", "fast", "-w"]);
    const code = await w.exited;
    if (code !== 0) throw new Error(`the watcher ended with ${code} after a clean stop: ${w.output()}`);
    return { watcher_exit: code };
  });

  await check("a stale pid file pointing at an unrelated live process", async () => {
    const stranger = spawn(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "PING.EXE"), ["-n", "600", "127.0.0.1"], {
      stdio: "ignore",
      windowsHide: true,
    });
    children.push(stranger);
    fs.writeFileSync(path.join(ours.pgdata, "postmaster.pid"), `${stranger.pid}\n${ours.pgdata}\n`);
    const w = watcher(ours);
    await ready(w);
    if (!alive(stranger.pid)) throw new Error("the unrelated process was ended");
    if (w.output().includes("stopping it first")) throw new Error(`the watcher tried to stop it: ${w.output()}`);
    pg("pg_ctl", ["stop", "-D", ours.pgdata, "-m", "fast", "-w"]);
    await w.exited;
    stranger.kill();
    return { stranger_untouched: true };
  });

  await check("a stale pid file pointing at another data folder's PostgreSQL", async () => {
    if (pgStart(other) !== 0) throw new Error(`the other server did not start: ${fs.readFileSync(path.join(root, "other", "pg_ctl.log"), "utf8")}`);
    const otherPid = postmasterPid(other.pgdata);
    fs.writeFileSync(path.join(ours.pgdata, "postmaster.pid"), `${otherPid}\n${ours.pgdata}\n`);
    const w = watcher(ours);
    await ready(w, () => postmasterPid(ours.pgdata) !== otherPid);
    if (status(other.pgdata) !== 0 || postmasterPid(other.pgdata) !== otherPid) throw new Error("the other server was touched");
    pg("pg_ctl", ["stop", "-D", ours.pgdata, "-m", "fast", "-w"]);
    await w.exited;
    pg("pg_ctl", ["stop", "-D", other.pgdata, "-m", "fast", "-w"]);
    return { other_server_untouched: true, removed_stale_file: w.output().includes("stale") };
  });

  await check("a crash leaves the server running; the next watcher stops it in order and starts it again", async () => {
    const first = watcher(ours);
    await ready(first);
    const left = postmasterPid(ours.pgdata);
    spawnSync("taskkill.exe", ["/F", "/PID", String(first.child.pid)], { windowsHide: true });
    await first.exited;
    if (status(ours.pgdata) !== 0) throw new Error("the server did not outlive its watcher");
    const second = watcher(ours);
    await ready(second, () => postmasterPid(ours.pgdata) !== left);
    if (!second.output().includes("stopping it first")) throw new Error(`no fast stop first: ${second.output()}`);
    return { left_behind_pid: left, fresh_pid: postmasterPid(ours.pgdata) };
  });

  // The watcher started last (the crash case's second one) still watches our server.
  await check("the server dies on its own: the watcher ends with 1", async () => {
    const running = children.at(-1);
    const exited = new Promise((resolve) => running.once("exit", (code) => resolve(code)));
    const pid = postmasterPid(ours.pgdata);
    spawnSync("taskkill.exe", ["/F", "/PID", String(pid)], { windowsHide: true });
    const code = await Promise.race([exited, sleep(60_000).then(() => "timeout")]);
    if (code !== 1) throw new Error(`the watcher ended with ${code}`);
    return { watcher_exit: code };
  });
  report.passed = true;
} catch (error) {
  report.passed = false;
  report.error = error instanceof Error ? error.message : String(error);
  console.error(`FAILED: ${report.error}`);
} finally {
  for (const child of children) if (child.exitCode === null) child.kill();
  for (const target of [ours, other]) if (status(target.pgdata) === 0) pg("pg_ctl", ["stop", "-D", target.pgdata, "-m", "immediate", "-w"]);
}

const text = JSON.stringify(report, null, 2);
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### PostgreSQL watcher on real PostgreSQL\n\n\`\`\`json\n${text}\n\`\`\`\n`);
process.exit(report.passed ? 0 : 1);
