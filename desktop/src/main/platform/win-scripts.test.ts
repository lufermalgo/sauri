// The Windows helper scripts (the uninstall sweep and how it is launched) and the parsers of system tool output. Their text is
// checked here on any machine; the end-to-end runs need cmd.exe and only run on Windows (the Windows CI job).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { portPlan, portsInRanges, unavailablePorts } from "../ports.ts";
import { mac } from "./mac.ts";
import { PlatformError } from "./types.ts";
import {
  cmdValue,
  parseExcludedPortRanges,
  parseWhoamiSid,
  UNINSTALLER,
  win,
  winAfterExitLauncher,
  winExcludedPortsCommand,
  winPrivateDirCommand,
  winScriptCommand,
  winInstallerScript,
  winSweepScript,
} from "./win.ts";

const ENV: NodeJS.ProcessEnv = { SystemRoot: "C:\\Windows" };
const S32 = "C:\\Windows\\System32";
const INSTALL = "C:\\Users\\ana\\AppData\\Local\\Programs\\Sauri";
const UPDATES = "C:\\Users\\ana\\AppData\\Local\\Sauri\\updates";

const lines = (script: string) => script.split("\r\n");

describe("private folders (D11)", () => {
  it("reads the SID from whoami's CSV line", () => {
    expect(parseWhoamiSid('"acme-pc\\ana","S-1-5-21-1004336348-1177238915-682003330-1001"\r\n')).toBe(
      "S-1-5-21-1004336348-1177238915-682003330-1001",
    );
    expect(parseWhoamiSid("")).toBeNull();
    expect(parseWhoamiSid('"acme-pc\\ana","not a sid"')).toBeNull();
  });

  it("grants the user alone, removing what the folder inherited, with icacls from System32", () => {
    expect(winPrivateDirCommand("C:\\d\\secrets", "S-1-5-21-1-2-3-1001", ENV)).toEqual({
      command: `${S32}\\icacls.exe`,
      args: ["C:\\d\\secrets", "/inheritance:r", "/grant:r", "*S-1-5-21-1-2-3-1001:(OI)(CI)F"],
    });
  });
});

describe("reserved ports (Requirement 9.2)", () => {
  const ENGLISH = [
    "",
    "Protocol tcp Port Exclusion Ranges",
    "",
    "Start Port    End Port",
    "----------    --------",
    "      5357        5357",
    "     41700       41799",
    "     50000       50059     *",
    "",
    "* - Administered port exclusions.",
    "",
  ].join("\r\n");
  const SPANISH = [
    "",
    "Intervalos de exclusión de puertos del protocolo tcp",
    "",
    "Puerto inicial    Puerto final",
    "--------------    ------------",
    "     41753       41753",
    "",
    "* - Exclusiones de puertos administradas.",
  ].join("\n");

  it("reads every range, administered ones included, whatever the system language", () => {
    expect(parseExcludedPortRanges(ENGLISH)).toEqual([
      { start: 5357, end: 5357 },
      { start: 41700, end: 41799 },
      { start: 50000, end: 50059 },
    ]);
    expect(parseExcludedPortRanges(SPANISH)).toEqual([{ start: 41753, end: 41753 }]);
    expect(parseExcludedPortRanges("")).toEqual([]);
    expect(parseExcludedPortRanges("  9 1\n 70000 70001\n")).toEqual([]);
  });

  it("asks netsh in System32 for TCP's excluded ranges", () => {
    expect(winExcludedPortsCommand(ENV)).toEqual({
      command: `${S32}\\netsh.exe`,
      args: ["interface", "ipv4", "show", "excludedportrange", "protocol=tcp"],
    });
  });

  it("names each port of the block (PostgreSQL's included) that falls in a reserved range", () => {
    const block = [18100, 18101, 18102, 18103, 18104, 18105, 18106];
    expect(portsInRanges(block, [{ start: 18105, end: 18200 }])).toEqual([18105, 18106]);
    expect(portsInRanges(block, [{ start: 18000, end: 18099 }, { start: 18107, end: 18107 }])).toEqual([]);
  });

  it("reports reserved ports through the same busy-port check, and asks nothing where there is no list", async () => {
    const plan = portPlan(43100);
    const block = [plan.api, plan.asr, plan.diar, plan.llm, plan.llama, plan.host, plan.api + 6];
    const reserving = { ...win, excludedPortRanges: async () => [{ start: 43103, end: 43103 }] };
    expect(await unavailablePorts(block, reserving)).toEqual([43103]);
    expect(await unavailablePorts(block, mac)).toEqual([]);
  });
});

