import { type ChildProcess, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defaultFolders, pgDataDir } from "../paths.ts";
import { portPlan } from "../ports.ts";
import {
  apiSpec,
  checkDatabaseAddress,
  coreEnv,
  databaseUrl,
  engineEnv,
  postgresAddressArgs,
  PG_WATCH_SCRIPT,
  postgresSpec,
  databaseLeftRunning,
  type ServiceContext,
  startupPortsToCheck,
} from "../services.ts";
import { internalPaths, withinOwnedRoots } from "../uninstall.ts";
import { mac } from "./mac.ts";
import { PlatformError } from "./types.ts";
import { readEnv, WIN_INHERITED_VARIABLES, win, winCommandLineQuery, winForceStopCommand } from "./win.ts";

const w = path.win32;
const PROFILE = "C:\\Users\\ana";
const LOCAL = "C:\\Users\\ana\\AppData\\Local";
const RUNTIME = "C:\\Users\\ana\\AppData\\Local\\Programs\\Sauri\\resources\\runtime";

/** A parent environment as Windows hands it out: mixed-case names plus variables that must never pass. */
const PARENT: NodeJS.ProcessEnv = {
  SystemRoot: "C:\\Windows",
  windir: "C:\\Windows",
  SystemDrive: "C:",
  USERPROFILE: PROFILE,
  USERNAME: "ana",
  USERDOMAIN: "ACME",
  APPDATA: "C:\\Users\\ana\\AppData\\Roaming",
  LOCALAPPDATA: LOCAL,
  ProgramData: "C:\\ProgramData",
  TEMP: "C:\\Users\\ana\\AppData\\Local\\Temp",
  TMP: "C:\\Users\\ana\\AppData\\Local\\Temp",
  PATHEXT: ".COM;.EXE;.BAT;.CMD",
  ComSpec: "C:\\Windows\\system32\\cmd.exe",
  NUMBER_OF_PROCESSORS: "8",
  PROCESSOR_ARCHITECTURE: "AMD64",
  Path: "C:\\Python312;C:\\Windows\\system32",
  DATABASE_URL: "postgresql://developer-shell/should-not-leak",
  PYTHONPATH: "C:\\elsewhere",
  HOME: "C:\\not-the-profile",
  PSModulePath: "C:\\modules",
};

describe("win app paths (design D5)", () => {
  it("keeps everything under %LOCALAPPDATA%\\Sauri, logs included", () => {
    const data = `${LOCAL}\\Sauri`;
    expect(win.appPaths({ dev: false, env: PARENT })).toStrictEqual({
      dev: false,
      home: PROFILE,
      dataDir: data,
      configFile: `${data}\\config.json`,
      secretsDir: `${data}\\secrets`,
      runDir: `${data}\\run`,
      enginesDir: `${data}\\engines`,
      componentsDir: `${data}\\components`,
      updatesDir: `${data}\\updates`,
      cacheDir: `${data}\\cache`,
      electronDir: `${data}\\electron`,
      logsDir: `${data}\\logs`,
    });
  });

  it.each([
    ["development", { dev: true, env: PARENT }, PROFILE, `${LOCAL}\\Sauri-dev`],
    ["lower-case names", { dev: false, env: { userprofile: PROFILE, localappdata: "D:\\Local" } }, PROFILE, "D:\\Local\\Sauri"],
    ["no LOCALAPPDATA", { dev: false, env: { USERPROFILE: PROFILE } }, PROFILE, `${LOCAL}\\Sauri`],
    [
      "a test home replaces USERPROFILE and LOCALAPPDATA",
      { dev: true, home: "D:\\fixture\\home", env: PARENT },
      "D:\\fixture\\home",
      "D:\\fixture\\home\\AppData\\Local\\Sauri-dev",
    ],
  ])("%s", (_name, opts, home, dataDir) => {
    const paths = win.appPaths(opts);
    expect(paths.home).toBe(home);
    expect(paths.dataDir).toBe(dataDir);
    expect(paths.logsDir).toBe(`${dataDir}\\logs`);
  });

  it("owns only its data folder and the per-user install folder", () => {
    expect(win.ownedRoots(win.appPaths({ dev: false, env: PARENT }))).toEqual([`${LOCAL}\\Sauri`, `${LOCAL}\\Programs\\Sauri`]);
    expect(win.ownedRoots(win.appPaths({ dev: true, env: PARENT }))).toEqual([`${LOCAL}\\Sauri-dev`, `${LOCAL}\\Programs\\Sauri`]);
  });

  it("deletes nothing outside the owned roots on uninstall (P12)", () => {
    for (const dev of [false, true]) {
      const paths = win.appPaths({ dev, env: PARENT });
      const roots = win.ownedRoots(paths);
      const targets = [...internalPaths(paths, "com.sauri.desktop", win), ...internalPaths(paths, undefined, win)];
      expect(targets.length).toBeGreaterThan(0);
      const deletable = win.deletableRoots(paths);
      expect(deletable).toEqual([paths.dataDir]);
      for (const target of targets) expect(withinOwnedRoots(target, roots, w, deletable)).toBe(true);
      const { home: _home, dev: _dev, dataDir: _data, ...internal } = paths;
      for (const item of Object.values(internal)) expect(withinOwnedRoots(item, [roots[0]], w)).toBe(true);
    }
    const roots = win.ownedRoots(win.appPaths({ dev: false, env: PARENT }));
    for (const outside of [LOCAL, `${LOCAL}\\Sauri-other`, `${LOCAL}\\Sauri\\..\\Other`, PROFILE, "D:\\Sauri"]) {
      expect(withinOwnedRoots(outside, roots, w)).toBe(false);
    }
  });

  it("lists the data folder once: the logs are inside it", () => {
    const paths = win.appPaths({ dev: false, env: PARENT });
    expect(win.internalPaths(paths, "com.sauri.desktop")).toEqual([paths.dataDir]);
  });
});

