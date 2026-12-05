import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ dialog: { showMessageBox: vi.fn() } }));
vi.mock("./updater.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./updater.ts")>();
  return { ...actual, fetchFeed: vi.fn(), pickRelease: vi.fn(), stageRelease: vi.fn(), readStaged: vi.fn(() => null) };
});

import { RESUME_CHECK_AFTER_MS, RESUME_CHECK_DELAY_MS, UpdateController } from "./update-menu.ts";
import {
  CHECK_EVERY_MS,
  fetchFeed,
  pickRelease,
  RETRY_FIRST_MS,
  RETRY_MIN_MS,
  rateLimitWaitMs,
  stageRelease,
  UpdateError,
} from "./updater.ts";

const FIRST = 1_000;
const fetchFeedMock = vi.mocked(fetchFeed);
const pickReleaseMock = vi.mocked(pickRelease);
const stageReleaseMock = vi.mocked(stageRelease);

function controller(notifyReady = vi.fn()) {
  const updater = new UpdateController({
    currentVersion: "0.2.8",
    source: { repo: "owner/sauri", feedUrl: "https://api.github.com/repos/owner/sauri/releases?per_page=20", loopback: false },
    updatesDir: "/tmp/updates",
    databaseDir: () => null,
    bundle: () => null,
    autoCheck: () => true,
    saveAutoCheck: vi.fn(),
    locale: () => "es",
    deps: () => ({}) as never,
    log: vi.fn(),
    onChange: vi.fn(),
    firstCheckDelayMs: FIRST,
    platform: () => ({ update: { install: "swap" } }) as never,
    openPath: vi.fn(),
    quit: vi.fn(),
    notifyReady,
    now: () => Date.now(),
  });
  return { updater, notifyReady };
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchFeedMock.mockReset();
  pickReleaseMock.mockReset();
  stageReleaseMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("automatic update checks", () => {
  it("retries 15 minutes after a failed check and doubles the wait on each new failure", async () => {
    fetchFeedMock.mockRejectedValue(new UpdateError("feed_http_error", "502"));
    const { updater } = controller();
    updater.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(fetchFeedMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(RETRY_FIRST_MS - 1);
    expect(fetchFeedMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchFeedMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2 * RETRY_FIRST_MS);
    expect(fetchFeedMock).toHaveBeenCalledTimes(3);
    updater.stop();
  });

  it("waits as long as GitHub asks after a rate limit, but never less than the minimum", async () => {
    fetchFeedMock.mockRejectedValueOnce(new UpdateError("feed_http_error", "403", 40 * 60_000));
    fetchFeedMock.mockRejectedValueOnce(new UpdateError("feed_http_error", "403", 1_000));
    fetchFeedMock.mockResolvedValue([]);
    pickReleaseMock.mockReturnValue(null);
    const { updater } = controller();
    updater.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    await vi.advanceTimersByTimeAsync(40 * 60_000 - 1);
    expect(fetchFeedMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchFeedMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(RETRY_MIN_MS);
    expect(fetchFeedMock).toHaveBeenCalledTimes(3);
    expect(updater.status().state).toBe("up_to_date");
    updater.stop();
  });

  it("goes back to the regular interval once a check succeeds", async () => {
    fetchFeedMock.mockResolvedValue([]);
    pickReleaseMock.mockReturnValue(null);
    const { updater } = controller();
    updater.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS - 1);
    expect(fetchFeedMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchFeedMock).toHaveBeenCalledTimes(2);
    updater.stop();
  });

  it("checks soon after the computer wakes when the last check is old, and not when it is recent", async () => {
    fetchFeedMock.mockResolvedValue([]);
    pickReleaseMock.mockReturnValue(null);
    const { updater } = controller();
    updater.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(fetchFeedMock).toHaveBeenCalledTimes(1);

    updater.onResume();
    await vi.advanceTimersByTimeAsync(RESUME_CHECK_DELAY_MS);
    expect(fetchFeedMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + RESUME_CHECK_AFTER_MS);
    updater.onResume();
    await vi.advanceTimersByTimeAsync(RESUME_CHECK_DELAY_MS);
    expect(fetchFeedMock).toHaveBeenCalledTimes(2);
    updater.stop();
  });

  it("tells the person once when an automatic check gets a new version ready", async () => {
    fetchFeedMock.mockResolvedValue([]);
    pickReleaseMock.mockReturnValue({ version: "0.2.9" } as never);
    stageReleaseMock.mockResolvedValue({ version: "0.2.9", appPath: "/tmp/a", zipPath: "/tmp/z", sha256: "x" });
    const { updater, notifyReady } = controller();
    updater.start();
    await vi.advanceTimersByTimeAsync(FIRST);
    expect(updater.status().state).toBe("ready");
    expect(notifyReady).toHaveBeenCalledWith("0.2.9");

    await vi.advanceTimersByTimeAsync(CHECK_EVERY_MS);
    expect(notifyReady).toHaveBeenCalledTimes(1);
    updater.stop();
  });
});

describe("rateLimitWaitMs", () => {
  it("reads retry-after, then GitHub's reset time when no requests are left", () => {
    expect(rateLimitWaitMs(new Headers({ "retry-after": "120" }))).toBe(120_000);
    const now = 1_000_000_000_000;
    const reset = String(now / 1000 + 600);
    expect(rateLimitWaitMs(new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }), now)).toBe(600_000);
    expect(rateLimitWaitMs(new Headers({ "x-ratelimit-remaining": "12", "x-ratelimit-reset": reset }), now)).toBeUndefined();
    expect(rateLimitWaitMs(new Headers())).toBeUndefined();
  });
});
