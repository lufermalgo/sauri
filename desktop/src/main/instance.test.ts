import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { isQuitRequest, onSecondInstance } from "./instance.ts";

function running() {
  const app = new EventEmitter();
  const actions = { show: vi.fn(), quit: vi.fn() };
  onSecondInstance(app, actions);
  return { app, actions };
}

describe("a second launch", () => {
  it("shows the running Sauri when started plainly", () => {
    const { app, actions } = running();
    app.emit("second-instance", {}, ["C:\\Users\\ana\\AppData\\Local\\Programs\\Sauri\\Sauri.exe"]);
    expect(actions.show).toHaveBeenCalledTimes(1);
    expect(actions.quit).not.toHaveBeenCalled();
  });

  it("asks the running Sauri to quit in order with --quit, among the switches Chromium adds", () => {
    const { app, actions } = running();
    app.emit("second-instance", {}, ["Sauri.exe", "--allow-file-access-from-files", "--quit"]);
    expect(actions.quit).toHaveBeenCalledTimes(1);
    expect(actions.show).not.toHaveBeenCalled();
  });

  it("recognizes the request only as its own argument", () => {
    expect(isQuitRequest(["Sauri.exe", "--quit"])).toBe(true);
    expect(isQuitRequest(["Sauri.exe", "--quitter"])).toBe(false);
    expect(isQuitRequest(["Sauri.exe"])).toBe(false);
  });
});
