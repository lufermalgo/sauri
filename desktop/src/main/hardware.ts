// Phase A hardware check (Requirement 2): the processor and the minimum system version block the setup (Apple silicon
// and macOS; x64 and Windows or glibc); memory and free space below what the model catalog recommends only warn, with
// the missing figure. On Linux a distribution other than the tested Ubuntu releases only warns.
import fs from "node:fs";
import os from "node:os";

const GIB = 1024 ** 3;
/** A PC sold with 16 GB reports a little less: within this much, memory counts as the figure (engine-common memory.py). */
const MEMORY_TOLERANCE_GIB = 0.75;
/** A Mac reports its exact size and keeps no margin, so its answers stay as they were. */
const meetsMemory = (gib: number, needed: number, os: HardwareOs) => gib + (os === "mac" ? 0 : MEMORY_TOLERANCE_GIB) >= needed;
/** Free space reserved on top of the downloads, like host-engine's 120 % rule. */
const DISK_MARGIN = 1.2;

export interface CatalogModel {
  id: string;
  process: string;
  kind: string;
  /** The engine that runs it; an auxiliary file (the voice detector) serves the models of its own engine only. */
  engine?: string;
  size?: number;
  min_ram_gib: number;
  min_macos?: number;
  /** What the hardware must have ("metal", "gpu", "cuda"…) and the systems it is built for ("windows-x64"…). */
  requires?: string[];
  platforms?: string[];
  rank: number;
  default?: boolean;
  preferred?: boolean;
}

export type HardwareOs = "mac" | "win" | "linux";

export interface HardwareInput {
  os: HardwareOs;
  arch: string;
  /** The version compared with the minimum: macOS ("15.3"), Windows ("10.0.26100") or glibc on Linux ("2.39"). */
  osVersion: string;
  /** The same, as the person reads it: "15.3", "11 (26100)", "Ubuntu 24.04.1 LTS". */
  osLabel: string;
  memoryBytes: number;
  diskFreeBytes: number;
  /** From the runtime manifest: minimum_macos, minimum_windows or minimum_glibc; "" when it has none. */
  minimumOs: string;
  /** The minimum as the person reads it (absent: `minimumOs`). */
  minimumLabel?: string;
  models: CatalogModel[];
  /** Downloadable components fetched during setup (the speaker runtime), in bytes. */
  componentsBytes: number;
  /** Linux: /etc/os-release, to say when the distribution is not one Sauri is tested on. */
  distro?: { id: string; versionId: string; name: string };
}

/** "macos" is the system-version problem on every system (its text keys predate Windows and Linux). */
export type HardwareProblem = { code: "arch"; arch: string } | { code: "macos"; version: string; minimum: string };
export type HardwareWarning =
  | { code: "memory_lighter"; gib: number; needed: number; missing: number }
  | { code: "memory_none"; gib: number; needed: number; process: string }
  | { code: "disk_low"; neededBytes: number; missingBytes: number }
  | { code: "os_untested"; name: string };

export interface HardwareReport {
  arch: string;
  /** The system version as the person reads it. */
  macosVersion: string;
  memoryGib: number;
  diskFreeBytes: number;
  neededBytes: number;
  problems: HardwareProblem[];
  warnings: HardwareWarning[];
}

const EXPECTED_ARCH: Record<HardwareOs, string> = { mac: "arm64", win: "x64", linux: "x64" };
const PLATFORM_FAMILY: Record<HardwareOs, string> = { mac: "macos", win: "windows", linux: "linux" };
/** The Linux releases Sauri is tested on; any other distribution only gets a warning. */
const TESTED_UBUNTU = new Set(["22.04", "24.04"]);

function major(version: string): number {
  return Number.parseInt(version.split(".")[0] ?? "", 10) || 0;
}

const parts = (version: string) => version.split(".").map((part) => Number.parseInt(part, 10) || 0);

