import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_URL, isHealth, OLD_PORT_URL, sauriHealth } from "../test-backend";

let session: Record<string, unknown>;
/** What answers /health on each port; a missing port refuses the connection. */
let answers: Record<string, () => Response>;

beforeEach(() => {
  vi.resetModules();
  session = {};
  answers = {};
  vi.stubGlobal("chrome", { storage: { session: {
    get: vi.fn(async (key: string) => ({ [key]: session[key] })),
    set: vi.fn(async (values: Record<string, unknown>) => { Object.assign(session, values); }),
    remove: vi.fn(async (key: string) => { delete session[key]; }),
  } } });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const answer = answers[new URL(url).origin];
    if (!answer || !isHealth(url)) throw new TypeError("connection refused");
    return answer();
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const probes = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));

describe("local app discovery", () => {
  it("finds the desktop app on 41750 and remembers it for the browser session", async () => {
    answers[DESKTOP_URL] = sauriHealth;
    const { resolveBackendUrl } = await import("./backend");
    expect(await resolveBackendUrl()).toBe(DESKTOP_URL);
    expect(session.sauriBackendUrl).toBe(DESKTOP_URL);
    expect(fetch).toHaveBeenCalledWith(`${DESKTOP_URL}/health`, expect.objectContaining({ credentials: "omit", cache: "no-store", redirect: "error" }));
  });

  it("reuses the remembered address in another page without probing again", async () => {
    session.sauriBackendUrl = DESKTOP_URL;
    const { resolveBackendUrl } = await import("./backend");
    expect(await resolveBackendUrl()).toBe(DESKTOP_URL);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("never probes the old port 8000, even when a Sauri app answers there", async () => {
    answers[OLD_PORT_URL] = sauriHealth;
    const { resolveBackendUrl } = await import("./backend");
    expect(await resolveBackendUrl()).toBeNull();
    expect(probes()).toEqual([`${DESKTOP_URL}/health`]);
  });

  it("finds nothing when no app answers and remembers nothing", async () => {
    const { resolveBackendUrl } = await import("./backend");
    expect(await resolveBackendUrl()).toBeNull();
    expect(session.sauriBackendUrl).toBeUndefined();
  });

  it.each([
    ["an unsigned health answer", () => new Response(JSON.stringify({ status: "ok" }))],
    ["another service's signature", () => new Response(JSON.stringify({ status: "ok", service: "other" }))],
    ["a page that is not JSON", () => new Response("<html>dev server</html>")],
    ["an error", () => new Response("{}", { status: 503 })],
  ])("skips another program on 41750 that gives %s", async (_label, answer) => {
    answers[DESKTOP_URL] = answer;
    const { resolveBackendUrl } = await import("./backend");
    expect(await resolveBackendUrl()).toBeNull();
    expect(session.sauriBackendUrl).toBeUndefined();
  });

  it("ignores a remembered value that is not a candidate", async () => {
    session.sauriBackendUrl = "https://example.invalid";
    answers[DESKTOP_URL] = sauriHealth;
    const { resolveBackendUrl } = await import("./backend");
    expect(await resolveBackendUrl()).toBe(DESKTOP_URL);
  });

  it("drops a remembered old-port address and finds the app on 41750", async () => {
    session.sauriBackendUrl = OLD_PORT_URL;
    answers[DESKTOP_URL] = sauriHealth;
    const { resolveBackendUrl } = await import("./backend");
    expect(await resolveBackendUrl()).toBe(DESKTOP_URL);
    expect(session.sauriBackendUrl).toBe(DESKTOP_URL);
  });

  it("looks again after the remembered address is forgotten", async () => {
    session.sauriBackendUrl = DESKTOP_URL;
    const { forgetBackendUrl, resolveBackendUrl } = await import("./backend");
    expect(await resolveBackendUrl()).toBe(DESKTOP_URL);
    await forgetBackendUrl();
    expect(session.sauriBackendUrl).toBeUndefined();
    answers[DESKTOP_URL] = sauriHealth;
    expect(await resolveBackendUrl()).toBe(DESKTOP_URL);
    expect(probes()).toEqual([`${DESKTOP_URL}/health`]);
  });

  it("still works where session storage is unavailable", async () => {
    vi.stubGlobal("chrome", {});
    answers[DESKTOP_URL] = sauriHealth;
    const { resolveBackendUrl } = await import("./backend");
    expect(await resolveBackendUrl()).toBe(DESKTOP_URL);
  });
});
