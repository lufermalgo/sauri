import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BLACK, ICON_SIZE, type IconState, iconPixels, WHITE, WINDOWS_TRAY_SIZES } from "./tray-icon.ts";

const STATES: IconState[] = ["starting", "ready", "processing", "error"];

function alpha(state: IconState): number[] {
  const pixels = iconPixels(state);
  return Array.from({ length: ICON_SIZE * ICON_SIZE }, (_, i) => pixels[i * 4 + 3]);
}

describe("iconPixels", () => {
  it("is a 36x36 BGRA bitmap, black with alpha only (template image)", () => {
    for (const state of STATES) {
      const pixels = iconPixels(state);
      expect(pixels.length).toBe(ICON_SIZE * ICON_SIZE * 4);
      for (let i = 0; i < pixels.length; i += 4) expect([pixels[i], pixels[i + 1], pixels[i + 2]]).toEqual([0, 0, 0]);
    }
  });

  it("draws something visible in every state, never filling the whole canvas", () => {
    for (const state of STATES) {
      const covered = alpha(state).filter((a) => a > 0).length;
      expect(covered).toBeGreaterThan(100);
      expect(covered).toBeLessThan(ICON_SIZE * ICON_SIZE * 0.8);
    }
  });

  it("tells the four states apart by shape", () => {
    const shapes = STATES.map((state) => alpha(state).join(","));
    expect(new Set(shapes).size).toBe(STATES.length);
  });

  it("keeps the diamond at the isotype centre in every state and the isotype out of the badge corner when ready", () => {
    for (const state of STATES) expect(alpha(state)[15 * ICON_SIZE + 15]).toBeGreaterThan(200);
    const ready = alpha("ready");
    // Bottom-right corner of the canvas is empty: the isotype is 30 px of the 36.
    expect(ready[35 * ICON_SIZE + 35]).toBe(0);
  });

  it("starting is the outlined isotype: lighter than ready, with a hollow middle half", () => {
    const sum = (state: IconState) => alpha(state).reduce((a, b) => a + b, 0);
    expect(sum("starting")).toBeLessThan(sum("ready"));
    expect(alpha("starting")[8 * ICON_SIZE + 8]).toBe(0);
    expect(alpha("ready")[8 * ICON_SIZE + 8]).toBeGreaterThan(200);
  });

  it("processing draws a hollow ring badge and error a solid badge with a knocked-out mark", () => {
    const processing = alpha("processing");
    const error = alpha("error");
    expect(processing[28 * ICON_SIZE + 28]).toBe(0); // ring centre empty
    expect(processing[28 * ICON_SIZE + 34]).toBeGreaterThan(200); // ring edge (r ~6)
    expect(error[28 * ICON_SIZE + 33]).toBeGreaterThan(200); // solid badge body
    expect(error[26 * ICON_SIZE + 28]).toBe(0); // "!" bar knocked out
  });

  it("draws the macOS template image byte for byte as before the Windows sizes existed", () => {
    const digest = (state: IconState) => createHash("sha256").update(iconPixels(state)).digest("hex");
    expect(Object.fromEntries(STATES.map((state) => [state, digest(state)]))).toEqual({
      starting: "fce7e0a6c427b67cc8a407a91c716b9296eb31866f36a0c2400a2e2460d8f2b8",
      ready: "230ad918e81ed749d529cae3fe8fc4afabbbcde50d2ee1cbd1e984f39a4443db",
      processing: "78277f55d448e70818e68fe9ad2d60c7101396cff3f3e29e031c1b16ecd57754",
      error: "ddd07b9c2201a0c70351ad9fa0c46c98019e3ccdc3123b441a927164eb77b95d",
    });
    expect(iconPixels("ready", ICON_SIZE, BLACK).equals(iconPixels("ready"))).toBe(true);
  });
});

describe("Windows tray pixels", () => {
  it("draws every state at 16 and 32 px, still told apart by shape", () => {
    for (const size of WINDOWS_TRAY_SIZES) {
      const shapes = STATES.map((state) => {
        const pixels = iconPixels(state, size, WHITE);
        expect(pixels.length).toBe(size * size * 4);
        return Array.from({ length: size * size }, (_, i) => pixels[i * 4 + 3]).join(",");
      });
      expect(new Set(shapes).size).toBe(STATES.length);
    }
  });

  it("is premultiplied white for a dark taskbar: opaque pixels white, transparent ones all zero", () => {
    const pixels = iconPixels("ready", 32, WHITE);
    let opaque = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const [b, g, r, a] = [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]];
      expect(b).toBe(a);
      expect(g).toBe(a);
      expect(r).toBe(a);
      if (a === 255) opaque += 1;
    }
    expect(opaque).toBeGreaterThan(200);
    // The diamond at the isotype centre (15 of 36 px) lands at 13 of 32 px.
    expect(pixels[(13 * 32 + 13) * 4 + 3]).toBeGreaterThan(200);
  });
});
