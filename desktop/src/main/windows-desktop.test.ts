// The Windows desktop integration seen from the modules that use the platform: the PostgreSQL access file, the
// provider-key store, the development runtime, the updater's swap after exit and the uninstall's second pass.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultFolders, devRuntimeDir, pgDataDir } from "./paths.ts";
import { mac } from "./platform/mac.ts";
import { type Platform, type SwapInfo } from "./platform/types.ts";
import { win } from "./platform/win.ts";
import { portPlan } from "./ports.ts";
import { engineEnv, ENGINE_NAMES, initDatabase, type ServiceContext, TCP_PG_HBA } from "./services.ts";
import { RotatingLog } from "./supervisor.ts";
import { appBundleOf, runUninstall, type UninstallDeps, type UninstallPlan } from "./uninstall.ts";
import { type ApplyDeps, applyUpdate, backupDir, recoverFailedSwap, type Staged } from "./updater.ts";

/** Uses POSIX paths or a shell script; the Windows CI job skips it. */
const posixOnly = it.runIf(process.platform !== "win32");

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-win-desktop-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const LOCAL = "C:\\Users\\ana\\AppData\\Local";
const WIN_ENV: NodeJS.ProcessEnv = { USERPROFILE: "C:\\Users\\ana", LOCALAPPDATA: LOCAL };

function winContext(): ServiceContext {
  const paths = win.appPaths({ dev: false, env: WIN_ENV });
  return {
    layout: { runtimeDir: `${LOCAL}\\Programs\\Sauri\\resources\\runtime`, sourceRoot: "C:\\src", portalDir: "C:\\portal" },
    paths,
    folders: defaultFolders(paths),
    ports: portPlan(18100),
    platform: win,
  };
}

describe("PostgreSQL over TCP (D6)", () => {
  /** A stand-in initdb that writes initdb's permissive pg_hba.conf into the folder after -D. */
  function fakeRuntime(): string {
    const runtime = path.join(dir, "runtime");
    fs.mkdirSync(path.join(runtime, "pg", "bin"), { recursive: true });
    fs.writeFileSync(
      path.join(runtime, "pg", "bin", "initdb"),
      '#!/bin/sh\nmkdir -p "$2"\necho 16 > "$2/PG_VERSION"\nprintf "local all all trust\\nhost all all ::1/128 trust\\n" > "$2/pg_hba.conf"\n',
      { mode: 0o755 },
    );
    return runtime;
  }

  async function init(platform: Platform): Promise<string> {
    const home = path.join(dir, "home");
    const paths = mac.appPaths({ dev: true, home, env: {} });
    fs.mkdirSync(paths.secretsDir, { recursive: true });
    fs.writeFileSync(path.join(paths.secretsDir, "database_password"), "x\n");
    const ctx: ServiceContext = {
      layout: { runtimeDir: fakeRuntime(), sourceRoot: dir, portalDir: dir },
      paths,
      folders: defaultFolders(paths),
      ports: portPlan(18100),
      platform,
    };
    const log = new RotatingLog(path.join(dir, "init.log"));
    await initDatabase(ctx, log);
    log.close();
    return fs.readFileSync(path.join(pgDataDir(ctx.folders), "pg_hba.conf"), "utf8");
  }

  it("lets only the sauri role in, from 127.0.0.1, with its password", () => {
    expect(TCP_PG_HBA.split("\n").filter((line) => line && !line.startsWith("#"))).toEqual([
      "host all sauri 127.0.0.1/32 scram-sha-256",
    ]);
    expect(TCP_PG_HBA.startsWith("# ")).toBe(true);
  });

  posixOnly("replaces initdb's access file when the database listens on TCP", async () => {
    expect(await init({ ...mac, database: { transport: "tcp", portOffset: 6 } })).toBe(TCP_PG_HBA);
  });

  posixOnly("leaves initdb's access file alone on a private socket (macOS)", async () => {
    expect(await init(mac)).toBe("local all all trust\nhost all all ::1/128 trust\n");
  });
});

describe("provider keys on Windows (D11)", () => {
  it("tells the host and LLM engines to keep provider keys with DPAPI under secrets\\providers", () => {
    const ctx = winContext();
    for (const name of ["host", "llm"] as const) {
      expect(engineEnv(ctx, name)).toMatchObject({
        SAURI_SECRET_STORE: "dpapi",
        SAURI_SECRETS_DIR: `${LOCAL}\\Sauri\\secrets\\providers`,
      });
    }
    for (const name of ["asr", "diar"] as const) expect(engineEnv(ctx, name).SAURI_SECRET_STORE).toBeUndefined();
  });

  it("adds nothing on macOS", () => {
    const paths = mac.appPaths({ dev: true, home: "/Users/ana", env: {} });
    const ctx: ServiceContext = { ...winContext(), paths, folders: defaultFolders(paths), platform: mac, layout: { runtimeDir: "/rt", sourceRoot: "/src", portalDir: "/p" } };
    for (const name of ENGINE_NAMES) {
      expect(engineEnv(ctx, name).SAURI_SECRET_STORE).toBeUndefined();
      expect(engineEnv(ctx, name).SAURI_SECRETS_DIR).toBeUndefined();
    }
  });
});

