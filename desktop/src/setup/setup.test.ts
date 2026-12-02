// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HardwareReport } from "../main/hardware.ts";
import { hardwareReport, type SystemProbe } from "../main/setup.ts";
import type { FolderInfo, SetupApi, SetupState, View } from "../shared/setup-api.ts";

vi.mock("electron", () => ({ dialog: {}, ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

const here = import.meta.dirname;
const html = fs.readFileSync(path.join(here, "index.html"), "utf8");
// A Windows checkout can turn line endings into CRLF; the rules below are matched against LF.
const css = fs.readFileSync(path.join(here, "setup.css"), "utf8").replace(/\r\n/g, "\n");

const HARDWARE: HardwareReport = {
  arch: "arm64",
  macosVersion: "26.1",
  memoryGib: 16,
  diskFreeBytes: 212e9,
  neededBytes: 8e9,
  problems: [],
  warnings: [],
};

const FOLDERS = { recordings: "/Users/demo/Sauri/Recordings", database: "/Users/demo/Sauri/Database", models: "/Users/demo/Sauri/Models" };

function stubApi(overrides: Partial<SetupState> = {}, hardware: HardwareReport = HARDWARE, issue?: FolderInfo["issue"]) {
  let onView: ((view: View) => void) | undefined;
  const api = {
    state: vi.fn(async (): Promise<SetupState> => ({ mode: "setup", step: "identity", locale: "es", os: "mac", name: "", folders: FOLDERS, ...overrides })),
    hardware: vi.fn(async () => hardware),
    setLocale: vi.fn(async () => undefined),
    saveName: vi.fn(async () => ({ ok: true })),
    back: vi.fn(async () => undefined),
    inspect: vi.fn(async (folders) =>
      Object.entries(folders).map(([kind, folder]) => ({
        kind,
        path: folder,
        freeBytes: 212e9,
        ...(issue && kind === "recordings" ? { issue } : {}),
      })),
    ),
    choose: vi.fn(async () => null),
    finish: vi.fn(async () => ({ ok: true })),
    retry: vi.fn(async () => undefined),
    openLogs: vi.fn(async () => undefined),
    quit: vi.fn(async () => undefined),
    onView: vi.fn((listener: (view: View) => void) => {
      onView = listener;
    }),
  } as unknown as SetupApi;
  window.sauriSetup = api;
  return { api, push: (view: View) => onView?.(view) };
}

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function open(...args: Parameters<typeof stubApi>) {
  const stub = stubApi(...args);
  vi.resetModules();
  await import("./setup.ts");
  await settle();
  return stub;
}

const byId = (id: string) => document.getElementById(id) as HTMLElement;
const heading = () => document.querySelector("h1")?.textContent;

function currentStep() {
  const steps = document.querySelector("ol.steps") as HTMLElement | null;
  if (!steps) return null;
  const items = [...steps.querySelectorAll("li")];
  return {
    label: steps.getAttribute("aria-label"),
    count: items.length,
    current: items.filter((item) => item.getAttribute("aria-current") === "step").map((item) => item.textContent),
  };
}

beforeEach(() => {
  document.documentElement.innerHTML = html.slice(html.indexOf("<head>"), html.lastIndexOf("</html>"));
  document.querySelector("script")?.remove();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("setup window", () => {
  it("shows the official logo and no volt-dot wordmark, dark band or native select", async () => {
    await open();
    const logo = document.querySelector("img.logo") as HTMLImageElement;
    expect(logo.getAttribute("src")).toBe("sauri-logo.svg");
    expect(logo.alt).toBe("Sauri");
    expect(logo.getAttribute("height")).toBe("28");
    expect(document.querySelector('source[media="(prefers-color-scheme: dark)"]')?.getAttribute("srcset")).toBe("sauri-logo-dark.svg");
    expect(document.querySelector(".brand, select")).toBeNull();
    expect(css).not.toMatch(/\.brand|--ds-nav-bg|--ds-spark/);
  });

  it("announces the step with dots instead of «Paso N de 3» text", async () => {
    await open();
    expect(heading()).toBe("Comprobemos tu Mac");
    expect(currentStep()).toEqual({ label: "Pasos de la configuración", count: 3, current: ["Paso 1 de 3"] });
    expect(document.querySelector(".dot.sr-only, .steps .sr-only")?.textContent).toBe("Paso 1 de 3");

    byId("hardware-continue").click();
    await settle();
    expect(heading()).toBe("¿Cómo te llamas?");
    expect(currentStep()?.current).toEqual(["Paso 2 de 3"]);
    expect(document.querySelector(".stage")?.classList.contains("enter")).toBe(true);
  });

  it("lists the hardware checks as a grouped list with a spoken status", async () => {
    await open({}, { ...HARDWARE, memoryGib: 8, warnings: [{ code: "memory_lighter", gib: 8, needed: 16, missing: 8 }] });
    const rows = [...document.querySelectorAll("ul.group > li.row")];
    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.querySelector(".mark")?.getAttribute("aria-label"))).toEqual(["Correcto", "Correcto", "Aviso", "Correcto"]);
    expect(document.querySelector(".notice.warn")?.textContent).toContain("8 GB");
  });

  it("offers only to quit, as the primary action, on a Mac that cannot run Sauri", async () => {
    const { api } = await open({}, { ...HARDWARE, arch: "x64", problems: [{ code: "arch", arch: "x64" }] });
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(".actions button")];
    expect(buttons.map((button) => [button.textContent, button.className])).toEqual([["Salir", "primary"]]);
    buttons[0].click();
    expect(api.quit).toHaveBeenCalled();
  });

  it("keeps the Mac wording of the hardware check and the name step on a Mac", async () => {
    await open();
    const rows = [...document.querySelectorAll("ul.group > li.row")].map((row) => row.textContent);
    expect(rows[0]).toContain("Apple silicon (chip M)");
    expect(rows[1]).toContain("macOS");
    byId("hardware-continue").click();
    await settle();
    expect(document.querySelector("p.intro")?.textContent).toBe(
      "Tu nombre aparece en tus reuniones. No necesitas correo ni contraseña: Sauri funciona solo en tu Mac.",
    );
  });

  it("names the computer and Windows instead of the Mac on Windows", async () => {
    await open({ os: "windows" }, { ...HARDWARE, arch: "x64", macosVersion: "10.0.22631" });
    expect(heading()).toBe("Comprobemos tu equipo");
    const rows = [...document.querySelectorAll("ul.group > li.row")].map((row) => row.textContent);
    expect(rows[0]).toContain("x64 (64 bits)");
    expect(rows[1]).toContain("Windows");
    expect(document.body.textContent).not.toMatch(/\bMac\b|macOS|Apple/);
    byId("hardware-continue").click();
    await settle();
    expect(document.querySelector("p.intro")?.textContent).toBe(
      "Tu nombre aparece en tus reuniones. No necesitas correo ni contraseña: Sauri funciona solo en tu equipo.",
    );
  });

  it("warns, without blocking, on a Linux distribution Sauri is not tested on", async () => {
    await open(
      { os: "linux" },
      { ...HARDWARE, arch: "x64", macosVersion: "Linux Mint 22", warnings: [{ code: "os_untested", name: "Linux Mint 22" }] },
    );
    const marks = [...document.querySelectorAll("ul.group > li.row .mark")].map((mark) => mark.getAttribute("aria-label"));
    expect(marks[1]).toBe("Aviso");
    expect(document.querySelector(".notice.warn")?.textContent).toBe(
      "Sauri está probada en Ubuntu 22.04 y 24.04. En Linux Mint 22 puede funcionar, pero todavía no la hemos probado ahí.",
    );
    expect(byId("hardware-continue")).not.toBeNull();
  });

  it("says the computer cannot run Sauri, without naming a Mac, on Linux", async () => {
    await open({ os: "linux", locale: "en" }, { ...HARDWARE, arch: "arm64", problems: [{ code: "arch", arch: "arm64" }] });
    expect(heading()).toBe("Let's check your computer");
    expect(document.body.textContent).toContain("Sauri cannot run on this computer.");
    expect(document.body.textContent).toContain("Sauri needs 64-bit Linux on an x64 processor.");
    expect(document.body.textContent).not.toMatch(/\bMac\b|macOS|Apple/);
  });

  it("marks the name field invalid with its error, and moves back with the slide reversed", async () => {
    const { api } = await open({ name: "" });
    byId("hardware-continue").click();
    await settle();
    vi.mocked(api.saveName).mockResolvedValueOnce({ ok: false, error: "empty" });
    byId("identity-continue").click();
    await settle();
    const input = byId("name");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe("name-error");
    expect(byId("name-error").textContent).toBe("Escribe tu nombre.");

    [...document.querySelectorAll<HTMLButtonElement>(".actions button")].find((button) => button.textContent === "Atrás")?.click();
    await settle();
    expect(currentStep()?.current).toEqual(["Paso 1 de 3"]);
    expect(document.querySelector(".stage")?.classList.contains("enter-back")).toBe(true);
  });

  it("explains why it cannot continue while a folder is invalid", async () => {
    await open({ step: "folders" }, HARDWARE, "not_writable");
    expect(currentStep()?.current).toEqual(["Paso 3 de 3"]);
    const invalid = document.querySelector('li.folder.invalid[data-kind="recordings"]') as HTMLElement;
    expect(invalid.querySelector('[role="alert"]')?.textContent).toBe("Sauri no puede escribir en esta carpeta. Elige otra o revisa sus permisos.");
    expect(invalid.querySelector("button")?.getAttribute("aria-describedby")).toBe("folder-recordings-error");
    const next = byId("folders-continue") as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    expect(byId(next.getAttribute("aria-describedby") ?? "").textContent).toBe("Elige otra carpeta donde se indica para poder continuar.");
    expect(document.querySelectorAll("ul.group > li.row.folder")).toHaveLength(3);
  });

  it("switches the language from the menu button, keeping focus on it", async () => {
    const { api } = await open({ step: "folders" });
    const trigger = byId("locale");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-label")).toBe("Idioma: Español");
    trigger.click();
    const english = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) => item.textContent === "English");
    expect(english?.querySelector("span")?.lang).toBe("en");
    english?.click();
    await settle();
    expect(api.setLocale).toHaveBeenCalledWith("en");
    expect(document.documentElement.lang).toBe("en");
    expect(heading()).toBe("Where should we keep your data?");
    expect(currentStep()).toEqual({ label: "Setup steps", count: 3, current: ["Step 3 of 3"] });
    expect(byId("locale").getAttribute("aria-label")).toBe("Language: English");
    expect(document.activeElement).toBe(byId("locale"));
    // A language change re-renders the screen without sliding it.
    expect(document.querySelector(".stage")?.className).toBe("stage");
  });

  it("shows the startup progress and error without step dots", async () => {
    const { api, push } = await open({ mode: "startup", view: { view: "progress", key: "startup.title" } });
    expect(currentStep()).toBeNull();
    expect(byId("progress").textContent).toBe("Iniciando Sauri…");
    push({ view: "error", message: "Algo falló.", canRetry: true });
    await settle();
    expect(byId("startup-error").textContent).toBe("Algo falló.");
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(".actions button")];
    expect(buttons.map((button) => [button.textContent, button.className])).toEqual([
      ["Abrir registros", "secondary"],
      ["Salir", "secondary"],
      ["Reintentar", "primary"],
    ]);
    buttons[2].click();
    expect(api.retry).toHaveBeenCalled();
    expect(byId("locale")).not.toBeNull();
  });
});

