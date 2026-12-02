// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { es } from "../locales/es";
import { en } from "../locales/en";
import { StorageSettings } from "../components/settings/StorageSettings";
import i18n, { currentTextOs, setLanguage, setTextOs, t, withOsForms } from "./index";
import { flatten } from "./check";

const OS_SUFFIX = /_(windows|linux)$/;
const MAC_WORDS = /\bMac\b|macOS|Finder|Llavero|llavero|Keychain|keychain|barra de menús|menu bar/;

afterEach(async () => {
  cleanup();
  setTextOs("mac");
  await setLanguage("es", { persist: false });
});

describe("withOsForms", () => {
  it("returns every Mac text unchanged", () => {
    for (const tree of [...Object.values(es), ...Object.values(en)]) expect(withOsForms(tree, "mac")).toEqual(tree);
  });

  it("puts the system's own text in place of the Mac one", () => {
    const tree = { hint: "On your Mac", hint_windows: "On your computer", nested: { trash: "Trash", trash_windows: "Recycle Bin" } };
    expect(withOsForms(tree, "windows")).toMatchObject({ hint: "On your computer", nested: { trash: "Recycle Bin" } });
    expect(withOsForms(tree, "linux")).toMatchObject({ hint: "On your Mac", nested: { trash: "Trash" } });
  });

  it("leaves no Mac name in any text on Windows or Linux, except the Mac-only hardware labels", () => {
    // Shown only for what host-engine reports about a Mac (its chip, its macOS version) or for the developer setup.
    const macOnly = new Set([
      "engines:local.reasons.noModelMacos", "engines:local.limits.macos", "engines:local.engineTools.diarization",
      "engines:local.chipAppleSilicon", "engines:local.chipIntelMac",
    ]);
    // Raised only on Linux without a desktop keyring; there "llavero" is GNOME's own name for it, not the Mac Keychain.
    macOnly.add("engines:saveErrors.keyring_unavailable");
    for (const os of ["windows", "linux"] as const) {
      for (const resources of [es, en]) {
        for (const [namespace, tree] of Object.entries(resources)) {
          for (const [key, text] of flatten(withOsForms(tree, os))) {
            if (OS_SUFFIX.test(key) || macOnly.has(`${namespace}:${key}`)) continue;
            expect(text, `${os} ${namespace}:${key}`).not.toMatch(MAC_WORDS);
          }
        }
      }
    }
  });
});

describe("texts per operating system", () => {
  it("starts with the Mac texts in tests (no app, no browser platform)", () => {
    expect(currentTextOs()).toBe("mac");
    expect(t("shell:desktop.problemHint")).toBe(
      "Las reuniones esperan hasta que se recupere; Sauri lo sigue intentando. Los detalles están en «Abrir registros», en el icono de Sauri de la barra de menús.",
    );
    expect(t("settings:storage.progress.trashing")).toBe("Moviendo la carpeta anterior a la Papelera…");
  });

  it("names the system tray and the Recycle Bin on Windows", async () => {
    setTextOs("windows");
    expect(t("shell:desktop.problemHint")).toBe(
      "Las reuniones esperan hasta que se recupere; Sauri lo sigue intentando. Los detalles están en «Abrir registros», en el icono de Sauri de la bandeja del sistema.",
    );
    expect(t("settings:storage.progress.trashing")).toBe("Moviendo la carpeta anterior a la Papelera de reciclaje…");
    await setLanguage("en", { persist: false });
    expect(t("settings:storage.movedTrashed", { kind: "Models", path: "~/work/Models" })).toBe(
      "Done: Models is now in ~/work/Models. The previous folder was moved to the Recycle Bin.",
    );
    expect(t("welcome:models.title")).toBe("Models for this computer");
  });

  it("names the system tray and the Trash on Linux, in the language loaded before the switch too", async () => {
    await setLanguage("en", { persist: false });
    setTextOs("linux");
    expect(i18n.language).toBe("en");
    expect(t("engines:local.engineMissing.desktopHostBody")).toContain("the Sauri icon in the system tray (Open logs)");
    expect(t("settings:storage.progress.trashing")).toBe("Moving the previous folder to the Trash…");
    expect(t("engines:addDialog.where.local")).toBe("On your computer");
  });

  it("shows the browser-only storage help without naming a Mac on Windows", () => {
    setTextOs("windows");
    render(<StorageSettings />);
    expect(
      screen.getByText("Este navegador no tiene acceso a las carpetas de tu equipo. Desde la app Sauri puedes ver cuánto ocupa cada una y moverla."),
    ).toBeInTheDocument();
  });

  it("keeps the browser-only storage help word for word on a Mac", () => {
    render(<StorageSettings />);
    expect(
      screen.getByText("Este navegador no tiene acceso a las carpetas de tu Mac. Desde la app Sauri puedes ver cuánto ocupa cada una y moverla."),
    ).toBeInTheDocument();
  });
});
