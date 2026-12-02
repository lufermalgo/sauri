import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import os from "node:os";
import { type CatalogModel, checkHardware, type HardwareInput, linuxDistro, windowsLabel } from "./hardware.ts";

const repo = path.resolve(import.meta.dirname, "..", "..", "..");
const catalog = JSON.parse(fs.readFileSync(path.join(repo, "scripts/engines/model-catalog.json"), "utf8")) as {
  models: CatalogModel[];
};
const GIB = 1024 ** 3;

const input = (change: Partial<HardwareInput> = {}): HardwareInput => ({
  os: "mac",
  arch: "arm64",
  osVersion: "15.3",
  osLabel: "15.3",
  memoryBytes: 32 * GIB,
  diskFreeBytes: 500e9,
  minimumOs: "14.0",
  models: catalog.models,
  componentsBytes: 716.6e6,
  ...change,
});

describe("hardware check", () => {
  it("passes a recent Apple silicon Mac with room for the recommended models", () => {
    const report = checkHardware(input());
    expect(report.problems).toEqual([]);
    expect(report.warnings).toEqual([]);
    // Parakeet + Qwen 9B + the speaker runtime, with the 20 % margin: no Whisper and no voice detector behind it.
    expect(report.neededBytes).toBe(Math.ceil((632314500 + 5680522464 + 716.6e6) * 1.2));
  });

  it.each([
    [8, 632314500 + 2740937888],
    [16, 632314500 + 5680522464],
    [24, 632314500 + 5680522464],
  ])("plans one transcription model on a %i GB Mac", (gib, models) => {
    expect(checkHardware(input({ memoryBytes: gib * GIB })).neededBytes).toBe(Math.ceil((models + 716.6e6) * 1.2));
  });

  it("adds the voice detector when Whisper is the transcription model (a macOS without Parakeet)", () => {
    const report = checkHardware(input({ osVersion: "13.6", osLabel: "13.6" }));
    expect(report.neededBytes).toBe(Math.ceil((574041195 + 885098 + 5680522464 + 716.6e6) * 1.2));
  });

  it("blocks an Intel Mac and a macOS older than the minimum", () => {
    expect(checkHardware(input({ arch: "x64" })).problems).toEqual([{ code: "arch", arch: "x64" }]);
    expect(checkHardware(input({ osVersion: "13.6", osLabel: "13.6" })).problems).toEqual([
      { code: "macos", version: "13.6", minimum: "14.0" },
    ]);
  });

  it("warns with the missing memory when only lighter models fit", () => {
    const report = checkHardware(input({ memoryBytes: 8 * GIB }));
    expect(report.problems).toEqual([]);
    expect(report.warnings).toEqual([{ code: "memory_lighter", gib: 8, needed: 16, missing: 8 }]);
  });

  it("warns when no summary model fits at all", () => {
    const report = checkHardware(input({ memoryBytes: 4 * GIB }));
    expect(report.warnings).toContainEqual({ code: "memory_none", gib: 4, needed: 8, process: "summary" });
  });

  it("warns with the missing space when the disk is too small", () => {
    const report = checkHardware(input({ diskFreeBytes: 1e9 }));
    expect(report.warnings).toEqual([
      { code: "disk_low", neededBytes: report.neededBytes, missingBytes: report.neededBytes - 1e9 },
    ]);
  });
});

const windows = (change: Partial<HardwareInput> = {}): HardwareInput =>
  input({ os: "win", arch: "x64", osVersion: "10.0.26100", osLabel: "11 (26100)", minimumOs: "10.0.19045", minimumLabel: "10 (19045)", componentsBytes: 0, ...change });
const linux = (change: Partial<HardwareInput> = {}): HardwareInput =>
  input({
    os: "linux",
    arch: "x64",
    osVersion: "2.39",
    osLabel: "Ubuntu 24.04.1 LTS",
    minimumOs: "2.35",
    minimumLabel: "glibc 2.35",
    componentsBytes: 0,
    distro: { id: "ubuntu", versionId: "24.04", name: "Ubuntu 24.04.1 LTS" },
    ...change,
  });

