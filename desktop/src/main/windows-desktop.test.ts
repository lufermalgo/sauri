// The Windows desktop integration seen from the modules that use the platform: the PostgreSQL access file, the
// provider-key store, the development runtime, updates by installer and the uninstall's second pass.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultFolders, devRuntimeDir, pgDataDir } from "./paths.ts";
import { mac } from "./platform/mac.ts";
import type { Platform } from "./platform/types.ts";
import { win } from "./platform/win.ts";
import { portPlan } from "./ports.ts";
import { engineEnv, ENGINE_NAMES, initDatabase, type ServiceContext, TCP_PG_HBA } from "./services.ts";
import { RotatingLog } from "./supervisor.ts";
import { appBundleOf, runUninstall, type UninstallDeps, type UninstallPlan } from "./uninstall.ts";
import { type ApplyDeps, applyUpdate, type Staged } from "./updater.ts";

vi.mock("electron", () => ({ dialog: { showMessageBox: vi.fn() } }));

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

describe("the CUDA component on Windows (D7)", () => {
  it("points whisper.cpp, llama.cpp and the host's device probe at components\\cuda", () => {
    const ctx = winContext();
    for (const name of ["host", "asr", "llm"] as const) {
      expect(engineEnv(ctx, name).SAURI_GGML_CUDA_DIR).toBe(`${LOCAL}\\Sauri\\components\\cuda`);
    }
    expect(engineEnv(ctx, "diar").SAURI_GGML_CUDA_DIR).toBeUndefined();
    expect(engineEnv(ctx, "host").SAURI_LLAMA_SERVER).toMatch(/\\bin\\llama\\llama-server\.exe$/);
  });

  it("adds nothing on macOS, whose host never starts llama-server to probe", () => {
    const paths = mac.appPaths({ dev: true, home: "/Users/ana", env: {} });
    const ctx: ServiceContext = { ...winContext(), paths, folders: defaultFolders(paths), platform: mac, layout: { runtimeDir: "/rt", sourceRoot: "/src", portalDir: "/p" } };
    for (const name of ENGINE_NAMES) expect(engineEnv(ctx, name).SAURI_GGML_CUDA_DIR).toBeUndefined();
    expect(engineEnv(ctx, "host").SAURI_LLAMA_SERVER).toBeUndefined();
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

describe("updating (D10)", () => {
  function deps(calls: string[]): ApplyDeps {
    return {
      processing: async () => {
        calls.push("processing");
        return 0;
      },
      stopServices: async () => void calls.push("stop"),
      startDatabase: async () => void calls.push("db-start"),
      stopDatabase: async () => void calls.push("db-stop"),
      migrate: async () => true,
      restartServices: async () => void calls.push("restart"),
      swap: async () => void calls.push("swap"),
      applied: (version) => void calls.push(`applied ${version}`),
      relaunch: () => void calls.push("relaunch"),
      log: () => undefined,
    };
  }

  async function apply(bundle: { path: string; writable: boolean } | null) {
    const databaseDir = path.join(dir, "Database");
    fs.mkdirSync(path.join(databaseDir, "pgdata"), { recursive: true });
    fs.writeFileSync(path.join(databaseDir, "pgdata", "PG_VERSION"), "16\n");
    const zipPath = path.join(dir, "updates", "0.3.0", "Sauri-0.3.0-win-x64.exe");
    const staged: Staged = { version: "0.3.0", appPath: zipPath, zipPath, sha256: "" };
    const calls: string[] = [];
    const result = await applyUpdate({ staged, bundle, databaseDir, fromVersion: "0.2.5", deps: deps(calls) });
    return { result, calls, zipPath, databaseDir };
  }

  it("never swaps on Windows: Sauri stops in order, starts the verified installer and quits, touching no data", async () => {
    expect(win.update.install).toBe("installer");
    const { UpdateController } = await import("./update-menu.ts");
    const installer = path.join(dir, "0.3.0", "Sauri-0.3.0-win-x64.exe");
    fs.mkdirSync(path.dirname(installer), { recursive: true });
    fs.writeFileSync(installer, "MZ");
    fs.writeFileSync(path.join(dir, "staged.json"), JSON.stringify({ version: "0.3.0", appPath: installer, zipPath: installer, sha256: "x" }));
    const calls: string[] = [];
    const applyDeps = deps(calls);
    const controller = new UpdateController({
      currentVersion: "0.2.5",
      source: { repo: "owner/sauri", feedUrl: "http://127.0.0.1:9/feed.json", loopback: true },
      updatesDir: dir,
      databaseDir: () => path.join(dir, "Database"),
      bundle: () => ({ path: `${LOCAL}\\Programs\\Sauri`, writable: true }),
      autoCheck: () => false,
      saveAutoCheck: () => undefined,
      locale: () => "es",
      deps: () => applyDeps,
      log: () => undefined,
      onChange: () => undefined,
      platform: () => win,
      openPath: async (file: string) => {
        calls.push(`open ${path.basename(file)}`);
        return "";
      },
      quit: () => void calls.push("quit"),
    });
    expect(controller.status()).toMatchObject({ state: "ready", version: "0.3.0" });
    await controller.apply();
    expect(calls).toEqual(["processing", "stop", "open Sauri-0.3.0-win-x64.exe", "quit"]);
    expect(fs.existsSync(path.join(dir, "Database", "backups"))).toBe(false);
  });

  posixOnly("still swaps the .app in place and relaunches on macOS, as before", async () => {
    const app = path.join(dir, "Sauri.app");
    fs.mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
    const bundle = appBundleOf(path.join(app, "Contents", "MacOS", "Sauri"), true, mac);
    expect(bundle).toEqual({ path: app, writable: true });
    const { result, calls } = await apply(bundle);
    expect(result).toEqual({ ok: true, version: "0.3.0" });
    expect(calls).toEqual(["processing", "stop", "db-start", "db-stop", "swap", "applied 0.3.0", "relaunch"]);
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
