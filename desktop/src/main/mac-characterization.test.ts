// Pins what the Mac app computes today (paths, environment, commands, names), so moving that code behind the
// platform layer cannot change a single value (design property P5).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appPaths, defaultFolders } from "./paths.ts";
import { portPlan } from "./ports.ts";
import {
  apiSpec,
  baseEnv,
  bundleLayout,
  coreEnv,
  databaseUrl,
  engineEnv,
  engineSpec,
  postgresSpec,
  resourcesLayout,
  type ServiceContext,
  workerSpec,
} from "./services.ts";
import { afterExitSweep, internalPaths, planUninstall, UninstallError } from "./uninstall.ts";
import { zipName } from "./updater.ts";

// These cases pin macOS behaviour: the default platform is macOS on any host (Linux CI included).
vi.mock("./platform/index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./platform/index.ts")>();
  return { ...actual, currentPlatform: () => actual.mac };
});

const HOME = "/Users/ana";
const DATA = `${HOME}/Library/Application Support/Sauri`;
const RESOURCES = "/Applications/Sauri.app/Contents/Resources";
const RUNTIME = `${RESOURCES}/runtime`;
const SOURCES = `${RESOURCES}/app-sources`;
/** Shared service code joins these paths with the host's path module, so the macOS values come out on a POSIX host only. */
const posixHost = it.runIf(process.platform !== "win32");

function context(): ServiceContext {
  const paths = appPaths({ dev: false, home: HOME });
  return { layout: resourcesLayout(RESOURCES), paths, folders: defaultFolders(paths), ports: portPlan(18100) };
}

beforeEach(() => {
  vi.stubEnv("HOME", HOME);
  vi.stubEnv("LANG", "es_CO.UTF-8");
  vi.stubEnv("TMPDIR", "/private/tmp/fixture/");
  vi.stubEnv("USER", "ana");
  vi.stubEnv("LOGNAME", "ana");
});

afterEach(() => vi.unstubAllEnvs());

