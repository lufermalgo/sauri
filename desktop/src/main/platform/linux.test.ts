import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultFolders } from "../paths.ts";
import { portPlan } from "../ports.ts";
import { apiSpec, databaseUrl, engineEnv, postgresSpec, type ServiceContext } from "../services.ts";
import { internalPaths, withinOwnedRoots } from "../uninstall.ts";
import { AUTOSTART_FILE, autostartEntry, linux, linuxUpdate, xdgBases } from "./linux.ts";
import { PlatformError } from "./types.ts";

const p = path.posix;
const HOME = "/home/ana";
const RUNTIME = "/opt/Sauri/resources/runtime";
const posixHost = it.runIf(process.platform !== "win32");

describe("linux platform paths", () => {
  it("keeps config, data, logs and cache in the XDG defaults", () => {
    const paths = linux.appPaths({ dev: false, home: HOME, env: {} });
    expect(paths).toEqual({
      dev: false,
      home: HOME,
      dataDir: `${HOME}/.local/share/sauri`,
      configFile: `${HOME}/.config/sauri/config.json`,
      secretsDir: `${HOME}/.config/sauri/secrets`,
      runDir: `${HOME}/.local/share/sauri/run`,
      enginesDir: `${HOME}/.local/share/sauri/engines`,
      componentsDir: `${HOME}/.local/share/sauri/components`,
      updatesDir: `${HOME}/.local/share/sauri/updates`,
      cacheDir: `${HOME}/.cache/sauri`,
      electronDir: `${HOME}/.local/share/sauri/electron`,
      logsDir: `${HOME}/.local/state/sauri/logs`,
    });
    expect(linux.appPaths({ dev: true, home: HOME, env: {} }).dataDir).toBe(`${HOME}/.local/share/sauri-dev`);
  });

  it("follows absolute XDG variables and ignores relative ones", () => {
    const env = { XDG_CONFIG_HOME: "/cfg", XDG_DATA_HOME: "relative/data", XDG_STATE_HOME: "/st", XDG_CACHE_HOME: "/c" };
    expect(xdgBases(HOME, env)).toEqual({ config: "/cfg", data: `${HOME}/.local/share`, state: "/st", cache: "/c" });
  });

  it("an isolated test home never reaches the user's XDG folders", () => {
    const paths = linux.appPaths({ dev: false, home: "/tmp/test-home", env: { XDG_DATA_HOME: "/home/ana/.local/share" } });
    expect(paths.dataDir).toBe("/tmp/test-home/.local/share/sauri");
  });

  it("deletes nothing outside its own folders on uninstall, and never an XDG base (P12)", () => {
    for (const dev of [false, true]) {
      const paths = linux.appPaths({ dev, home: HOME, env: {} });
      const roots = linux.ownedRoots(paths);
      expect(roots.sort()).toEqual([`${HOME}/.cache`, `${HOME}/.config`, `${HOME}/.local/share`, `${HOME}/.local/state`]);
      expect(linux.deletableRoots(paths)).toEqual([]);
      const targets = internalPaths(paths, "com.sauri.desktop", linux);
      for (const target of targets) expect(withinOwnedRoots(target, roots, p)).toBe(true);
      const { home: _home, dev: _dev, ...internal } = paths;
      for (const item of Object.values(internal)) expect(withinOwnedRoots(item, roots, p)).toBe(true);
      for (const root of roots) expect(withinOwnedRoots(root, roots, p)).toBe(false);
    }
    const installed = internalPaths(linux.appPaths({ dev: false, home: HOME, env: {} }), undefined, linux);
    expect(installed).toContain(`${HOME}/.config/autostart/${AUTOSTART_FILE}`);
    const dev = internalPaths(linux.appPaths({ dev: true, home: HOME, env: {} }), undefined, linux);
    expect(dev.some((item) => item.includes("autostart"))).toBe(false);
  });
});

