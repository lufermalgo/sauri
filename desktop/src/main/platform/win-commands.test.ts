// How the main process starts console programs: hidden on Windows (no console window ever flashes), and with exactly
// the options macOS has always used. child_process is replaced by fakes, so nothing here runs a Windows program.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(), spawnSync: vi.fn(), execFile: vi.fn(), execFileSync: vi.fn() };
});

const childProcess = await import("node:child_process");
const { mac } = await import("./mac.ts");
const { run, startAfterExit } = await import("./run.ts");
const { resetUserSid, win } = await import("./win.ts");
const { defaultFolders } = await import("../paths.ts");
const { portPlan } = await import("../ports.ts");
const { runOnce, postgresSpec } = await import("../services.ts");
const { commandHealth, RotatingLog } = await import("../supervisor.ts");

const spawnMock = vi.mocked(childProcess.spawn);
const spawnSyncMock = vi.mocked(childProcess.spawnSync);
const execFileMock = vi.mocked(childProcess.execFile);
const execFileSyncMock = vi.mocked(childProcess.execFileSync);
const S32 = `${process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows"}\\System32`;
let dir: string;

/** A child that exits with `code` after writing `stdout`. */
function fakeChild(code = 0, stdout = "") {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), unref: vi.fn() });
  setImmediate(() => {
    child.stdout.end(stdout);
    child.stderr.end();
    child.emit("exit", code, null);
    child.emit("close", code);
  });
  return child as unknown as ReturnType<typeof childProcess.spawn>;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-win-commands-"));
  spawnMock.mockReset();
  spawnSyncMock.mockReset();
  execFileMock.mockReset();
  execFileSyncMock.mockReset();
  spawnMock.mockImplementation(() => fakeChild());
  resetUserSid();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("hidden console programs (Requirement 8.5)", () => {
  it("run() adds windowsHide only when asked, so the macOS options stay as they were", async () => {
    await run("/usr/bin/plutil", ["-x"]);
    expect(spawnMock.mock.calls[0][2]).toStrictEqual({ stdio: ["ignore", "pipe", "ignore"] });
    await run("C:\\Windows\\System32\\tar.exe", ["-xf"], { windowsHide: true });
    expect(spawnMock.mock.calls[1][2]).toStrictEqual({ stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  });

  it("runOnce hides initdb, psql and alembic on Windows only", async () => {
    const log = new RotatingLog(path.join(dir, "core.log"));
    await runOnce("initdb", ["-D"], { env: {}, log, platform: win });
    await runOnce("initdb", ["-D"], { env: {}, log, platform: mac });
    log.close();
    expect(spawnMock.mock.calls[0][2]).toStrictEqual({ env: {}, cwd: undefined, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    expect(spawnMock.mock.calls[1][2]).toStrictEqual({ env: {}, cwd: undefined, stdio: ["ignore", "pipe", "pipe"] });
  });

  it("checks PostgreSQL with a hidden pg_isready on Windows", async () => {
    execFileMock.mockImplementation(((_c: string, _a: string[], _o: unknown, cb: (e: Error | null) => void) => {
      cb(null);
      return undefined;
    }) as never);
    const paths = win.appPaths({ dev: false, env: { USERPROFILE: "C:\\Users\\ana", LOCALAPPDATA: "C:\\Users\\ana\\AppData\\Local" } });
    // The supervised watcher (its PID) has reported its own start: only then does pg_isready decide.
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-win-run-"));
    fs.writeFileSync(path.join(runDir, "postgres.pid"), "4242\n");
    fs.writeFileSync(path.join(runDir, "postgres.ready"), "4242\n");
    const ctx = {
      layout: { runtimeDir: "C:\\rt", sourceRoot: "C:\\src", portalDir: "C:\\portal" },
      paths: { ...paths, runDir },
      folders: defaultFolders(paths),
      ports: portPlan(18100),
      platform: win,
    };
    expect(await postgresSpec(ctx).health?.()).toBe(true);
    fs.rmSync(runDir, { recursive: true, force: true });
    expect(execFileMock.mock.calls[0][0]).toBe("C:\\rt\\pg\\bin\\pg_isready.exe");
    expect(execFileMock.mock.calls[0][2]).toMatchObject({ timeout: 3000, windowsHide: true });
    await commandHealth("pg_isready", [], {}, mac);
    expect(execFileMock.mock.calls[1][2]).toStrictEqual({ env: {}, timeout: 3000 });
  });

  it("runs a hidden after-exit launcher to completion, with no window, from its own folder, and says when it failed", () => {
    const launcher = { command: "C:\\Windows\\System32\\cmd.exe", args: ["/d", "/s", "/c", '""x.cmd""'], hidden: true, verbatimArguments: true, cwd: "C:\\t" };
    spawnSyncMock.mockReturnValueOnce({ status: 0 } as never);
    expect(startAfterExit(launcher)).toBe("");
    expect(spawnMock).not.toHaveBeenCalled();
    expect(spawnSyncMock.mock.calls[0][2]).toStrictEqual({ stdio: "ignore", windowsHide: true, timeout: 60_000, windowsVerbatimArguments: true, cwd: "C:\\t" });
    spawnSyncMock.mockReturnValueOnce({ status: 1 } as never);
    expect(startAfterExit(launcher)).toBe("the launcher ended with 1");
    spawnSyncMock.mockReturnValueOnce({ status: null, error: new Error("spawn powershell.exe ENOENT") } as never);
    expect(startAfterExit(launcher)).toBe("spawn powershell.exe ENOENT");
    spawnSyncMock.mockReturnValueOnce({ status: 0 } as never);
    startAfterExit({ ...launcher, env: { SAURI_LAUNCH_SCRIPT: "C:\\x.cmd" } });
    expect(spawnSyncMock.mock.calls[3][2]?.env).toMatchObject({ SAURI_LAUNCH_SCRIPT: "C:\\x.cmd" });
  });

  it("starts the macOS sweep detached with stdin ignored, as before", () => {
    const sweep = mac.afterExitSweep(123, ["/x"]);
    if (!sweep) throw new Error("mac always has a sweep");
    startAfterExit(sweep);
    expect(spawnMock.mock.calls[0][0]).toBe("/bin/sh");
    expect(spawnMock.mock.calls[0][2]).toStrictEqual({ detached: true, stdio: "ignore" });
  });
});

describe("private folders on Windows (D11)", () => {
  it("restricts the folder to the user's SID with icacls, asking whoami once", () => {
    execFileSyncMock.mockImplementation(((command: string) =>
      command.endsWith("whoami.exe") ? '"acme-pc\\ana","S-1-5-21-11-22-33-1001"\r\n' : "") as never);
    win.makePrivateDir(path.join(dir, "secrets"));
    win.makePrivateDir(path.join(dir, "run"));
    expect(fs.statSync(path.join(dir, "secrets")).isDirectory()).toBe(true);
    const calls = execFileSyncMock.mock.calls;
    expect(calls.map((call) => path.win32.basename(call[0] as string))).toEqual(["whoami.exe", "icacls.exe", "icacls.exe"]);
    expect(calls[0][1]).toEqual(["/user", "/fo", "csv", "/nh"]);
    expect(calls[1][1]).toEqual([path.join(dir, "secrets"), "/inheritance:r", "/grant:r", "*S-1-5-21-11-22-33-1001:(OI)(CI)F"]);
    for (const call of calls) {
      expect((call[0] as string).startsWith(S32)).toBe(true);
      expect(call[2]).toMatchObject({ windowsHide: true });
    }
  });

  it("logs and goes on when icacls fails", () => {
    const lines: string[] = [];
    win.useLog?.((line) => lines.push(line));
    execFileSyncMock.mockImplementation(((command: string) => {
      if (command.endsWith("whoami.exe")) return '"pc\\ana","S-1-5-21-1-2-3-1001"';
      throw new Error("Access is denied.");
    }) as never);
    expect(() => win.makePrivateDir(path.join(dir, "secrets"))).not.toThrow();
    expect(lines).toEqual([`private folder ACL not applied to ${path.join(dir, "secrets")}: Access is denied.`]);
    win.useLog?.(() => undefined);
  });
});

describe("reserved ports and the update installer on Windows", () => {
  it("reads netsh hidden, and finds no range when netsh fails", async () => {
    execFileMock.mockImplementationOnce(((_c: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) => {
      cb(null, "Start Port    End Port\r\n----------    --------\r\n     41750       41750     *\r\n");
      return undefined;
    }) as never);
    expect(await win.excludedPortRanges?.()).toEqual([{ start: 41750, end: 41750 }]);
    expect(path.win32.basename(execFileMock.mock.calls[0][0] as string)).toBe("netsh.exe");
    expect(execFileMock.mock.calls[0][2]).toMatchObject({ windowsHide: true });
    execFileMock.mockImplementationOnce(((_c: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) => {
      cb(new Error("netsh missing"), "");
      return undefined;
    }) as never);
    expect(await win.excludedPortRanges?.()).toEqual([]);
  });

  // It writes its script into %TEMP% by a Windows path, which only names a real folder on Windows.
  it.runIf(process.platform === "win32")("starts the installer after exit through its launcher", async () => {
    const installer = path.join(dir, "Sauri-0.3.0-win-x64.exe");
    spawnSyncMock.mockReturnValueOnce({ status: 0 } as never);
    expect(await win.update.openInstaller?.(installer)).toBe("");
    // PowerShell blocked by policy, or its .NET calls by ConstrainedLanguage: the update says it could not start.
    spawnSyncMock.mockReturnValueOnce({ status: 1 } as never);
    expect(await win.update.openInstaller?.(installer)).toBe("the launcher ended with 1");
    const script = path.join(process.env.TEMP ?? os.tmpdir(), `sauri-install-${process.pid}.cmd`);
    try {
      expect(fs.readFileSync(script, "utf8")).toContain(`set "INSTALLER=${installer}"`);
      expect(spawnSyncMock.mock.calls[0][0]).toBe(`${S32}\\WindowsPowerShell\\v1.0\\powershell.exe`);
      expect(spawnSyncMock.mock.calls[0][2]).toMatchObject({ windowsHide: true });
    } finally {
      fs.rmSync(script, { force: true });
    }
  });

  it("says why it cannot start an installer whose path a batch file cannot carry, writing nothing", async () => {
    expect(await win.update.openInstaller?.('C:\\bad"name.exe')).toContain("unsafe_path");
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it("stages the verified installer itself, and reads its version from the version resource through PowerShell", async () => {
    const installer = path.join(dir, "Sauri-0.3.0-win-x64.exe");
    fs.writeFileSync(installer, "MZ");
    expect(await win.update.unpack(installer, path.join(dir, "app"))).toBe(installer);
    expect(await win.update.unpack(path.join(dir, "missing.exe"), path.join(dir, "app"))).toBeNull();
    spawnMock.mockImplementationOnce(() => fakeChild(0, "0.3.0.0\r\n"));
    // A typographic apostrophe in a user name: the path travels as an environment variable, never quoted.
    expect(await win.update.stagedVersion("C:\\Users\\O\u2019Neil\\Sauri-0.3.0-win-x64.exe")).toBe("0.3.0");
    expect(spawnMock.mock.calls[0][0]).toBe(`${S32}\\WindowsPowerShell\\v1.0\\powershell.exe`);
    expect(spawnMock.mock.calls[0][1]).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-Item -LiteralPath $env:SAURI_INSTALLER).VersionInfo.ProductVersion",
    ]);
    expect(spawnMock.mock.calls[0][2]).toMatchObject({ windowsHide: true, env: { SAURI_INSTALLER: "C:\\Users\\O\u2019Neil\\Sauri-0.3.0-win-x64.exe" } });
    spawnMock.mockImplementationOnce(() => fakeChild(0, "0.3.0\r\n"));
    expect(await win.update.stagedVersion("a.exe")).toBe("0.3.0");
    spawnMock.mockImplementationOnce(() => fakeChild(0, "not a version"));
    expect(await win.update.stagedVersion("a.exe")).toBeNull();
    spawnMock.mockImplementationOnce(() => fakeChild(1, ""));
    expect(await win.update.stagedVersion("a.exe")).toBeNull();
  });
});