describe("the development runtime", () => {
  it("is %LOCALAPPDATA%\\sauri-runtime-build\\runtime-current on Windows", () => {
    expect(devRuntimeDir(WIN_ENV, win)).toBe(`${LOCAL}\\sauri-runtime-build\\runtime-current`);
    expect(devRuntimeDir({ USERPROFILE: "D:\\Users\\bo" }, win)).toBe("D:\\Users\\bo\\AppData\\Local\\sauri-runtime-build\\runtime-current");
  });

  posixOnly("stays in ~/Library/Caches on macOS, and SAURI_RUNTIME_DIR wins everywhere", () => {
    expect(devRuntimeDir({}, mac, "/Users/ana")).toBe("/Users/ana/Library/Caches/sauri-runtime-build/runtime-current");
    expect(devRuntimeDir({ SAURI_RUNTIME_DIR: "/r" }, mac)).toBe("/r");
    expect(devRuntimeDir({ ...WIN_ENV, SAURI_RUNTIME_DIR: "E:\\rt" }, win)).toBe("E:\\rt");
  });
});

describe("the installed app on Windows", () => {
  it("is Sauri.exe's folder under %LOCALAPPDATA%\\Programs\\Sauri, nothing else", () => {
    expect(win.installedApp?.(`${LOCAL}\\Programs\\Sauri\\Sauri.exe`, WIN_ENV)).toBe(`${LOCAL}\\Programs\\Sauri`);
    expect(win.installedApp?.(`${LOCAL.toLowerCase()}\\programs\\sauri\\SAURI.EXE`, WIN_ENV)).toBe(`${LOCAL.toLowerCase()}\\programs\\sauri`);
    expect(win.installedApp?.("C:\\Program Files\\Sauri\\Sauri.exe", WIN_ENV)).toBeNull();
    expect(win.installedApp?.(`${LOCAL}\\Programs\\Sauri\\resources\\Sauri.exe`, WIN_ENV)).toBeNull();
    expect(win.installedApp?.(`${LOCAL}\\Programs\\Sauri\\electron.exe`, WIN_ENV)).toBeNull();
  });

  it("is what the updater and the uninstaller act on, only for the packaged app", () => {
    const exe = `${LOCAL}\\Programs\\Sauri\\Sauri.exe`;
    // This Mac cannot write to C:\…, so it reads as not writable; the path is what matters here.
    expect(appBundleOf(exe, true, win, WIN_ENV)).toEqual({ path: `${LOCAL}\\Programs\\Sauri`, writable: false });
    expect(appBundleOf(exe, false, win, WIN_ENV)).toBeNull();
    expect(appBundleOf("C:\\Downloads\\Sauri.exe", true, win, WIN_ENV)).toBeNull();
  });

  posixOnly("is still the .app three levels up on macOS", () => {
    const app = path.join(dir, "Sauri.app");
    fs.mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
    expect(appBundleOf(path.join(app, "Contents", "MacOS", "Sauri"), true, mac)).toEqual({ path: app, writable: true });
  });
});

describe("applying an update on Windows (D10)", () => {
  function deps(calls: string[], swaps: SwapInfo[]): ApplyDeps {
    return {
      processing: async () => 0,
      stopServices: async () => void calls.push("stop"),
      startDatabase: async () => void calls.push("db-start"),
      stopDatabase: async () => void calls.push("db-stop"),
      migrate: async () => true,
      restartServices: async () => void calls.push("restart"),
      swap: async (_current, _staged, info) => void swaps.push(info),
      applied: (version) => void calls.push(`applied ${version}`),
      relaunch: (restart) => void calls.push(restart ? "relaunch" : "quit"),
      log: () => undefined,
    };
  }

  async function apply(platform: Platform) {
    const databaseDir = path.join(dir, "Database");
    fs.mkdirSync(path.join(databaseDir, "pgdata"), { recursive: true });
    fs.writeFileSync(path.join(databaseDir, "pgdata", "PG_VERSION"), "16\n");
    const staged: Staged = { version: "0.3.0", appPath: path.join(dir, "updates", "0.3.0", "app"), zipPath: "z", sha256: "" };
    const calls: string[] = [];
    const swaps: SwapInfo[] = [];
    const result = await applyUpdate({
      staged,
      bundle: { path: path.join(dir, "Programs", "Sauri"), writable: true },
      databaseDir,
      fromVersion: "0.2.5",
      deps: deps(calls, swaps),
      platform,
    });
    return { result, calls, swaps, databaseDir };
  }

  it("migrates first, hands the swap helper the version and the database copy, then only quits", async () => {
    const { result, calls, swaps, databaseDir } = await apply(win);
    expect(result).toEqual({ ok: true, version: "0.3.0" });
    expect(swaps).toEqual([{ version: "0.3.0", backup: backupDir(databaseDir, "0.2.5") }]);
    expect(calls).toEqual(["stop", "db-start", "db-stop", "applied 0.3.0", "quit"]);
  });

  it("relaunches itself on macOS", async () => {
    expect((await apply(mac)).calls.at(-1)).toBe("relaunch");
  });
});

