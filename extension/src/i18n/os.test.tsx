import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { es } from "../locales/es";
import { en } from "../locales/en";
import { OptionsApp } from "../options/OptionsApp";
import { currentTextOs, setLanguage, setTextOs, t } from "./index";
import { currentOs, osFamilyOf, withOsForms } from "./os";

const MAC_WORDS = /\bMac\b|macOS|Finder|Ajustes del Sistema|System Settings/;

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setTextOs("mac");
  await setLanguage("es", { persist: false });
});

describe("osFamilyOf", () => {
  it.each([
    ["macOS", "mac"], ["MacIntel", "mac"], ["Windows", "windows"], ["Win32", "windows"],
    ["Linux", "linux"], ["Linux x86_64", "linux"], ["Chrome OS", "linux"],
  ])("maps %s to %s", (platform, expected) => {
    expect(osFamilyOf(platform)).toBe(expected);
  });

  it("keeps the Mac texts for an unknown or missing platform", () => {
    expect(osFamilyOf("")).toBe("mac");
    expect(osFamilyOf(undefined)).toBe("mac");
  });
});

describe("currentOs", () => {
  it("prefers Chrome's client hints over the older platform string", () => {
    vi.stubGlobal("navigator", { userAgentData: { platform: "Windows" }, platform: "MacIntel" });
    expect(currentOs()).toBe("windows");
  });

  it("falls back to the platform string", () => {
    vi.stubGlobal("navigator", { platform: "Linux x86_64" });
    expect(currentOs()).toBe("linux");
  });
});

describe("texts per operating system", () => {
  it("keeps every Mac text unchanged", () => {
    for (const tree of [...Object.values(es), ...Object.values(en)]) expect(withOsForms(tree, "mac")).toEqual(tree);
    expect(currentTextOs()).toBe("mac");
    expect(t("panel:openLocalApp")).toBe("Abre Sauri en tu Mac para grabar o ver tus reuniones");
    expect(t("permission:systemHelp")).toBe(
      "Si macOS bloquea Chrome, aparece también el mensaje «Permiso denegado por el sistema»: se resuelve en Ajustes del Sistema → Privacidad → Micrófono.",
    );
  });

  it("leaves no Mac name in any text on Windows or Linux", () => {
    for (const os of ["windows", "linux"] as const) {
      for (const resources of [es, en]) {
        for (const [namespace, tree] of Object.entries(resources)) {
          for (const [key, text] of Object.entries(withOsForms(tree, os))) {
            if (/_(windows|linux)$/.test(key) || typeof text !== "string") continue;
            expect(text, `${os} ${namespace}:${key}`).not.toMatch(MAC_WORDS);
          }
        }
      }
    }
  });

  it("explains the Windows microphone setting on Windows", async () => {
    setTextOs("windows");
    expect(t("panel:openLocalApp")).toBe("Abre Sauri en tu equipo para grabar o ver tus reuniones");
    await setLanguage("en", { persist: false });
    expect(t("permission:systemHelp")).toBe(
      "If Windows blocks Chrome, you will also see the message “Permission denied by system”: fix it in Settings → Privacy & security → Microphone (just “Privacy” on Windows 10) by turning on access for desktop apps.",
    );
  });

  it("shows the Linux microphone help on the permission page on Linux", async () => {
    setTextOs("linux");
    vi.stubGlobal("chrome", { tabs: { getCurrent: vi.fn(async () => ({ id: 12 })), remove: vi.fn(async () => {}) } });
    vi.stubGlobal("navigator", {
      permissions: { query: vi.fn(async () => ({ state: "prompt" })) },
      mediaDevices: { getUserMedia: vi.fn(() => new Promise(() => {})) },
    });
    render(<OptionsApp />);
    expect(
      await screen.findByText(
        "Si Linux bloquea Chrome, aparece también el mensaje «Permiso denegado por el sistema»: revisa en Configuración → Privacidad → Micrófono que el acceso al micrófono esté activado.",
      ),
    ).toBeInTheDocument();
  });
});