describe("mac internal paths", () => {
  it("keeps data under Application Support and logs under Logs", () => {
    expect(appPaths({ dev: false, home: HOME })).toStrictEqual({
      dev: false,
      home: HOME,
      dataDir: DATA,
      configFile: `${DATA}/config.json`,
      secretsDir: `${DATA}/secrets`,
      runDir: `${DATA}/run`,
      enginesDir: `${DATA}/engines`,
      componentsDir: `${DATA}/components`,
      updatesDir: `${DATA}/updates`,
      cacheDir: `${DATA}/cache`,
      electronDir: `${DATA}/electron`,
      logsDir: `${HOME}/Library/Logs/Sauri`,
    });
  });

  it("uses Sauri-dev in development and resolves a relative home", () => {
    const dev = appPaths({ dev: true, home: `${HOME}/./sub/..` });
    expect(dev.home).toBe(HOME);
    expect(dev.dataDir).toBe(`${HOME}/Library/Application Support/Sauri-dev`);
    expect(dev.logsDir).toBe(`${HOME}/Library/Logs/Sauri-dev`);
    expect(dev.electronDir).toBe(`${HOME}/Library/Application Support/Sauri-dev/electron`);
  });

  it("lists the uninstaller's internal paths under ~/Library", () => {
    const paths = appPaths({ dev: false, home: HOME });
    expect(internalPaths(paths, "com.sauri.desktop")).toEqual([
      DATA,
      `${HOME}/Library/Logs/Sauri`,
      `${HOME}/Library/Caches/com.sauri.desktop`,
      `${HOME}/Library/HTTPStorages/com.sauri.desktop`,
      `${HOME}/Library/Preferences/com.sauri.desktop.plist`,
      `${HOME}/Library/Saved Application State/com.sauri.desktop.savedState`,
    ]);
    expect(internalPaths(paths)).toEqual([DATA, `${HOME}/Library/Logs/Sauri`]);
  });

  it("refuses an internal path outside ~/Library with outside_library", () => {
    const paths = { ...appPaths({ dev: false, home: HOME }), logsDir: `${HOME}/Logs/Sauri` };
    let error: unknown;
    try {
      planUninstall({ paths, installId: "install", appBundle: null });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(UninstallError);
    expect((error as UninstallError).code).toBe("outside_library");
    expect((error as UninstallError).detail).toBe(`${HOME}/Logs/Sauri`);
  });

  it("sweeps after exit with /bin/sh", () => {
    expect(afterExitSweep(4242, ["/x/a", "/x/b"])).toEqual({
      command: "/bin/sh",
      args: [
        "-c",
        'pid="$1"; shift; while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done; for p in "$@"; do [ -L "$p" ] || rm -rf -- "$p"; done',
        "sauri-uninstall",
        "4242",
        "/x/a",
        "/x/b",
      ],
    });
  });
});

describe("mac bundle and update names", () => {
  it("names the update zip for macOS arm64", () => {
    expect(zipName("0.2.5")).toBe("Sauri-0.2.5-mac-arm64.zip");
  });

  posixHost("finds the code inside Contents/Resources", () => {
    expect(bundleLayout("/Applications/Sauri.app")).toEqual({
      runtimeDir: RUNTIME,
      sourceRoot: SOURCES,
      portalDir: `${RESOURCES}/portal`,
    });
  });
});

describe("mac service environment", () => {
  posixHost("builds the minimal environment from the parent's HOME, LANG, TMPDIR, USER and LOGNAME", () => {
    vi.stubEnv("DATABASE_URL", "postgresql://developer-shell/should-not-leak");
    const env = baseEnv(context());
    expect(env).toStrictEqual({
      PATH: `${RUNTIME}/bin:${RUNTIME}/pg/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME,
      LANG: "es_CO.UTF-8",
      TMPDIR: "/private/tmp/fixture/",
      PYTHONNOUSERSITE: "1",
      PYTHONSAFEPATH: "1",
      PYTHONUNBUFFERED: "1",
      PYTHONPYCACHEPREFIX: `${DATA}/cache/pycache`,
      USER: "ana",
      LOGNAME: "ana",
    });
    expect(Object.keys(env)).toEqual([
      "PATH",
      "HOME",
      "LANG",
      "TMPDIR",
      "PYTHONNOUSERSITE",
      "PYTHONSAFEPATH",
      "PYTHONUNBUFFERED",
      "PYTHONPYCACHEPREFIX",
      "USER",
      "LOGNAME",
    ]);
  });

  it("falls back to the app's home, en_US.UTF-8 and /tmp", () => {
    vi.stubEnv("HOME", undefined);
    vi.stubEnv("LANG", "");
    vi.stubEnv("TMPDIR", undefined);
    vi.stubEnv("USER", undefined);
    vi.stubEnv("LOGNAME", "");
    const env = baseEnv(context());
    expect(env.HOME).toBe(HOME);
    expect(env.LANG).toBe("en_US.UTF-8");
    expect(env.TMPDIR).toBe("/tmp");
    expect("USER" in env).toBe(false);
    expect("LOGNAME" in env).toBe(false);
  });

  posixHost("joins PYTHONPATH with ':' and points at the runtime's binaries", () => {
    const ctx = context();
    expect(coreEnv(ctx, { api: true }).PYTHONPATH).toBe(`${SOURCES}/backend:${RUNTIME}/components/core`);
    const asr = engineEnv(ctx, "asr");
    expect(asr.PYTHONPATH).toBe(`${SOURCES}/backend/engine-common:${RUNTIME}/components/asr-engine`);
    expect(asr).toMatchObject({
      WHISPER_CLI: `${RUNTIME}/bin/whisper-cli`,
      SAURI_ASR_VAD_CLI: `${RUNTIME}/bin/whisper-vad-speech-segments`,
      SAURI_PARAKEET_CLI: `${RUNTIME}/bin/fluidaudiocli`,
    });
    const llm = engineEnv(ctx, "llm");
    expect(llm.PYTHONPATH).toBe(`${SOURCES}/backend/engine-common:${RUNTIME}/components/llm-engine`);
    expect(llm).toMatchObject({ SAURI_LLAMA_SERVER: `${RUNTIME}/bin/llama-server`, SAURI_LLAMA_PORT: "18104" });
    expect(engineEnv(ctx, "host").PYTHONPATH).toBe(`${SOURCES}/backend/engine-common:${RUNTIME}/components/host-engine`);
  });

  it("reaches PostgreSQL through its socket folder", () => {
    expect(databaseUrl(context())).toBe(
      "postgresql+asyncpg://sauri@/sauri?host=%2FUsers%2Fana%2FLibrary%2FApplication%20Support%2FSauri%2Frun",
    );
  });

  posixHost("runs PostgreSQL on a private socket with no TCP port", () => {
    const spec = postgresSpec(context());
    const pgdata = `${HOME}/Sauri/Database/pgdata`;
    expect(spec).toMatchObject({
      name: "postgres",
      command: `${RUNTIME}/pg/bin/postgres`,
      args: ["-D", pgdata, "-k", `${DATA}/run`, "-p", "5432", "-c", "listen_addresses=", "-c", "unix_socket_permissions=0700"],
      logFile: `${HOME}/Library/Logs/Sauri/postgres.log`,
      pidFile: `${DATA}/run/postgres.pid`,
      processMarker: pgdata,
      stopSignal: "SIGINT",
      stopTimeoutMs: 30_000,
      killGroup: false,
    });
    // The Windows pg_ctl stop never applies here: macOS keeps signalling the postmaster.
    expect(spec.stopCommand).toBeUndefined();
    expect(spec.env).toStrictEqual(baseEnv(context()));
  });

  posixHost("starts the Python services with the runtime's python3", () => {
    const ctx = context();
    const python = `${RUNTIME}/python/bin/python3`;
    expect(apiSpec(ctx)).toMatchObject({ command: python, cwd: `${SOURCES}/backend`, pidFile: `${DATA}/run/api.pid` });
    expect(workerSpec(ctx)).toMatchObject({ command: python, args: ["-m", "app.worker"] });
    expect(engineSpec(ctx, "asr")).toMatchObject({
      command: python,
      processMarker: `native_main:app --app-dir ${SOURCES}/backend/asr-engine`,
      logFile: `${HOME}/Library/Logs/Sauri/asr-engine.log`,
    });
  });
});