describe("helper script launch", () => {
  it("is started hidden through cmd.exe /d /s /c with the script quoted as Node does for a shell", () => {
    expect(winScriptCommand(`${UPDATES}\\helper.cmd`, UPDATES, ENV)).toEqual({
      command: `${S32}\\cmd.exe`,
      args: ["/d", "/s", "/c", `""${UPDATES}\\helper.cmd""`],
      hidden: true,
      verbatimArguments: true,
      cwd: UPDATES,
    });
  });

  it("is launched by a hidden PowerShell that starts it with no window and ends, so it outlives Sauri", () => {
    // Any apostrophe, ASCII or typographic, in a path: paths travel as environment variables, never quoted.
    const script = `${UPDATES}\\it's O\u2019Neil\\helper.cmd`;
    const launcher = winAfterExitLauncher(script, UPDATES, ENV);
    expect(launcher.command).toBe(`${S32}\\WindowsPowerShell\\v1.0\\powershell.exe`);
    expect(launcher.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(launcher).toMatchObject({
      hidden: true,
      cwd: UPDATES,
      env: { SAURI_LAUNCH_PROGRAM: `${S32}\\cmd.exe`, SAURI_LAUNCH_SCRIPT: script, SAURI_LAUNCH_FOLDER: UPDATES },
    });
    expect(launcher.verbatimArguments).toBeUndefined();
    expect(Buffer.from(launcher.args[3], "base64").toString("utf16le").split("; ")).toEqual([
      "$ErrorActionPreference = 'Stop'",
      "$ProgressPreference = 'SilentlyContinue'",
      "$i = [System.Diagnostics.ProcessStartInfo]::new()",
      "$i.FileName = $env:SAURI_LAUNCH_PROGRAM",
      `$i.Arguments = '/d /s /c ""' + $env:SAURI_LAUNCH_SCRIPT + '""'`,
      "$i.WorkingDirectory = $env:SAURI_LAUNCH_FOLDER",
      "$i.UseShellExecute = $false",
      "$i.CreateNoWindow = $true",
      "[void][System.Diagnostics.Process]::Start($i)",
    ]);
  });
});

describe("update installer script (D10)", () => {
  it("waits for Sauri to exit, then starts the installer and deletes itself", () => {
    const script = lines(winInstallerScript({ pid: 4242, installer: `${UPDATES}\\0.3.0\\Sauri-0.3.0-win-x64.exe`, env: ENV }));
    const wait = script.findIndex((line) => line.includes('/FI "PID eq 4242"'));
    const start = script.indexOf('start "" "%INSTALLER%"');
    expect(script[0]).toBe("@echo off");
    expect(wait).toBeGreaterThan(0);
    expect(start).toBeGreaterThan(wait);
    expect(script).toContain(`set "INSTALLER=${UPDATES}\\0.3.0\\Sauri-0.3.0-win-x64.exe"`);
    expect(script.at(-2)).toBe('(goto) 2>nul & del /f /q "%~f0"');
  });

  it("refuses a path a batch file cannot carry and an invalid PID", () => {
    expect(() => winInstallerScript({ pid: 1, installer: 'C:\\x"\\a.exe', env: ENV })).toThrow(PlatformError);
    expect(() => winInstallerScript({ pid: 0, installer: "C:\\a.exe", env: ENV })).toThrow(PlatformError);
  });
});

describe("uninstall sweep script", () => {
  it("waits for Sauri, removes each target unless it is a link, then runs the app's uninstaller silently", () => {
    const script = lines(
      winSweepScript({ pid: 77, targets: ["C:\\Users\\ana\\AppData\\Local\\Sauri"], appDir: INSTALL, env: ENV }),
    );
    expect(script).toContain(`"${S32}\\tasklist.exe" /FI "PID eq 77" /NH 2>nul | "${S32}\\find.exe" "77" >nul`);
    const remove = script.indexOf("call :remove");
    const uninstall = script.indexOf(`set "TARGET=${INSTALL}\\${UNINSTALLER}"`);
    expect(script[remove - 1]).toBe('set "TARGET=C:\\Users\\ana\\AppData\\Local\\Sauri"');
    expect(script.indexOf(":closed")).toBeLessThan(remove);
    expect(remove).toBeLessThan(uninstall);
    expect(script[uninstall + 1]).toBe('if exist "%TARGET%" "%TARGET%" /S');
    expect(script).toContain('if not "%ATTR:l=%"=="%ATTR%" goto :eof');
    expect(script).toContain('if /i "%ATTR:~0,1%"=="d" (rmdir /s /q "%TARGET%") else (del /f /q "%TARGET%")');
  });

  it("keeps the app when the person did not ask to remove it", () => {
    expect(winSweepScript({ pid: 77, targets: ["C:\\d"], env: ENV })).not.toContain(UNINSTALLER);
  });
});

// --- on Windows: the scripts run for real ------------------------------------------------------------------------

/** A PID that has already ended, so the scripts' wait finishes at once. */
async function endedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.once("exit", resolve));
  return child.pid as number;
}

