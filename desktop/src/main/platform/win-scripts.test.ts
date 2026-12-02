// The Windows helper scripts (update swap, uninstall sweep) and the parsers of system tool output. Their text is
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
  findUninstallKey,
  parseExcludedPortRanges,
  parseWhoamiSid,
  SWAP_FAILED_FILE,
  SWAP_PENDING_FILE,
  UNINSTALLER,
  win,
  winAfterExitLauncher,
  winExcludedPortsCommand,
  winPrivateDirCommand,
  winScriptCommand,
  winSweepScript,
  winSwapScript,
  winUninstallEntriesQuery,
} from "./win.ts";

const ENV: NodeJS.ProcessEnv = { SystemRoot: "C:\\Windows" };
const S32 = "C:\\Windows\\System32";
const INSTALL = "C:\\Users\\ana\\AppData\\Local\\Programs\\Sauri";
const UPDATES = "C:\\Users\\ana\\AppData\\Local\\Sauri\\updates";
const STAGED = `${UPDATES}\\0.3.0\\app`;
const KEY = "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\5f3e1a2b-0c4d-4e6f-8a9b-1c2d3e4f5a6b";

function swapScript(overrides: Partial<Parameters<typeof winSwapScript>[0]> = {}): string {
  return winSwapScript({
    pid: 4242,
    current: INSTALL,
    staged: STAGED,
    updatesDir: UPDATES,
    version: "0.3.0",
    uninstallKey: KEY,
    env: ENV,
    ...overrides,
  });
}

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

