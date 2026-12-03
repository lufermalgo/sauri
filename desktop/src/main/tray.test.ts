// The tray icon per platform, with Electron replaced by fakes: on Windows a left click opens Sauri and the icon is a
// white or black drawing at 16 and 32 px that follows the taskbar's theme; macOS keeps its template image.
import { beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => {
  const trays: { events: Map<string, () => void>; images: unknown[] }[] = [];
  const listeners = new Set<() => void>();
  const theme = {
    shouldUseDarkColorsForSystemIntegratedUI: true,
    on: (_event: "updated", listener: () => void) => void listeners.add(listener),
    off: (_event: "updated", listener: () => void) => void listeners.delete(listener),
    emit: () => listeners.forEach((listener) => listener()),
    listenerCount: () => listeners.size,
    removeAllListeners: () => listeners.clear(),
  };
  class FakeImage {
    readonly representations: { scaleFactor: number; width: number; height: number; buffer: Buffer }[] = [];
    template = false;
    constructor(readonly bitmap?: { width: number; height: number; scaleFactor: number }) {}
    addRepresentation(rep: { scaleFactor: number; width: number; height: number; buffer: Buffer }) {
      this.representations.push(rep);
    }
    setTemplateImage(on: boolean) {
      this.template = on;
    }
  }
  class FakeTray {
    readonly events = new Map<string, () => void>();
    readonly images: unknown[] = [];
    constructor(image: unknown) {
      this.images.push(image);
      trays.push(this);
    }
    on(event: string, listener: () => void) {
      this.events.set(event, listener);
    }
    setImage(image: unknown) {
      this.images.push(image);
    }
    setToolTip() {}
    setContextMenu() {}
    destroy() {}
  }
  return {
    trays,
    theme,
    module: {
      Tray: FakeTray,
      Menu: { buildFromTemplate: (items: unknown[]) => items },
      nativeTheme: theme,
      nativeImage: {
        createEmpty: () => new FakeImage(),
        createFromBitmap: (_buffer: Buffer, opts: { width: number; height: number; scaleFactor: number }) => new FakeImage(opts),
      },
    },
  };
});

vi.mock("electron", () => electron.module);

const { SauriTray } = await import("./tray.ts");
const { mac } = await import("./platform/mac.ts");
const { win } = await import("./platform/win.ts");

type Image = { representations: { scaleFactor: number; width: number; buffer: Buffer }[]; template: boolean; bitmap?: unknown };

function actions(opened: string[]) {
  return {
    open: () => opened.push("open"),
    about: () => undefined,
    portalUrl: () => "http://127.0.0.1:41750",
    openLogs: () => undefined,
    uninstall: () => undefined,
    quit: () => undefined,
    launchAtLogin: () => false,
    toggleLaunchAtLogin: () => undefined,
  };
}

beforeEach(() => {
  electron.trays.length = 0;
  electron.theme.removeAllListeners();
  electron.theme.shouldUseDarkColorsForSystemIntegratedUI = true;
});

describe("tray on Windows", () => {
  it("opens Sauri with a left click and with a double click", () => {
    const opened: string[] = [];
    new SauriTray("es", actions(opened), win);
    const tray = electron.trays[0];
    tray.events.get("click")?.();
    tray.events.get("double-click")?.();
    expect(opened).toEqual(["open", "open"]);
  });

  it("draws white on a dark taskbar at 16 and 32 px, and black once the taskbar turns light", () => {
    const tray = new SauriTray("es", actions([]), win);
    const first = electron.trays[0].images[0] as Image;
    expect(first.template).toBe(false);
    expect(first.representations.map((rep) => [rep.width, rep.scaleFactor])).toEqual([
      [16, 1],
      [32, 2],
    ]);
    const maxColour = (image: Image) => Math.max(...image.representations[1].buffer.filter((_, i) => i % 4 === 2));
    expect(maxColour(first)).toBe(255);
    electron.theme.shouldUseDarkColorsForSystemIntegratedUI = false;
    electron.theme.emit();
    expect(maxColour(electron.trays[0].images.at(-1) as Image)).toBe(0);
    tray.destroy();
    expect(electron.theme.listenerCount()).toBe(0);
  });
});

describe("tray on macOS", () => {
  it("keeps the 36 px template image and opens only on a double click", () => {
    const opened: string[] = [];
    new SauriTray("es", actions(opened), mac);
    const tray = electron.trays[0];
    const image = tray.images[0] as Image;
    expect(image.template).toBe(true);
    expect(image.bitmap).toEqual({ width: 36, height: 36, scaleFactor: 2 });
    expect(tray.events.has("click")).toBe(false);
    expect(electron.theme.listenerCount()).toBe(0);
  });
});