describe("setup window files", () => {
  it("allows no remote content, inline script or style in the page", () => {
    const csp = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)?.[1] ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src 'self'");
    expect(csp).not.toMatch(/unsafe|https?:/);
    expect(html).not.toMatch(/<script>|\son\w+=|style="/);
  });

  it("gives the window a drag strip clear of the traffic lights, with the controls out of it", () => {
    expect(css).toMatch(/\.titlebar\s*\{[^}]*height: var\(--titlebar-h\);[^}]*-webkit-app-region: drag;/);
    expect(css).toMatch(/--titlebar-h: 52px;/);
    expect(css).toMatch(/\.menu\s*\{[^}]*-webkit-app-region: no-drag;/);
  });

  it("keeps only a short cross-fade when the person asks for reduced motion", () => {
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce) {\n  .stage"));
    expect(reduced).toMatch(/\.stage\.enter,\s*\.stage\.enter-back,\s*\.menu-panel:not\(\[hidden\]\)\s*\{\s*animation: fade-in/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*:root \{\s*--ds-duration: 0ms;\s*--ds-duration-spring: 150ms;/);
  });
});

// The hardware step built by the real IPC handler from each system's runtime manifest, then shown: what the e2e tests'
// sauriSetup shortcut skips, and where a macOS-only manifest field once broke Windows and Linux.
describe("hardware step for each system, from the handler", () => {
  const GIB = 1024 ** 3;
  const repo = path.resolve(here, "..", "..", "..");
  const systems = [
    ["mac", "mac", { minimum_macos: "14.0", downloadable_size_mb: 716.6 }, { arch: "arm64", macos: "15.3" }, "15.3"],
    ["win", "windows", { minimum_windows: "10.0.19045", downloadable_size_mb: 750 }, { arch: "x64", release: "10.0.26100" }, "11 (26100)"],
    ["linux", "linux", { minimum_glibc: "2.35", downloadable_size_mb: 720 }, { arch: "x64", glibc: "2.39" }, "Ubuntu 24.04.1 LTS"],
  ] as const;

  it.each(systems)("passes a supported %s and lets setup continue", async (system, textOs, manifest, facts, label) => {
    const runtimeDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "sauri-hw-"));
    try {
      fs.writeFileSync(path.join(runtimeDir, "runtime-manifest.json"), JSON.stringify(manifest));
      const probe: SystemProbe = {
        os: system,
        arch: facts.arch,
        release: () => ("release" in facts ? facts.release : "25.0.0"),
        macosVersion: () => ("macos" in facts ? facts.macos : ""),
        glibcVersion: () => ("glibc" in facts ? facts.glibc : ""),
        distro: () => (system === "linux" ? { id: "ubuntu", versionId: "24.04", name: "Ubuntu 24.04.1 LTS" } : null),
        totalmem: () => 32 * GIB,
        freeBytes: () => 500e9,
      };
      const report = hardwareReport({ runtimeDir, sourceRoot: repo, portalDir: runtimeDir }, runtimeDir, probe);
      expect(report).toMatchObject({ problems: [], warnings: [], macosVersion: label });
      await open({ os: textOs }, report);
      const rows = [...document.querySelectorAll("ul.group > li.row")];
      expect(rows.map((row) => row.querySelector(".mark")?.getAttribute("aria-label"))).toEqual(["Correcto", "Correcto", "Correcto", "Correcto"]);
      expect(rows[1].textContent).toContain(label);
      expect(byId("hardware-continue")).not.toBeNull();
    } finally {
      fs.rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});