describe("win service environment (Requirement 8.5, P6)", () => {
  const input = { runtimeDir: RUNTIME, home: PROFILE, cacheDir: `${LOCAL}\\Sauri\\cache` };

  it("passes only the allow-list, with PATH into the runtime and the system folders", () => {
    expect(win.baseEnv({ ...input, env: PARENT })).toStrictEqual({
      PATH: [
        `${RUNTIME}\\bin`,
        `${RUNTIME}\\bin\\whisper`,
        `${RUNTIME}\\bin\\llama`,
        `${RUNTIME}\\pg\\bin`,
        "C:\\Windows\\System32",
        "C:\\Windows",
        "C:\\Windows\\System32\\Wbem",
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
      ].join(";"),
      SYSTEMROOT: "C:\\Windows",
      WINDIR: "C:\\Windows",
      SYSTEMDRIVE: "C:",
      USERPROFILE: PROFILE,
      USERNAME: "ana",
      USERDOMAIN: "ACME",
      APPDATA: "C:\\Users\\ana\\AppData\\Roaming",
      LOCALAPPDATA: LOCAL,
      PROGRAMDATA: "C:\\ProgramData",
      TEMP: "C:\\Users\\ana\\AppData\\Local\\Temp",
      TMP: "C:\\Users\\ana\\AppData\\Local\\Temp",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      COMSPEC: "C:\\Windows\\system32\\cmd.exe",
      NUMBER_OF_PROCESSORS: "8",
      PROCESSOR_ARCHITECTURE: "AMD64",
      HOME: PROFILE,
      PYTHONNOUSERSITE: "1",
      PYTHONSAFEPATH: "1",
      PYTHONUNBUFFERED: "1",
      PYTHONPYCACHEPREFIX: `${LOCAL}\\Sauri\\cache\\pycache`,
      NUMBA_CACHE_DIR: `${LOCAL}\\Sauri\\cache\\numba`,
      PYTHONUTF8: "1",
      SAURI_STOP_ON_STDIN_EOF: "1",
      PSModulePath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
    });
  });

  const allowed = new Set<string>([
    ...WIN_INHERITED_VARIABLES,
    "PATH",
    "HOME",
    "PYTHONNOUSERSITE",
    "PYTHONSAFEPATH",
    "PYTHONUNBUFFERED",
    "PYTHONPYCACHEPREFIX",
    "NUMBA_CACHE_DIR",
    "PYTHONUTF8",
    "SAURI_STOP_ON_STDIN_EOF",
    "PSModulePath",
  ]);

  it.each([
    ["a full parent", PARENT],
    ["an empty parent", {}],
    ["only windir", { windir: "E:\\Win" }],
    ["empty values", { SYSTEMROOT: "", TEMP: "", USERPROFILE: "" }],
    ["upper-case names", Object.fromEntries(Object.entries(PARENT).map(([key, value]) => [key.toUpperCase(), value]))],
  ])("never lets anything else through: %s", (_name, env) => {
    const out = win.baseEnv({ ...input, env });
    for (const key of Object.keys(out)) expect(allowed.has(key)).toBe(true);
    for (const value of Object.values(out)) expect(value).not.toBe("");
    expect(Object.values(out).join("\n")).not.toContain("should-not-leak");
    for (const required of ["SYSTEMROOT", "USERPROFILE", "TEMP", "PATHEXT"]) {
      expect(required in out).toBe(readEnv(env, required) !== undefined);
    }
    const root = readEnv(env, "SYSTEMROOT") ?? readEnv(env, "WINDIR") ?? "C:\\Windows";
    expect(out.PATH.split(";")).toEqual([
      `${RUNTIME}\\bin`,
      `${RUNTIME}\\bin\\whisper`,
      `${RUNTIME}\\bin\\llama`,
      `${RUNTIME}\\pg\\bin`,
      `${root}\\System32`,
      root,
      `${root}\\System32\\Wbem`,
      `${root}\\System32\\WindowsPowerShell\\v1.0`,
    ]);
    expect(out.HOME).toBe(readEnv(env, "USERPROFILE") ?? PROFILE);
    // Without it, every Windows PowerShell the services start (pg-watch's command line query) takes 18 to 30 s.
    expect(out.PSModulePath).toBe(`${root}\\System32\\WindowsPowerShell\\v1.0\\Modules`);
  });

  it.runIf(process.platform === "win32")("lets PowerShell read a live process's command line from the services' environment", () => {
    const env = win.baseEnv({ ...input, env: process.env });
    const powershell = `${env.SYSTEMROOT}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    const query = `(Get-CimInstance Win32_Process -Filter "ProcessId=${process.pid}").CommandLine`;
    const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", query], {
      env,
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout.toLowerCase()).toContain(path.basename(process.execPath).toLowerCase());
  });

  it.each([
    [{ Path: "x" }, "PATH", "x"],
    [{ path: "x" }, "PATH", "x"],
    [{ path: "", PATH: "y" }, "Path", "y"],
    [{ SystemRoot: "C:\\W" }, "SYSTEMROOT", "C:\\W"],
    [{}, "TEMP", undefined],
  ])("reads %o's %s ignoring case", (env, name, value) => {
    expect(readEnv(env, name)).toBe(value);
  });
});

describe("win executables, processes and database", () => {
  it("names the runtime's binaries with .exe and lists paths with ';'", () => {
    expect(win.pythonExecutable(RUNTIME)).toBe(`${RUNTIME}\\python\\python.exe`);
    expect(win.executable(`${RUNTIME}\\pg\\bin`, "postgres")).toBe(`${RUNTIME}\\pg\\bin\\postgres.exe`);
    expect(win.executable(`${RUNTIME}/bin`, "whisper-cli")).toBe(`${RUNTIME}\\bin\\whisper-cli.exe`);
    expect(win.pathListSeparator).toBe(";");
    expect(win.database).toEqual({ transport: "tcp", portOffset: 6 });
  });

  it("spawns services hidden, in no group, with stdin as the stop channel (D2)", () => {
    expect(win.serviceSpawn).toEqual({ detached: false, windowsHide: true, stdin: "pipe" });
    expect(win.killGroupAfterExit).toBe(false);
    let ended = 0;
    const child = { stdin: { destroyed: false, end: () => (ended += 1) } } as unknown as ChildProcess;
    expect(win.requestStop({ pid: 10, child }, { signal: "SIGTERM", group: true })).toBe(true);
    expect(ended).toBe(1);
    expect(win.requestStop({ pid: 10 }, { signal: "SIGTERM", group: true })).toBe(false);
    const closed = { stdin: { destroyed: true, end: () => (ended += 1) } } as unknown as ChildProcess;
    expect(win.requestStop({ pid: 10, child: closed }, { signal: "SIGTERM", group: true })).toBe(false);
    expect(ended).toBe(1);
  });

  it("forces a stop with taskkill /T /F and reads command lines through CIM, from SystemRoot", () => {
    expect(winForceStopCommand(4242, { SystemRoot: "D:\\Win" })).toEqual({
      command: "D:\\Win\\System32\\taskkill.exe",
      args: ["/PID", "4242", "/T", "/F"],
    });
    expect(winCommandLineQuery(4242, {})).toEqual({
      command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", '(Get-CimInstance Win32_Process -Filter "ProcessId=4242").CommandLine'],
    });
    for (const pid of [0, -1, 1.5, Number.NaN]) {
      expect(winForceStopCommand(pid, {})).toBeNull();
      expect(winCommandLineQuery(pid, {})).toBeNull();
    }
  });

  it.runIf(process.platform !== "win32")("creates the folder and only logs when the ACL cannot be set (D11)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-win-"));
    const lines: string[] = [];
    win.useLog?.((line) => lines.push(line));
    try {
      // whoami.exe and icacls.exe do not exist here: the folder is still made and nothing throws.
      win.makePrivateDir(path.join(dir, "a", "b"));
      expect(fs.statSync(path.join(dir, "a", "b")).isDirectory()).toBe(true);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("private folder ACL not applied");
    } finally {
      win.useLog?.(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // main.ts calls these at start-up and during an uninstall: they must never throw in a packaged Windows app.
  it("registers the launch at login in the user's Run key with this Sauri.exe", () => {
    const calls: unknown[] = [];
    for (const on of [true, false]) win.setLaunchAtLogin(on, { setLoginItemSettings: (settings) => calls.push(settings) });
    expect(calls).toEqual([
      { openAtLogin: true, path: process.execPath },
      { openAtLogin: false, path: process.execPath },
    ]);
  });

  it("downloads the installer, which is the staged update it hands over instead of swapping (D10)", async () => {
    expect(win.update.install).toBe("installer");
    expect(win.update.assetName("0.3.0")).toBe("Sauri-0.3.0-win-x64.exe");
    expect(win.update.bundleMarker("C:\\u\\Sauri-0.3.0-win-x64.exe")).toBe("C:\\u\\Sauri-0.3.0-win-x64.exe");
    await expect(win.update.swap("C:\\a", "C:\\b")).rejects.toThrow(PlatformError);
    expect(win.deletesAfterExit).toBe(true);
  });

  // PowerShell reads the version resource (and starts slowly), so this one runs on the Windows CI machine.
  it.runIf(process.platform === "win32")("reads an installer's version from its version resource", async () => {
    // node.exe carries the same ProductVersion field as the NSIS installer.
    expect(await win.update.stagedVersion(process.execPath)).toBe(process.versions.node);
    expect(await win.update.stagedVersion(path.join(os.tmpdir(), "no-such-installer.exe"))).toBeNull();
  }, 60_000);
});

describe("services on Windows", () => {
  function context(): ServiceContext {
    const paths = win.appPaths({ dev: false, env: PARENT });
    return {
      layout: { runtimeDir: RUNTIME, sourceRoot: `${RUNTIME}\\..\\app-sources`, portalDir: `${RUNTIME}\\..\\portal` },
      paths,
      folders: defaultFolders(paths),
      ports: portPlan(18100),
      platform: win,
    };
  }

  it("asks pg_ctl whether a crashed Sauri left our PostgreSQL running, only when its pid file is there", async () => {
    const database = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-left-running-"));
    try {
      const ctx = { ...context(), folders: { ...context().folders, database } };
      const answers: string[][] = [];
      const status = (code: number) => async (command: string, args: string[]) => {
        answers.push([command, ...args]);
        return { code, stdout: "" };
      };
      expect(await databaseLeftRunning(ctx, status(0))).toBe(false);
      expect(answers).toEqual([]);
      fs.mkdirSync(pgDataDir(ctx.folders), { recursive: true });
      fs.writeFileSync(path.join(pgDataDir(ctx.folders), "postmaster.pid"), "4242\n");
      expect(await databaseLeftRunning(ctx, status(0))).toBe(true);
      expect(answers[0]).toEqual([`${RUNTIME}\\pg\\bin\\pg_ctl.exe`, "status", "-D", pgDataDir(ctx.folders)]);
      expect(await databaseLeftRunning(ctx, status(3))).toBe(false);
      expect(await databaseLeftRunning({ ...ctx, platform: mac }, status(0))).toBe(false);
    } finally {
      fs.rmSync(database, { recursive: true, force: true });
    }
  });

  it("stops PostgreSQL with its own fast shutdown, never a kill first, and an immediate one before a kill (Requirement 8.2)", () => {
    const ctx = context();
    const spec = postgresSpec(ctx);
    const { ELECTRON_RUN_AS_NODE, ...env } = spec.env;
    expect(ELECTRON_RUN_AS_NODE).toBe("1");
    const pgCtl = `${RUNTIME}\\pg\\bin\\pg_ctl.exe`;
    expect(spec.stopCommand).toEqual({ command: pgCtl, args: ["stop", "-D", pgDataDir(ctx.folders), "-m", "fast", "-w"], env });
    expect(spec.forceStopCommand).toEqual({ command: pgCtl, args: ["stop", "-D", pgDataDir(ctx.folders), "-m", "immediate", "-w"], env });
  });

  it("runs PostgreSQL on 127.0.0.1 at api + 6 through pg_ctl, watched by Sauri itself as Node (D6)", () => {
    const ctx = context();
    const spec = postgresSpec(ctx);
    expect(spec.command).toBe(process.execPath);
    expect(spec.args[0]).toBe(PG_WATCH_SCRIPT);
    const logs = path.join(ctx.paths.logsDir, "postgres");
    expect(JSON.parse(spec.args[1])).toEqual({
      pgCtl: [`${RUNTIME}\\pg\\bin\\pg_ctl.exe`],
      postgres: `${RUNTIME}\\pg\\bin\\postgres.exe`,
      pgdata: pgDataDir(ctx.folders),
      options: [
        "-p 18106 -c listen_addresses=127.0.0.1",
        "-c logging_collector=on",
        `-c "log_directory=${logs.replace(/\\/g, "/")}"`,
        "-c log_filename=postgresql-%a.log -c log_rotation_age=1440 -c log_rotation_size=0 -c log_truncate_on_rotation=on",
      ].join(" "),
      startLog: path.join(logs, "start.log"),
      readyFile: path.join(ctx.paths.runDir, "postgres.ready"),
    });
    expect(spec.processMarker).toBe(pgDataDir(ctx.folders));
    expect(postgresAddressArgs(ctx)).toEqual(["-h", "127.0.0.1", "-p", "18106"]);
    expect(databaseUrl(ctx)).toBe("postgresql+asyncpg://sauri@127.0.0.1:18106/sauri");
    expect(coreEnv(ctx, { api: true }).DATABASE_URL).toBe("postgresql+asyncpg://sauri@127.0.0.1:18106/sauri");
  });

  it("checks PostgreSQL's port before starting, and no socket path length", () => {
    expect(startupPortsToCheck(portPlan(18100), win)).toEqual([18100, 18101, 18102, 18103, 18104, 18105, 18106]);
    // After the first-run setup our own PostgreSQL holds 18106: not a reason to stop.
    expect(startupPortsToCheck(portPlan(18100), win, { ownDatabaseRunning: true })).toEqual([18100, 18101, 18102, 18103, 18104, 18105]);
    const long = { ...context().paths, runDir: `C:\\${"x".repeat(200)}\\run` };
    expect(() => checkDatabaseAddress(long, win)).not.toThrow();
  });

  it("starts Python from python.exe with ';' between PYTHONPATH entries", () => {
    const ctx = context();
    expect(apiSpec(ctx).command).toBe(`${RUNTIME}\\python\\python.exe`);
    expect(coreEnv(ctx, { api: false }).PYTHONPATH.split(";")).toHaveLength(2);
    const asr = engineEnv(ctx, "asr");
    expect(asr.PYTHONPATH.split(";")).toHaveLength(2);
    // Each project in its own folder with its own ggml libraries (design D8).
    expect(asr.WHISPER_CLI).toBe(`${RUNTIME}\\bin\\whisper\\whisper-cli.exe`);
    expect(asr.SAURI_ASR_VAD_CLI).toBe(`${RUNTIME}\\bin\\whisper\\whisper-vad-speech-segments.exe`);
    expect(engineEnv(ctx, "llm").SAURI_LLAMA_SERVER).toBe(`${RUNTIME}\\bin\\llama\\llama-server.exe`);
    expect(asr.SAURI_STOP_ON_STDIN_EOF).toBe("1");
  });
});

describe("stopping a service on Windows", () => {
  it("runs the service's stop command instead of closing its stdin when it has one", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-win-stop-"));
    const marker = path.join(dir, "stopped");
    try {
      const stopCommand = { command: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "ok")`], env: {} };
      expect(win.requestStop({ pid: 1 }, { signal: "SIGINT", group: false, stopCommand })).toBe(true);
      // A fresh node process can take seconds to start on a busy runner.
      await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true), { timeout: 20_000, interval: 50 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("asks a Python service to stop by closing its stdin, and says so when there is no stdin to close", () => {
    let ended = false;
    const child = { stdin: { destroyed: false, end: () => { ended = true; } } } as unknown as ChildProcess;
    expect(win.requestStop({ pid: 1, child }, { signal: "SIGTERM", group: true })).toBe(true);
    expect(ended).toBe(true);
    expect(win.requestStop({ pid: 1 }, { signal: "SIGTERM", group: true })).toBe(false);
  });
});
