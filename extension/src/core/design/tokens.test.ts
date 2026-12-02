import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
  BACKGROUND_GROUPS,
  compositeOverWhite,
  contrastRatio,
  parseColorTokens,
  parseContrastTable,
  parsePaletteTable,
} from "./contract";

const tokensCss = readFileSync(join(__dirname, "tokens.css"), "utf8");
const glassCss = readFileSync(join(__dirname, "glass.css"), "utf8");
const designMd = readFileSync(join(__dirname, "../../../../DESIGN.md"), "utf8");
// The glass block sits between markers outside the palette block; table 3.1 lists only the palette.
const glassBlock = tokensCss.split("/* glass:start")[1]?.split("/* glass:end */")[0] ?? "";
const paletteCss = tokensCss.replace(glassBlock, "");
const tokens = parseColorTokens(paletteCss);
const glassTokens = parseColorTokens(glassBlock);
const palette = parsePaletteTable(designMd);
const contrastRows = parseContrastTable(designMd);

// Source files the design contract governs: no literal colors or web fonts outside tokens.css.
const srcRoot = join(__dirname, "../..");
function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}
// The isotype keeps its two fixed brand colors in every theme (brand/README.md); they are not theme tokens.
const BRAND_ASSET_FILES = ["core/design/BrandMark.tsx", "core/design/BrandLogo.tsx"];
// The glass material: the one place allowed to use backdrop-filter and gradients (no literal colors either).
const MATERIAL_FILE = "core/design/glass.css";
const governed = walk(srcRoot)
  // Forward slashes on every system, so the exemptions below match on Windows too.
  .map((path) => relative(srcRoot, path).split(sep).join("/"))
  .filter((path) => /\.(css|ts|tsx)$/.test(path))
  .filter((path) => !/\.test\.tsx?$/.test(path) && !/^core\/design\/(tokens\.css|contract\.ts)$/.test(path) && !path.startsWith("e2e/") && !BRAND_ASSET_FILES.includes(path))
  .map((path) => [path, readFileSync(join(srcRoot, path), "utf8")] as const);

describe("DESIGN.md palette table", () => {
  it("lists exactly the color tokens declared in tokens.css", () => {
    expect(Object.keys(palette).sort()).toEqual(Object.keys(tokens).sort());
  });

  it.each(Object.keys(palette))("%s matches tokens.css in light and dark", (name) => {
    expect(tokens[name]).toEqual(palette[name]);
  });
});

