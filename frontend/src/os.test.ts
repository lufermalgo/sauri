// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { SauriDesktop } from "./desktop-bridge";
import { currentOs, osFamilyOf } from "./os";

function stubNavigator(values: { platform?: string; userAgentData?: { platform: string } }) {
  Object.defineProperty(window.navigator, "platform", { value: values.platform ?? "", configurable: true });
  Object.defineProperty(window.navigator, "userAgentData", { value: values.userAgentData, configurable: true });
}

afterEach(() => {
  delete window.sauriDesktop;
  stubNavigator({});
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
    expect(osFamilyOf("Plan 9")).toBe("mac");
  });
});

describe("currentOs", () => {
  it("takes the system the desktop app reports", () => {
    stubNavigator({ platform: "MacIntel" });
    window.sauriDesktop = { os: "windows" } as SauriDesktop;
    expect(currentOs()).toBe("windows");
  });

  it("asks the browser when there is no app, or an app that does not say", () => {
    stubNavigator({ platform: "Win32", userAgentData: { platform: "Linux" } });
    expect(currentOs()).toBe("linux");
    window.sauriDesktop = {} as SauriDesktop;
    stubNavigator({ platform: "Win32" });
    expect(currentOs()).toBe("windows");
  });

  it("falls back to the Mac texts when nothing is known", () => {
    expect(currentOs()).toBe("mac");
  });
});
