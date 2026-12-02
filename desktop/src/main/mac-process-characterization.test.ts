// Pins how the Mac app starts, signals and inspects processes today (spawn options, process-group signals, /bin/ps,
// pg_isready, psql, plutil), so moving that code behind the platform layer cannot change it (design property P5).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These cases pin macOS behaviour: the default platform is macOS on any host (Linux CI included).
vi.mock("./platform/index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./platform/index.ts")>();
  return { ...actual, currentPlatform: () => actual.mac };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn), execFile: vi.fn(actual.execFile) };
});

const childProcess = await import("node:child_process");
const { appPaths, defaultFolders } = await import("./paths.ts");
const { portPlan } = await import("./ports.ts");
const { ensureSecrets, postgresSpec, prepareDatabase } = await import("./services.ts");
const { reapStale, RotatingLog, Supervisor } = await import("./supervisor.ts");
const { bundleVersion } = await import("./updater.ts");

const spawnMock = vi.mocked(childProcess.spawn);
const execFileMock = vi.mocked(childProcess.execFile);
let dir: string;
let kills: [number, string | number | undefined][];
const running: InstanceType<typeof Supervisor>[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-mac-process-"));
  spawnMock.mockClear();
  execFileMock.mockClear();
  kills = [];
  const original = process.kill.bind(process);
  vi.spyOn(process, "kill").mockImplementation((pid: number, sig?: string | number) => {
    if (sig !== 0) kills.push([pid, sig]);
    return original(pid, sig);
  });
});

afterEach(async () => {
  await Promise.all(running.splice(0).map((supervisor) => supervisor.stop()));
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function supervise(script: string, extra: Record<string, unknown> = {}) {
  const supervisor = new Supervisor(
    {
      name: "probe",
      command: process.execPath,
      args: ["-e", script],
      cwd: dir,
      env: { PATH: process.env.PATH ?? "" },
      logFile: path.join(dir, "probe.log"),
      health: async () => true,
      ...extra,
    },
    { healthIntervalMs: 20 },
  );
  running.push(supervisor);
  return supervisor;
}

// Process groups, POSIX signals and /bin/ps: a Windows host has none of them.
describe.runIf(process.platform !== "win32")("mac supervised processes", () => {
  it("spawns each service detached in its own group with stdin ignored", async () => {
    const supervisor = supervise("setInterval(() => {}, 1000)");
    await supervisor.start();
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0][2]).toStrictEqual({
      cwd: dir,
      env: { PATH: process.env.PATH ?? "" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
  });

  it("stops with SIGTERM to the group, then SIGKILL to the group once it exited", async () => {
    const supervisor = supervise("setInterval(() => {}, 1000)");
    await supervisor.start();
    await supervisor.waitReady(5000);
    const pid = supervisor.pid as number;
    await supervisor.stop();
    expect(kills).toEqual([
      [-pid, "SIGTERM"],
      [-pid, "SIGKILL"],
    ]);
  });

  it("signals only the process with killGroup false, and forces it after the stop timeout", async () => {
    const supervisor = supervise("process.on('SIGINT', () => {}); console.log('armed'); setInterval(() => {}, 1000)", {
      killGroup: false,
      stopSignal: "SIGINT",
      stopTimeoutMs: 300,
    });
    await supervisor.start();
    await supervisor.waitReady(5000);
    // Only once the child ignores SIGINT does the stop have to force it.
    await vi.waitFor(() => expect(fs.readFileSync(path.join(dir, "probe.log"), "utf8")).toContain("armed"), { timeout: 5000 });
    const pid = supervisor.pid as number;
    await supervisor.stop();
    expect(kills).toEqual([
      [pid, "SIGINT"],
      [pid, "SIGKILL"],
    ]);
  });

  it("reads a left-behind process's command line with /bin/ps before ending it", async () => {
    const pidFile = path.join(dir, "probe.pid");
    fs.writeFileSync(pidFile, `${process.pid}\n`);
    const log = new RotatingLog(path.join(dir, "reap.log"));
    await reapStale(
      { name: "probe", command: "x", args: [], env: {}, logFile: path.join(dir, "reap.log"), pidFile, processMarker: "no-such-marker-" + Date.now() },
      log,
    );
    log.close();
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0][0]).toBe("/bin/ps");
    expect(execFileMock.mock.calls[0][1]).toEqual(["-p", String(process.pid), "-o", "command="]);
    expect(kills).toEqual([]);
    expect(fs.existsSync(pidFile)).toBe(false);
  });
});

// The macOS platform joins with POSIX paths, so commands built inside a Windows temporary folder are not macOS's.
describe.runIf(process.platform !== "win32")("mac database and bundle commands", () => {
  function context(home = dir) {
    const paths = appPaths({ dev: true, home });
    return {
      layout: { runtimeDir: path.join(dir, "runtime"), sourceRoot: path.join(dir, "src"), portalDir: path.join(dir, "portal") },
      paths,
      folders: defaultFolders(paths),
      ports: portPlan(18100),
    };
  }

  it("checks PostgreSQL with pg_isready on the socket folder", async () => {
    // A short home: the socket path must fit macOS's limit; nothing is created there.
    const ctx = context("/Users/ana");
    expect(await postgresSpec(ctx).health?.()).toBe(false);
    expect(execFileMock.mock.calls[0][0]).toBe(path.join(dir, "runtime", "pg", "bin", "pg_isready"));
    expect(execFileMock.mock.calls[0][1]).toEqual(["-q", "-h", ctx.paths.runDir, "-p", "5432", "-U", "sauri", "-d", "postgres"]);
  });

  it("asks psql through the socket folder whether the database exists", async () => {
    const ctx = context();
    ensureSecrets(ctx.paths);
    const log = new RotatingLog(path.join(dir, "core.log"));
    await expect(prepareDatabase(ctx, log)).rejects.toMatchObject({ code: "database_unreachable" });
    log.close();
    expect(spawnMock.mock.calls[0][0]).toBe(path.join(dir, "runtime", "pg", "bin", "psql"));
    expect(spawnMock.mock.calls[0][1]).toEqual([
      "-h",
      ctx.paths.runDir,
      "-p",
      "5432",
      "-U",
      "sauri",
      "-d",
      "postgres",
      "-tAc",
      "SELECT 1 FROM pg_database WHERE datname = 'sauri'",
    ]);
  });

  it("reads a bundle's version with plutil from Contents/Info.plist", async () => {
    expect(await bundleVersion(path.join(dir, "Sauri.app"))).toBeNull();
    expect(spawnMock.mock.calls[0][0]).toBe("/usr/bin/plutil");
    expect(spawnMock.mock.calls[0][1]).toEqual([
      "-extract",
      "CFBundleShortVersionString",
      "raw",
      "-o",
      "-",
      path.join(dir, "Sauri.app", "Contents", "Info.plist"),
    ]);
  });
});