function runScript(file: string, cwd: string): number | null {
  const command = winScriptCommand(file, cwd, process.env);
  return spawnSync(command.command, command.args, {
    cwd,
    windowsHide: true,
    windowsVerbatimArguments: true,
    stdio: "ignore",
    timeout: 120_000,
  }).status;
}

/**
 * Ends what the scripts started from inside `root` (the stand-in Sauri.exe they open at the end), and only that, then
 * removes the folder. A folder that stays busy is reported, not thrown, so it never hides the test's own result.
 */
function removeTestFolder(root: string): void {
  const filter = `ExecutablePath like '${root.replace(/'/g, "''").replace(/\\/g, "\\\\")}%'`;
  spawnSync(
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter "${filter}" | Invoke-CimMethod -MethodName Terminate`],
    { stdio: "ignore", windowsHide: true, timeout: 30_000 },
  );
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (error) {
    console.warn(`left ${root}: ${(error as Error).message}`);
  }
}

// A real script waits for a process, moves folders and starts PowerShell: far more than vitest's 5 s default.
const REAL_SCRIPT_TIMEOUT_MS = 60_000;

describe.runIf(process.platform === "win32")("helper scripts on Windows", () => {
  /** A stand-in Sauri.exe that opens no window and ends at once. */
  const fakeExe = () => path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe");

  function fakeApp(dir: string, version: string): void {
    fs.mkdirSync(path.join(dir, "resources"), { recursive: true });
    fs.copyFileSync(fakeExe(), path.join(dir, "Sauri.exe"));
    fs.writeFileSync(path.join(dir, "resources", "build.json"), JSON.stringify({ version }));
  }

  it("starts the installer once Sauri has exited", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-installer-"));
    try {
      const marker = path.join(root, "installed.txt");
      // A stand-in for the NSIS installer: it only leaves a marker.
      const installer = path.join(root, "Sauri-0.3.0-win-x64.cmd");
      fs.writeFileSync(installer, `@echo off\r\necho installed>"${marker}"\r\n`);
      const file = path.join(root, "install.cmd");
      fs.writeFileSync(file, winInstallerScript({ pid: await endedPid(), installer, env: process.env }));
      expect(runScript(file, root)).toBe(0);
      await vi.waitFor(() => expect(fs.readFileSync(marker, "utf8").trim()).toBe("installed"), { timeout: 30_000, interval: 250 });
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      removeTestFolder(root);
    }
  }, REAL_SCRIPT_TIMEOUT_MS);

  it("sweeps the targets but never follows or removes a junction", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-sweep-"));
    try {
      const data = path.join(root, "Sauri");
      const outside = path.join(root, "outside");
      fs.mkdirSync(path.join(data, "logs"), { recursive: true });
      fs.writeFileSync(path.join(data, "logs", "desktop.log"), "x");
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
      fs.symlinkSync(outside, path.join(data, "inside-link"), "junction");
      const linked = path.join(root, "linked");
      fs.symlinkSync(outside, linked, "junction");
      const pid = await endedPid();
      const file = path.join(root, "sweep.cmd");
      fs.writeFileSync(file, winSweepScript({ pid, targets: [data, linked], env: process.env }));
      runScript(file, root);
      expect(fs.existsSync(data)).toBe(false);
      expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep");
    } finally {
      removeTestFolder(root);
    }
  }, REAL_SCRIPT_TIMEOUT_MS);

  it("starts the helper script through its PowerShell launcher, hidden", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-launcher-"));
    try {
      const marker = path.join(root, "ran.txt");
      const script = path.join(root, "helper.cmd");
      fs.writeFileSync(script, `@echo off\r\necho ran>"${marker}"\r\n`);
      const launcher = winAfterExitLauncher(script, root, process.env);
      // Attached and with its output kept, so a PowerShell error shows up here rather than nowhere.
      const result = spawnSync(launcher.command, launcher.args, {
        cwd: root,
        windowsHide: true,
        encoding: "utf8",
        timeout: 60_000,
        env: { ...process.env, ...launcher.env },
      });
      expect({ status: result.status, stderr: result.stderr.trim(), stdout: result.stdout.trim() }).toEqual({ status: 0, stderr: "", stdout: "" });
      await vi.waitFor(() => expect(fs.readFileSync(marker, "utf8").trim()).toBe("ran"), { timeout: 30_000, interval: 250 });
    } finally {
      removeTestFolder(root);
    }
  }, REAL_SCRIPT_TIMEOUT_MS);

  it("keeps running the helper script after the process that started it has exited", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-after-exit-"));
    try {
      const marker = path.join(root, "ran.txt");
      const script = path.join(root, "helper.cmd");
      // Waits a moment first, so the parent is long gone (with its job, if the helper were in it) before the marker.
      fs.writeFileSync(script, `@echo off\r\nping -n 4 127.0.0.1 >nul\r\necho ran>"${marker}"\r\n`);
      const runTs = pathToFileURL(path.join(import.meta.dirname, "run.ts")).href;
      const parent = spawnSync(
        process.execPath,
        [
          ...("typescript" in process.features ? [] : ["--experimental-strip-types"]),
          "--input-type=module",
          "-e",
          "const m = await import(process.argv[1]); m.startAfterExit(JSON.parse(process.argv[2])); process.exit(0);",
          runTs,
          JSON.stringify(winAfterExitLauncher(script, root, process.env)),
        ],
        { windowsHide: true, encoding: "utf8", timeout: 60_000 },
      );
      expect({ status: parent.status, stderr: parent.stderr.replace(/^.*ExperimentalWarning.*\n?/gm, "").trim() }).toEqual({ status: 0, stderr: "" });
      expect(fs.existsSync(marker)).toBe(false);
      await vi.waitFor(() => expect(fs.readFileSync(marker, "utf8").trim()).toBe("ran"), { timeout: 30_000, interval: 250 });
    } finally {
      removeTestFolder(root);
    }
  }, REAL_SCRIPT_TIMEOUT_MS);

  it("writes the sweep script into %TEMP% and returns its hidden command", () => {
    const sweep = win.afterExitSweep(999_999, ["C:\\nothing-here"]);
    try {
      expect(sweep?.hidden).toBe(true);
      expect(fs.readFileSync(path.join(os.tmpdir(), "sauri-uninstall-999999.cmd"), "utf8")).toContain("PID eq 999999");
    } finally {
      fs.rmSync(path.join(os.tmpdir(), "sauri-uninstall-999999.cmd"), { force: true });
    }
  });
});