describe("hardware check on Windows and Linux", () => {
  it("passes an x64 Windows 11 and plans the models that run there, never Parakeet's Metal one", () => {
    const report = checkHardware(windows());
    expect(report).toMatchObject({ problems: [], warnings: [], macosVersion: "11 (26100)" });
    // Whisper turbo (a graphics card is assumed possible), its voice detector and Qwen 9B, with the 20 % margin.
    expect(report.neededBytes).toBe(Math.ceil((574041195 + 885098 + 5680522464) * 1.2));
  });

  it("blocks an Arm Windows and a Windows 10 older than 22H2, part by part", () => {
    expect(checkHardware(windows({ arch: "arm64" })).problems).toEqual([{ code: "arch", arch: "arm64" }]);
    expect(checkHardware(windows({ osVersion: "10.0.19044", osLabel: "10 (19044)" })).problems).toEqual([
      { code: "macos", version: "10 (19044)", minimum: "10 (19045)" },
    ]);
    expect(checkHardware(windows({ osVersion: "10.0.19045" })).problems).toEqual([]);
  });

  it("blocks a glibc older than the runtime's on Linux", () => {
    expect(checkHardware(linux({ osVersion: "2.31", osLabel: "Ubuntu 20.04 LTS" })).problems).toEqual([
      { code: "macos", version: "Ubuntu 20.04 LTS", minimum: "glibc 2.35" },
    ]);
    expect(checkHardware(linux()).problems).toEqual([]);
  });

  it("only warns on a Linux other than Ubuntu 22.04 or 24.04", () => {
    expect(checkHardware(linux()).warnings).toEqual([]);
    expect(checkHardware(linux({ distro: { id: "ubuntu", versionId: "22.04", name: "Ubuntu 22.04.5 LTS" } })).warnings).toEqual([]);
    const mint = checkHardware(linux({ distro: { id: "linuxmint", versionId: "22", name: "Linux Mint 22" } }));
    expect(mint.problems).toEqual([]);
    expect(mint.warnings).toEqual([{ code: "os_untested", name: "Linux Mint 22" }]);
  });

  it.each([
    ["Windows", 7.7, ["memory_lighter"]],
    ["Windows", 15.3, []],
    ["Windows", 15.6, []],
    ["Windows", 31.6, []],
    ["Linux", 7.7, ["memory_lighter"]],
    ["Linux", 15.3, []],
    ["Linux", 31.6, []],
    ["Windows", 15.2, ["memory_lighter"]],
  ] as const)("plans a %s PC that reports %s GiB as the size it was sold with", (system, gib, codes) => {
    const machine = system === "Windows" ? windows({ memoryBytes: gib * GIB }) : linux({ memoryBytes: gib * GIB });
    expect(checkHardware(machine).warnings.map((warning) => warning.code)).toEqual(codes);
  });

  it("keeps no margin on a Mac", () => {
    expect(checkHardware(input({ memoryBytes: 15.9 * GIB })).warnings).toContainEqual({ code: "memory_lighter", gib: 15.9, needed: 16, missing: 1 });
  });

  it("never blocks when the manifest names no minimum", () => {
    expect(checkHardware(windows({ minimumOs: "", osVersion: "6.1.7601" })).problems).toEqual([]);
  });

  it("reads Windows versions as people know them", () => {
    expect(windowsLabel("10.0.26100")).toBe("11 (26100)");
    expect(windowsLabel("10.0.19045")).toBe("10 (19045)");
  });

  it("reads /etc/os-release, quoted or not", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sauri-os-release-")), "os-release");
    fs.writeFileSync(file, 'NAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n');
    expect(linuxDistro(file)).toEqual({ id: "ubuntu", versionId: "24.04", name: "Ubuntu 24.04.1 LTS" });
    expect(linuxDistro(path.join(path.dirname(file), "missing"))).toBeNull();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });
});

describe("hardware check on macOS (characterization)", () => {
  // Every answer the macOS check gave before it knew Windows and Linux, for a grid of Macs.
  const fixture = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "hardware-mac.fixture.json"), "utf8")) as {
    models: CatalogModel[];
    cases: { input: { arch: string; macosVersion: string; memoryBytes: number; diskFreeBytes: number; minimumMacos: string; componentsBytes: number }; report: unknown }[];
  };

  it.each(fixture.cases.map((entry) => [`${entry.input.arch} macOS ${entry.input.macosVersion}, ${entry.input.memoryBytes / GIB} GB, ${entry.input.diskFreeBytes / 1e9} GB free`, entry] as const))(
    "%s",
    (_name, { input: old, report }) => {
      const { macosVersion, minimumMacos, ...rest } = old;
      expect(checkHardware({ ...rest, os: "mac", osVersion: macosVersion, osLabel: macosVersion, minimumOs: minimumMacos, models: fixture.models })).toEqual(report);
    },
  );
});