describe("a swap that failed after exit", () => {
  function database(): { databaseDir: string; backup: string; updatesDir: string } {
    const databaseDir = path.join(dir, "Database");
    const backup = backupDir(databaseDir, "0.2.5");
    fs.mkdirSync(path.join(databaseDir, "pgdata"), { recursive: true });
    fs.writeFileSync(path.join(databaseDir, "pgdata", "PG_VERSION"), "migrated for 0.3.0\n");
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, "PG_VERSION"), "as 0.2.5 left it\n");
    const updatesDir = path.join(dir, "updates");
    fs.mkdirSync(updatesDir);
    return { databaseDir, backup, updatesDir };
  }

  it("restores pgdata from the copy made before the migration and forgets the report", () => {
    const { databaseDir, backup, updatesDir } = database();
    fs.writeFileSync(path.join(updatesDir, "swap-failed.json"), JSON.stringify({ version: "0.3.0", backup }));
    const lines: string[] = [];
    expect(recoverFailedSwap({ updatesDir, databaseDir, log: (line) => lines.push(line) })).toEqual({ version: "0.3.0", restored: true });
    expect(fs.readFileSync(path.join(databaseDir, "pgdata", "PG_VERSION"), "utf8")).toBe("as 0.2.5 left it\n");
    expect(fs.existsSync(path.join(updatesDir, "swap-failed.json"))).toBe(false);
    expect(fs.existsSync(backup)).toBe(true);
    expect(lines[0]).toContain("0.3.0 was not applied");
  });

  it("restores nothing from a folder outside <database>/backups", () => {
    const { databaseDir, updatesDir } = database();
    const elsewhere = path.join(dir, "pgdata-elsewhere");
    fs.mkdirSync(elsewhere);
    for (const backup of [elsewhere, path.join(databaseDir, "backups", "..", "pgdata"), 42]) {
      fs.writeFileSync(path.join(updatesDir, "swap-failed.json"), JSON.stringify({ version: "0.3.0", backup }));
      expect(recoverFailedSwap({ updatesDir, databaseDir, log: () => undefined })).toEqual({ version: "0.3.0", restored: false });
    }
    expect(fs.readFileSync(path.join(databaseDir, "pgdata", "PG_VERSION"), "utf8")).toBe("migrated for 0.3.0\n");
  });

  it("does nothing when no swap failed", () => {
    const { databaseDir, updatesDir } = database();
    expect(recoverFailedSwap({ updatesDir, databaseDir, log: () => undefined })).toBeNull();
    expect(recoverFailedSwap({ updatesDir: path.join(dir, "none"), databaseDir, log: () => undefined })).toBeNull();
  });
});

describe("uninstalling while files are in use (Windows)", () => {
  function deps(plan: UninstallPlan, afterExit: boolean, trashed: string[]): UninstallDeps {
    return {
      plan: () => plan,
      processing: async () => 0,
      confirm: async () => ({ proceed: true, removeApp: true }),
      confirmProcessing: async () => true,
      trashFolders: async () => false,
      stopServices: async () => undefined,
      trash: async (target) => void trashed.push(target),
      afterExit,
    };
  }

  /** A data folder that cannot be removed, as a file in use makes it on Windows (here: its parent is read-only). */
  function lockedPlan(): UninstallPlan {
    const data = path.join(dir, "locked", "Sauri");
    fs.mkdirSync(path.join(data, "electron"), { recursive: true });
    fs.writeFileSync(path.join(data, "electron", "Cookies"), "x");
    fs.chmodSync(path.dirname(data), 0o500);
    return { internal: [{ path: data, bytes: 1 }], refused: [], folders: [], appBundle: { path: path.join(dir, "Programs", "Sauri"), writable: true } };
  }

  afterEach(() => {
    const locked = path.join(dir, "locked");
    if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
  });

  // POSIX permissions stand in for a locked file; Windows ignores them on folders.
  it.runIf(process.platform !== "win32")("leaves what it cannot remove now, and the app, to the after-exit sweep", async () => {
    const trashed: string[] = [];
    const plan = lockedPlan();
    const report = await runUninstall(deps(plan, true, trashed));
    expect(report?.deferred).toEqual([plan.internal[0].path]);
    expect(report?.failed).toEqual([]);
    expect(report?.appRemoved).toBe(true);
    expect(trashed).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("reports the same failure and trashes the app itself where nothing waits for exit (macOS)", async () => {
    const trashed: string[] = [];
    const plan = lockedPlan();
    const report = await runUninstall(deps(plan, false, trashed));
    expect(report?.deferred).toEqual([]);
    expect(report?.failed.map((item) => item.path)).toEqual([plan.internal[0].path]);
    expect(trashed).toEqual([plan.appBundle?.path]);
  });
});
