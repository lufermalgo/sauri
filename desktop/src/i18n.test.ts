import { afterEach, describe, expect, it } from "vitest";
import { catalogs, currentTextOs, type MessageKey, setTextOs, t } from "./i18n.ts";
import { osFamily } from "./shared/os.ts";

const OS_SUFFIX = /\.(windows|linux)$/;
const variablesOf = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

afterEach(() => setTextOs("mac"));

describe("osFamily", () => {
  it("maps process.platform to the system the texts name", () => {
    expect(osFamily("darwin")).toBe("mac");
    expect(osFamily("win32")).toBe("windows");
    expect(osFamily("linux")).toBe("linux");
  });

  it("keeps the Mac texts for any other platform", () => {
    expect(osFamily("freebsd")).toBe("mac");
    expect(osFamily("")).toBe("mac");
  });
});

describe("texts per operating system", () => {
  it("uses the Mac texts unless told otherwise", () => {
    expect(currentTextOs()).toBe("mac");
  });

  it("keeps every Mac text exactly as it was", () => {
    expect(t("es", "hardware.title")).toBe("Comprobemos tu Mac");
    expect(t("es", "about.tagline")).toBe("Graba, transcribe y resume tus reuniones. Todo se procesa en tu Mac.");
    expect(t("es", "relocate.trash")).toBe("Mover a la Papelera");
    expect(t("es", "uninstall.removeApp")).toBe("Mover también Sauri.app a la Papelera");
    expect(t("es", "about.system", { version: "26.1", arch: "Apple silicon" })).toBe("macOS 26.1 · Apple silicon");
    expect(t("en", "relocate.confirm.title", { path: "~/work/Models" })).toBe("Move ~/work/Models to the Trash?");
    expect(t("en", "error.socket_path_too_long", { path: "~/work/x" })).toBe("Sauri's internal folder path is too long for macOS: ~/work/x");
  });

  it("names the Recycle Bin and the computer on Windows", () => {
    setTextOs("windows");
    expect(t("es", "hardware.title")).toBe("Comprobemos tu equipo");
    expect(t("es", "relocate.trash")).toBe("Mover a la Papelera de reciclaje");
    expect(t("en", "relocate.confirm.title", { path: "~/work/Models" })).toBe("Move ~/work/Models to the Recycle Bin?");
    expect(t("es", "uninstall.removeApp")).toBe("Mover también la app Sauri a la Papelera de reciclaje");
    expect(t("en", "about.system", { version: "10.0.22631", arch: "x64" })).toBe("Windows 10.0.22631 · x64");
  });

  it("names the Trash and the computer on Linux", () => {
    setTextOs("linux");
    expect(t("es", "identity.intro")).toBe(
      "Tu nombre aparece en tus reuniones. No necesitas correo ni contraseña: Sauri funciona solo en tu equipo.",
    );
    expect(t("es", "relocate.trash")).toBe("Mover a la Papelera");
    expect(t("en", "uninstall.folders.trash")).toBe("Move them to the Trash");
    expect(t("en", "error.socket_path_too_long", { path: "~/work/x" })).toBe("Sauri's internal folder path is too long for Linux: ~/work/x");
  });

  it("never names Mac, macOS, Finder or the Apple chip on Windows or Linux", () => {
    for (const os of ["windows", "linux"] as const) {
      setTextOs(os);
      for (const locale of ["es", "en"] as const) {
        for (const key of Object.keys(catalogs.es) as MessageKey[]) {
          if (OS_SUFFIX.test(key)) continue;
          expect(t(locale, key), `${os} ${locale} ${key}`).not.toMatch(/\bMac\b|macOS|Finder|Apple|Sauri\.app|Llavero|Keychain/);
        }
      }
    }
  });

  it("gives each variant a base key with the same variables", () => {
    for (const locale of ["es", "en"] as const) {
      for (const [key, text] of Object.entries(catalogs[locale])) {
        if (!OS_SUFFIX.test(key)) continue;
        const base = key.replace(OS_SUFFIX, "") as MessageKey;
        expect(catalogs[locale][base], `${locale} ${key}`).toBeTypeOf("string");
        expect(variablesOf(text), `${locale} ${key}`).toEqual(variablesOf(catalogs[locale][base]));
      }
    }
  });
});
