import { afterEach, describe, expect, it } from "vitest";
import { showNotice } from "./recording";

describe("Meet overlay design tokens", () => {
  afterEach(() => {
    document.getElementById("sauri-consent-banner-host")?.remove();
  });

  it("resolves the shared tokens inside the shadow root and follows the system theme", () => {
    expect(showNotice()).toBe(true);
    const host = document.getElementById("sauri-consent-banner-host")!;
    const css = host.shadowRoot!.querySelector("style")!.textContent!;

    // Same token file as the extension pages, applied through :host.
    expect(css).toMatch(/:root,\s*:host\s*{/);
    expect(css).toContain("--ds-bg: light-dark(#faf9fe, #161223)");
    expect(css).toMatch(/:host\s*{\s*all:\s*initial;\s*color-scheme:\s*light dark/);
    // Inline style on the host would otherwise reset color-scheme to normal and pin the light theme.
    expect(host.style.cssText).toMatch(/color-scheme:\s*light dark/);
    // The glass tokens and material reach the shadow root too.
    for (const token of ["--ds-glass-clear", "--ds-glass-thick", "--ds-glass-blur", "--ds-ease-spring", "--ds-duration-spring"]) expect(css).toContain(`${token}:`);
    expect(css).toContain(".ds-glass::before");
    // The host's inline `all: initial` beats any `:host` rule, so each top-level piece sets the system font itself
    // (without it the overlay fell back to the page's default serif font).
    expect(css).toMatch(/\.layer\s*{[^}]*font:[^;}]*var\(--ds-font-sans\)/);
    expect(host.shadowRoot!.querySelector(".notice")).toHaveClass("layer");
    // No literal colors in the overlay rules.
    const rules = css.slice(css.indexOf(":host { all: initial"));
    expect(rules).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgba?\(/);
  });
});