describe("update swap script (D10)", () => {
  it("is CRLF batch text that reads UTF-8 and uses System32 programs by absolute path", () => {
    const script = swapScript();
    expect(script.endsWith("\r\n")).toBe(true);
    expect(script.replace(/\r\n/g, "")).not.toContain("\n");
    expect(lines(script).slice(0, 3)).toEqual([
      "@echo off",
      `"${S32}\\chcp.com" 65001 >nul`,
      "setlocal EnableExtensions DisableDelayedExpansion",
    ]);
    expect(script).toContain(`"${S32}\\tasklist.exe" /FI "PID eq 4242" /NH 2>nul | "${S32}\\find.exe" "4242" >nul`);
  });

  it("waits for Sauri, moves the app aside, moves the new one in, keeps the uninstaller, then opens it", () => {
    const script = lines(swapScript());
    expect(script).toContain(`set "CURRENT=${INSTALL}"`);
    expect(script).toContain(`set "PREVIOUS=C:\\Users\\ana\\AppData\\Local\\Programs\\.Sauri-previous"`);
    expect(script).toContain(`set "STAGED=${STAGED}"`);
    const order = [
      ":closed",
      'move "%CURRENT%" "%PREVIOUS%" >nul 2>&1',
      'move "%STAGED%" "%CURRENT%" >nul 2>&1',
      `if exist "%PREVIOUS%\\${UNINSTALLER}" copy /y "%PREVIOUS%\\${UNINSTALLER}" "%CURRENT%\\${UNINSTALLER}" >nul`,
      `"${S32}\\reg.exe" add "${KEY}" /v DisplayVersion /t REG_SZ /d "0.3.0" /f >nul 2>&1`,
      `del /f /q "%UPDATES%\\${SWAP_PENDING_FILE}" >nul 2>&1`,
      'start "" /D "%CURRENT%" "%CURRENT%\\Sauri.exe"',
      'rmdir /s /q "%PREVIOUS%"',
      'rmdir /s /q "%STAGEDROOT%"',
      ":rollback",
    ];
    const at = order.map((line) => script.indexOf(line));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("puts the previous app back and reports the failure for the next start", () => {
    const script = lines(swapScript());
    const rollback = script.slice(script.indexOf(":rollback"));
    expect(rollback).toEqual([
      ":rollback",
      '>>"%LOG%" echo the new version could not be moved in, putting the previous one back',
      'if exist "%CURRENT%" rmdir /s /q "%CURRENT%"',
      'move "%PREVIOUS%" "%CURRENT%" >nul 2>&1',
      ":untouched",
      `move /y "%UPDATES%\\${SWAP_PENDING_FILE}" "%UPDATES%\\${SWAP_FAILED_FILE}" >nul 2>&1`,
      '>>"%LOG%" echo update not applied, opening the previous version',
      'start "" /D "%CURRENT%" "%CURRENT%\\Sauri.exe"',
      "exit /b 1",
      "",
    ]);
    // A folder left in the previous app's place stops the swap before anything moves.
    expect(script).toContain('if exist "%PREVIOUS%" goto untouched');
  });

  it("leaves DisplayVersion alone when no uninstall entry points at the app", () => {
    expect(swapScript({ uninstallKey: null })).not.toContain("reg.exe");
  });

  it("doubles % in paths and refuses a path a batch file cannot carry", () => {
    expect(cmdValue("C:\\Users\\100%\\x")).toBe("C:\\Users\\100%%\\x");
    expect(swapScript({ current: "C:\\Users\\a%b\\Programs\\Sauri" })).toContain('set "CURRENT=C:\\Users\\a%%b\\Programs\\Sauri"');
    expect(() => swapScript({ staged: 'C:\\x"\\app' })).toThrow(PlatformError);
    expect(() => swapScript({ staged: "C:\\x\r\nfoo" })).toThrow("unsafe_path");
    expect(() => swapScript({ pid: 0 })).toThrow(PlatformError);
  });

  it("is started hidden through cmd.exe /d /s /c with the script quoted as Node does for a shell", () => {
    expect(winScriptCommand(`${UPDATES}\\apply-update.cmd`, UPDATES, ENV)).toEqual({
      command: `${S32}\\cmd.exe`,
      args: ["/d", "/s", "/c", `""${UPDATES}\\apply-update.cmd""`],
      hidden: true,
      verbatimArguments: true,
      cwd: UPDATES,
    });
  });

  it("is launched by a detached PowerShell that starts it hidden, so it outlives Sauri without a window", () => {
    const script = `${UPDATES}\\it's\\apply-update.cmd`;
    const launcher = winAfterExitLauncher(script, UPDATES, ENV);
    expect(launcher.command).toBe(`${S32}\\WindowsPowerShell\\v1.0\\powershell.exe`);
    expect(launcher.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(launcher).toMatchObject({ hidden: true, cwd: UPDATES });
    expect(launcher.verbatimArguments).toBeUndefined();
    expect(Buffer.from(launcher.args[3], "base64").toString("utf16le")).toBe(
      `Start-Process -FilePath '${S32}\\cmd.exe' -ArgumentList '/d /s /c ""${UPDATES}\\it''s\\apply-update.cmd""' ` +
        `-WorkingDirectory '${UPDATES}' -WindowStyle Hidden`,
    );
  });
});

describe("the uninstall entry of this install (D10)", () => {
  it("asks PowerShell for the per-user entries in UTF-8", () => {
    const query = winUninstallEntriesQuery(ENV);
    expect(query.command).toBe(`${S32}\\WindowsPowerShell\\v1.0\\powershell.exe`);
    expect(query.args.at(-1)).toContain("[Console]::OutputEncoding = [Text.Encoding]::UTF8");
    expect(query.args.at(-1)).toContain("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall");
  });

  it("finds the entry whose InstallLocation is the app folder, ignoring case and a trailing backslash", () => {
    const output = [
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Northwind|C:\\Program Files\\Northwind",
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Empty|",
      `${KEY}|c:\\users\\ana\\appdata\\local\\programs\\sauri\\`,
      "",
    ].join("\r\n");
    expect(findUninstallKey(output, INSTALL)).toBe(KEY);
    expect(findUninstallKey(output, "C:\\Users\\ana\\AppData\\Local\\Programs\\Other")).toBeNull();
    expect(findUninstallKey(`HKEY_LOCAL_MACHINE\\x|${INSTALL}`, INSTALL)).toBeNull();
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

  it("swaps the app, keeps its uninstaller and cleans up", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sauri swap ñ "));
    try {
      const current = path.join(root, "Programs", "Sauri");
      const updates = path.join(root, "Sauri", "updates");
      const staged = path.join(updates, "0.3.0", "app");
      fakeApp(current, "0.2.5");
      fs.writeFileSync(path.join(current, UNINSTALLER), "uninstaller");
      fakeApp(staged, "0.3.0");
      fs.writeFileSync(path.join(updates, SWAP_PENDING_FILE), "{}");
      fs.writeFileSync(path.join(updates, "staged.json"), "{}");
      const file = path.join(updates, "apply-update.cmd");
      fs.writeFileSync(file, winSwapScript({ pid: await endedPid(), current, staged, updatesDir: updates, version: "0.3.0", uninstallKey: null, env: process.env }));
      runScript(file, updates);
      expect(JSON.parse(fs.readFileSync(path.join(current, "resources", "build.json"), "utf8")).version).toBe("0.3.0");
      expect(fs.readFileSync(path.join(current, UNINSTALLER), "utf8")).toBe("uninstaller");
      expect(fs.existsSync(path.join(root, "Programs", ".Sauri-previous"))).toBe(false);
      expect(fs.existsSync(path.join(updates, "0.3.0"))).toBe(false);
      expect(fs.existsSync(path.join(updates, SWAP_PENDING_FILE))).toBe(false);
      expect(fs.existsSync(path.join(updates, SWAP_FAILED_FILE))).toBe(false);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      removeTestFolder(root);
    }
  }, REAL_SCRIPT_TIMEOUT_MS);

  it("puts the previous app back and leaves swap-failed.json when the new one is not whole", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sauri-swap-fail-"));
    try {
      const current = path.join(root, "Programs", "Sauri");
      const updates = path.join(root, "Sauri", "updates");
      const staged = path.join(updates, "0.3.0", "app");
      fakeApp(current, "0.2.5");
      fs.mkdirSync(staged, { recursive: true }); // no Sauri.exe
      fs.writeFileSync(path.join(updates, SWAP_PENDING_FILE), JSON.stringify({ version: "0.3.0", backup: "x" }));
      const file = path.join(updates, "apply-update.cmd");
      fs.writeFileSync(file, winSwapScript({ pid: await endedPid(), current, staged, updatesDir: updates, version: "0.3.0", uninstallKey: null, env: process.env }));
      expect(runScript(file, updates)).toBe(1);
      expect(JSON.parse(fs.readFileSync(path.join(current, "resources", "build.json"), "utf8")).version).toBe("0.2.5");
      expect(JSON.parse(fs.readFileSync(path.join(updates, SWAP_FAILED_FILE), "utf8"))).toEqual({ version: "0.3.0", backup: "x" });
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
        { stdio: "ignore", windowsHide: true, timeout: 60_000 },
      );
      expect(parent.status).toBe(0);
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