describe("DESIGN.md contrast table", () => {
  it("covers the declared pairs", () => {
    expect(contrastRows.length).toBeGreaterThan(30);
  });

  it.each(contrastRows.map((row) => [`${row.text} / ${row.background}`, row] as const))("%s", (_label, row) => {
    const backgrounds = BACKGROUND_GROUPS[row.background] ?? [row.background];
    const measure = (mode: "light" | "dark") =>
      Math.min(...backgrounds.map((bg) => contrastRatio(tokens[row.text][mode], tokens[bg][mode])));
    const light = measure("light");
    const dark = measure("dark");
    expect(Number(light.toFixed(2))).toBe(row.light);
    expect(Number(dark.toFixed(2))).toBe(row.dark);
    if (row.note.startsWith("exc")) {
      // Documented exception (DESIGN.md 3.3): must stay within 0.1 of the minimum and be dark-safe.
      expect(light).toBeGreaterThanOrEqual(row.min - 0.1);
      expect(dark).toBeGreaterThanOrEqual(row.min);
    } else {
      expect(light).toBeGreaterThanOrEqual(row.min);
      expect(dark).toBeGreaterThanOrEqual(row.min);
    }
  });

  it("keeps on-scrim readable over the strong scrim on a pure white page", () => {
    for (const mode of ["light", "dark"] as const) {
      const over = compositeOverWhite(tokens["scrim-strong"][mode]);
      expect(contrastRatio(tokens["on-scrim"][mode], over)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("token scales", () => {
  const scale = (prefix: string) =>
    [...tokensCss.matchAll(new RegExp(`--ds-${prefix}-(\\w+):\\s*(\\d+)px`, "g"))].map((m) => Number(m[2]));

  it("uses the 4/8/12/16/24/32 spacing scale", () => {
    expect(scale("space")).toEqual([4, 8, 12, 16, 24, 32]);
  });

  it("fixes the touch target, focus ring and icon scale", () => {
    expect(tokensCss).toMatch(/--ds-target:\s*44px/);
    expect(tokensCss).toMatch(/--ds-focus-width:\s*2px/);
    expect(tokensCss).toMatch(/--ds-focus-offset:\s*2px/);
    expect(scale("icon")).toEqual([12, 14, 16, 18]);
  });

  it("supports the system theme and an explicit data-theme override", () => {
    expect(tokensCss).toMatch(/color-scheme:\s*light dark/);
    expect(tokensCss).toMatch(/:root\[data-theme="light"\]\s*{\s*color-scheme:\s*light/);
    expect(tokensCss).toMatch(/:root\[data-theme="dark"\]\s*{\s*color-scheme:\s*dark/);
  });

  it("uses the system font stacks", () => {
    expect(tokensCss).toMatch(/--ds-font-sans:\s*system-ui/);
    expect(tokensCss).toMatch(/--ds-font-mono:\s*ui-monospace/);
  });
});

describe("components use tokens only", () => {
  it("has files to check", () => {
    expect(governed.length).toBeGreaterThan(10);
  });

  it.each(governed)("%s has no literal colors or web fonts", (path, source) => {
    // chrome.action.setBadgeBackgroundColor has no CSS access: it takes the light `recording` value.
    const checked = path === "background.ts" ? source.replace(tokens.recording.light, "") : source;
    expect(checked).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(checked).not.toMatch(/\b(?:rgba?|hsla?)\(/);
    expect(checked).not.toMatch(/Literata|Nunito|JetBrains|@fontsource/);
    if (path !== MATERIAL_FILE) expect(checked).not.toMatch(/(?:linear|radial|conic)-gradient|backdrop-filter/);
  });
});

/** Composites `rgb(r g b / a)` over an opaque #rrggbb background. */
function compositeOver(color: string, background: string): string {
  const match = color.match(/^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\/\s*([\d.]+)\s*\)$/);
  if (!match) throw new Error(`Expected rgb(r g b / a), got "${color}"`);
  const alpha = Number(match[4]);
  const under = [1, 3, 5].map((i) => parseInt(background.slice(i, i + 2), 16));
  return `#${[match[1], match[2], match[3]].map((v, i) => Math.round(Number(v) * alpha + under[i] * (1 - alpha)).toString(16).padStart(2, "0")).join("")}`;
}

describe("glass material", () => {
  it("declares the shared glass tokens outside the palette block", () => {
    expect(Object.keys(glassTokens).sort()).toEqual(["glass-clear", "glass-edge-dark", "glass-edge-light", "glass-nav", "glass-regular", "glass-thick"]);
    expect(glassBlock).toMatch(/--ds-glass-blur:\s*24px;/);
    expect(glassBlock).toMatch(/--ds-shadow-float:\s*0 8px 24px/);
    expect(glassBlock).toMatch(/--ds-ease-spring:\s*linear\(0,[^;]*, 1\);/);
    expect(glassBlock).toMatch(/--ds-duration-spring:\s*350ms;/);
    for (const name of Object.keys(glassTokens)) expect(tokens[name]).toBeUndefined();
  });

  it("samples a critically damped spring that never overshoots", () => {
    const points = glassBlock.match(/--ds-ease-spring:\s*linear\(([^)]*)\)/)![1].split(",").map(Number);
    expect(points[0]).toBe(0);
    expect(points.at(-1)).toBe(1);
    points.slice(1).forEach((value, index) => expect(value).toBeGreaterThanOrEqual(points[index]));
    expect(Math.max(...points)).toBe(1);
  });

  // Extension pages show glass over their own content: the worst case is the most contrasting surface under it,
  // including the primary button. The Meet overlay is dark glass over any page: white is its worst case.
  it.each(["light", "dark"] as const)("keeps panel text readable on regular and thick glass in %s", (mode) => {
    const under = [...BACKGROUND_GROUPS.surfaces, "accent"].map((name) => tokens[name][mode]);
    for (const material of ["glass-regular", "glass-thick"]) {
      for (const background of under) {
        const glass = compositeOver(glassTokens[material][mode], background);
        for (const text of ["fg", "fg-muted", "accent-text"]) expect(contrastRatio(tokens[text][mode], glass)).toBeGreaterThanOrEqual(4.5);
      }
    }
    for (const background of under) expect(contrastRatio(tokens["danger-text"][mode], compositeOver(glassTokens["glass-thick"][mode], background))).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the overlay's white text readable on its dark glass over a white page", () => {
    // .ds-glass--clear: clear glass on a 55% nav-bg tint, always in the dark scheme.
    const tint = tokens["nav-bg"].dark.slice(1).match(/../g)!.map((hex) => parseInt(hex, 16)).join(" ");
    for (const page of ["#ffffff", "#000000"]) {
      const capsule = compositeOver(glassTokens["glass-clear"].dark, compositeOver(`rgb(${tint} / 0.55)`, page));
      expect(contrastRatio(tokens["nav-fg-strong"].dark, capsule)).toBeGreaterThanOrEqual(4.5);
      const menu = compositeOver(glassTokens["glass-thick"].dark, page);
      expect(contrastRatio(tokens.fg.dark, menu)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("never keeps an animation filling the glass element, which would stop its blur in Chrome", () => {
    const enterRules = glassCss.match(/\.ds-glass-enter[^{]*\{[^}]*\}/g) ?? [];
    expect(enterRules.length).toBeGreaterThan(2);
    for (const rule of enterRules) expect(rule).not.toMatch(/\b(?:both|forwards)\b/);
    // The element itself only scales; opacity animates on its material and its content.
    expect(glassCss).toMatch(/@keyframes ds-pop \{ from \{ transform: scale\(0\.96\); \} \}/);
  });

  it("falls back to solid surfaces for reduced transparency, more contrast, forced colors and no blur", () => {
    expect(glassCss).toMatch(/@supports not \(\(backdrop-filter: blur\(1px\)\)/);
    for (const query of ["prefers-reduced-transparency: reduce", "prefers-contrast: more", "forced-colors: active"]) {
      const block = glassCss.split(`@media (${query})`)[1]?.split(/\n}\n/)[0] ?? "";
      expect(block, query).toMatch(/backdrop-filter:\s*none/);
    }
    expect(glassCss.split("@media (prefers-contrast: more)")[1]).toMatch(/var\(--ds-border-strong\)/);
  });
});