/** Below the minimum: by major version on macOS (as before), part by part elsewhere ("10.0.19044" < "10.0.19045"). */
function belowMinimum(os: HardwareOs, version: string, minimum: string): boolean {
  if (!minimum) return false;
  if (os === "mac") return major(version) < major(minimum);
  const [have, need] = [parts(version), parts(minimum)];
  for (let index = 0; index < Math.max(have.length, need.length); index += 1) {
    const difference = (have[index] ?? 0) - (need[index] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

/**
 * Whether a catalog entry can run on this system, as far as setup can tell before the host engine looks at the
 * graphics card: built for this system, and off macOS nothing that needs Metal. A graphics card is assumed possible,
 * so the space estimate never comes out short.
 */
function runsHere(model: CatalogModel, os: HardwareOs): boolean {
  if (model.platforms && !model.platforms.some((id) => id.split("-")[0] === PLATFORM_FAMILY[os])) return false;
  return os === "mac" || !(model.requires ?? []).includes("metal");
}

/** The model each process would get: the best-ranked one that fits in memory and in this system. */
export function chooseModels(
  models: CatalogModel[],
  memoryGib: number,
  macosMajor: number,
  os: HardwareOs = "mac",
): Map<string, CatalogModel | null> {
  const chosen = new Map<string, CatalogModel | null>();
  for (const model of models.filter((entry) => entry.kind === "model" && runsHere(entry, os))) {
    if (!chosen.has(model.process)) chosen.set(model.process, null);
    const fits = meetsMemory(memoryGib, model.min_ram_gib, os) && (os !== "mac" || (model.min_macos ?? 0) <= macosMajor);
    const current = chosen.get(model.process);
    if (fits && (!current || model.rank > current.rank)) chosen.set(model.process, model);
  }
  return chosen;
}

export function checkHardware(input: HardwareInput): HardwareReport {
  const memoryGib = Math.round((input.memoryBytes / GIB) * 10) / 10;
  const { os } = input;
  const macosMajor = major(input.osVersion);
  const problems: HardwareProblem[] = [];
  if (input.arch !== EXPECTED_ARCH[os]) problems.push({ code: "arch", arch: input.arch });
  if (belowMinimum(os, input.osVersion, input.minimumOs)) {
    problems.push({ code: "macos", version: input.osLabel, minimum: input.minimumLabel ?? input.minimumOs });
  }
  const warnings: HardwareWarning[] = [];
  if (os === "linux" && input.distro && !(input.distro.id === "ubuntu" && TESTED_UBUNTU.has(input.distro.versionId))) {
    warnings.push({ code: "os_untested", name: input.distro.name });
  }
  const models = input.models.filter((entry) => entry.kind === "model" && runsHere(entry, os));
  const chosen = chooseModels(input.models, memoryGib, macosMajor, os);
  let downloads = input.componentsBytes;
  for (const [process, model] of chosen) {
    const candidates = models.filter((entry) => entry.process === process);
    if (!model) {
      const needed = Math.min(...candidates.map((entry) => entry.min_ram_gib));
      warnings.push({ code: "memory_none", gib: memoryGib, needed, process });
      continue;
    }
    // One model per process, like host-engine's setup plan: no second model is installed behind it.
    downloads += model.size ?? 0;
    // Plus the auxiliary files of its own engine (the voice detector comes with Whisper, not with Parakeet).
    for (const entry of input.models) {
      if (entry.kind === "auxiliary" && entry.default && entry.process === process && entry.engine === model.engine && runsHere(entry, os)) {
        downloads += entry.size ?? 0;
      }
    }
  }
  const fullNeed = Math.max(0, ...models.map((entry) => entry.min_ram_gib));
  if (!meetsMemory(memoryGib, fullNeed, os) && !warnings.some((warning) => warning.code === "memory_none")) {
    warnings.push({ code: "memory_lighter", gib: memoryGib, needed: fullNeed, missing: Math.ceil(fullNeed - memoryGib) });
  }
  const neededBytes = Math.ceil(downloads * DISK_MARGIN);
  if (input.diskFreeBytes < neededBytes) {
    warnings.push({ code: "disk_low", neededBytes, missingBytes: neededBytes - input.diskFreeBytes });
  }
  return {
    arch: input.arch,
    macosVersion: input.osLabel,
    memoryGib,
    diskFreeBytes: input.diskFreeBytes,
    neededBytes,
    problems,
    warnings,
  };
}

/** Free bytes on the disk holding `dir` (or its nearest existing parent). */
export function freeBytes(dir: string): number {
  const stats = fs.statfsSync(dir);
  return stats.bavail * stats.bsize;
}

/** Windows reads as "11 (26100)" or "10 (19045)": 11 is Windows 10's kernel version from build 22000 on. */
export function windowsLabel(release: string): string {
  const build = parts(release)[2] ?? 0;
  return `${build >= 22000 ? 11 : 10} (${build})`;
}

/** The running glibc ("2.39"), read in this process; "" where there is none. */
export function glibcVersion(): string {
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
  return header?.glibcVersionRuntime ?? "";
}

/** /etc/os-release's ID, VERSION_ID and PRETTY_NAME, or null when it cannot be read. */
export function linuxDistro(file = "/etc/os-release"): { id: string; versionId: string; name: string } | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const fields = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (match) fields.set(match[1], match[2].replace(/^"(.*)"$/, "$1"));
  }
  const id = fields.get("ID") ?? "";
  const versionId = fields.get("VERSION_ID") ?? "";
  return { id, versionId, name: fields.get("PRETTY_NAME") ?? [fields.get("NAME") ?? id, versionId].join(" ").trim() };
}

/** macOS version as the system reports it ("27.2"). Darwin 20+ maps to macOS (major - 9). */
export function macosVersion(): string {
  const getter = (process as NodeJS.Process & { getSystemVersion?: () => string }).getSystemVersion;
  if (getter) return getter();
  return `${Math.max(0, major(os.release()) - 9)}.0`;
}