describe("linux services", () => {
  function context(): ServiceContext {
    const paths = linux.appPaths({ dev: false, home: HOME, env: {} });
    return {
      layout: { runtimeDir: RUNTIME, sourceRoot: "/opt/Sauri/resources/app-sources", portalDir: "/opt/Sauri/resources/portal" },
      paths,
      folders: defaultFolders(paths),
      ports: portPlan(41750),
      platform: linux,
    };
  }

  it("passes only the variables a service needs, including the session bus for the keyring", () => {
    const env = linux.baseEnv({
      runtimeDir: RUNTIME,
      home: HOME,
      cacheDir: `${HOME}/.cache/sauri`,
      env: {
        HOME,
        USER: "ana",
        XDG_RUNTIME_DIR: "/run/user/1000",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        LD_PRELOAD: "/tmp/evil.so",
        PYTHONPATH: "/tmp",
        SECRET_TOKEN: "x",
      },
    });
    expect(env.PATH.split(":").slice(0, 2)).toEqual([`${RUNTIME}/bin`, `${RUNTIME}/pg/bin`]);
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
    expect(env.NUMBA_CACHE_DIR).toBe(`${HOME}/.cache/sauri/numba`);
    for (const key of ["LD_PRELOAD", "PYTHONPATH", "SECRET_TOKEN"]) expect(env[key]).toBeUndefined();
  });

  // The service code joins runtime paths with the host's path module: Linux values only come out on a POSIX host.
  posixHost("keeps PostgreSQL on a private socket and stops services by process group", () => {
    const ctx = context();
    expect(databaseUrl(ctx)).toContain(`host=${encodeURIComponent(ctx.paths.runDir)}`);
    expect(postgresSpec(ctx).command).toBe(`${RUNTIME}/pg/bin/postgres`);
    expect(apiSpec(ctx).command).toBe(`${RUNTIME}/python/bin/python3`);
    expect(linux.serviceSpawn).toEqual({ detached: true, windowsHide: false, stdin: "ignore" });
    expect(linux.killGroupAfterExit).toBe(true);
  });

  posixHost("points the speaker engine at the ONNX models its component carries", () => {
    const ctx = context();
    expect(engineEnv(ctx, "diar").SAURI_DIAR_ONNX_MODELS).toBe(`${ctx.paths.componentsDir}/diar/sauri-onnx-models`);
  });

  // Reads the process table the POSIX way.
  posixHost("reads a process's command line", async () => {
    expect(await linux.commandLine(process.pid)).not.toBe("");
    expect(await linux.commandLine(-1)).toBe("");
  });
});

describe("linux open at login", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("quotes the executable as the Desktop Entry spec asks", () => {
    expect(autostartEntry('/opt/My "Sauri"/sauri')).toContain('Exec="/opt/My \\"Sauri\\"/sauri"');
    expect(autostartEntry("/opt/Sauri/sauri")).toContain("Type=Application");
  });

  // XDG variables must be POSIX absolute paths; on Windows the entry would land in the runner's real home.
  posixHost("writes and removes the XDG autostart entry", () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-autostart-"));
    vi.stubEnv("XDG_CONFIG_HOME", config);
    const file = path.join(config, "autostart", AUTOSTART_FILE);
    const app = { setLoginItemSettings: vi.fn() };
    linux.setLaunchAtLogin(true, app);
    expect(fs.readFileSync(file, "utf8")).toContain(`Exec="${process.execPath}"`);
    linux.setLaunchAtLogin(false, app);
    expect(fs.existsSync(file)).toBe(false);
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    fs.rmSync(config, { recursive: true, force: true });
  });

  // Inside an AppImage, process.execPath is a mount that changes on every start; the file itself is $APPIMAGE.
  posixHost("starts the AppImage file at login, not its temporary mount", () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-autostart-"));
    vi.stubEnv("XDG_CONFIG_HOME", config);
    const appImage = path.join(config, "Sauri-0.3.0-linux-x86_64.AppImage");
    fs.writeFileSync(appImage, "app");
    vi.stubEnv("APPIMAGE", appImage);
    linux.setLaunchAtLogin(true, { setLoginItemSettings: vi.fn() });
    const entry = fs.readFileSync(path.join(config, "autostart", AUTOSTART_FILE), "utf8");
    expect(entry).toContain(`Exec="${appImage}"`);
    expect(entry).not.toContain(process.execPath);
    fs.rmSync(config, { recursive: true, force: true });
  });
});

describe("linux updates", () => {
  it("installed from the .deb, names the .deb and never swaps an app in place", () => {
    expect(linuxUpdate({}).assetName("0.3.0")).toBe("Sauri-0.3.0-linux-amd64.deb");
    expect(() => linuxUpdate({}).swap("/opt/Sauri", "/tmp/staged")).toThrow(PlatformError);
  });
});
