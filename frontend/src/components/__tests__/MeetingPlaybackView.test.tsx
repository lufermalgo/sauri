// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlaybackManifest } from "../../api";
import { CONTROLS_HIDE_MS, MeetingPlaybackView, PLAYBACK_RATES } from "../MeetingPlaybackView";
import { t } from "../../i18n";

const AUDIO_URL = "https://media.example.test/synthetic-audio.webm?signature=synthetic";
const MUXED_URL = "https://media.example.test/synthetic-muxed.webm?signature=synthetic";
const VIDEO_LOW_URL = "https://media.example.test/synthetic-video-low.webm?signature=synthetic";
const VIDEO_HIGH_URL = "https://media.example.test/synthetic-video-high.webm?signature=synthetic";

function manifest(overrides: Partial<PlaybackManifest> = {}): PlaybackManifest {
  return {
    meeting_id: "meeting-synthetic-1",
    duration_seconds: 30,
    video_presence: "absent",
    audio_source: { source_id: "audio-synthetic", url: AUDIO_URL, mime_type: "audio/webm" },
    muxed_video_source: null,
    video_sources: [],
    ...overrides,
  };
}

function source(source_id: string, url: string, video_offset_ms: number | null = 0) {
  return {
    source_id,
    url,
    mime_type: "video/webm",
    quality_label: source_id,
    width: 640,
    height: 360,
    video_offset_ms,
  };
}

function renderView(overrides: Partial<{
  manifest: PlaybackManifest;
  loading: boolean;
  error: string | null;
  onRefreshManifest: (currentTimeMs: number) => Promise<PlaybackManifest>;
}> = {}) {
  return render(
    <MeetingPlaybackView
      manifest={"manifest" in overrides ? overrides.manifest ?? null : manifest()}
      loading={overrides.loading ?? false}
      error={overrides.error ?? null}
      onRefreshManifest={overrides.onRefreshManifest}
    />,
  );
}

function mediaElement(kind: "audio" | "video" = "audio"): HTMLMediaElement {
  return screen.getByTestId(kind === "audio" ? "playback-audio" : "playback-video") as HTMLMediaElement;
}

/** jsdom never plays: mark the element as playing or paused and fire the matching event. */
function setPlaying(media: HTMLMediaElement, playing: boolean) {
  Object.defineProperty(media, "paused", { configurable: true, value: !playing });
  fireEvent(media, new Event(playing ? "play" : "pause"));
}

function muxedManifest() {
  return manifest({
    video_presence: "muxed",
    audio_source: { source_id: "muxed-audio", url: MUXED_URL, mime_type: null },
    muxed_video_source: { source_id: "muxed-video", url: MUXED_URL, mime_type: null },
  });
}

function setMediaTime(media: HTMLMediaElement, seconds: number) {
  Object.defineProperty(media, "currentTime", { configurable: true, writable: true, value: seconds });
  fireEvent.timeUpdate(media);
}

/** Accessible names that start with a translated prefix (the current speed or quality follows it). */
function startsWith(prefix: string) {
  return (name: string) => name.startsWith(prefix);
}
const speedTrigger = () => screen.getByRole("button", { name: startsWith(t("meeting:speedCurrent", { rate: "" })) });
const qualityTrigger = () => screen.queryByRole("button", { name: startsWith(t("meeting:qualityCurrent", { quality: "" })) });

/** Seeks with a click on the speaker timeline, as if it were 300px wide. */
function clickTimeline(timeMs: number, durationMs = 30000) {
  const timeline = screen.getByRole("slider", { name: t("meeting:timeline") });
  timeline.getBoundingClientRect = () => ({ left: 0, width: 300 }) as DOMRect;
  fireEvent.click(timeline, { clientX: timeMs / durationMs * 300 });
}

const originalPlay = HTMLMediaElement.prototype.play;
const originalPause = HTMLMediaElement.prototype.pause;

afterEach(() => {
  cleanup();
  HTMLMediaElement.prototype.play = originalPlay;
  HTMLMediaElement.prototype.pause = originalPause;
});

describe("MeetingPlaybackView", () => {
  it("provides seek, pause/resume, speed, volume and mute controls", async () => {
    const play = vi.fn().mockResolvedValue(undefined);
    const pause = vi.fn();
    HTMLMediaElement.prototype.play = play;
    HTMLMediaElement.prototype.pause = pause;
    renderView();

    const audio = mediaElement();
    Object.defineProperty(audio, "duration", { configurable: true, value: 30 });
    fireEvent.loadedMetadata(audio);

    expect(screen.queryByRole("slider", { name: /seek|posici/i })).toBeNull();
    clickTimeline(12000);
    expect(audio.currentTime).toBe(12);

    fireEvent.click(screen.getByRole("button", { name: t("meeting:play") }));
    await waitFor(() => expect(play).toHaveBeenCalled());
    setPlaying(audio, true);
    fireEvent.click(screen.getByRole("button", { name: t("meeting:pause") }));
    expect(pause).toHaveBeenCalledWith();

    fireEvent.click(speedTrigger());
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^1[.,]5×$/ }));
    expect(audio.playbackRate).toBe(1.5);
    fireEvent.click(screen.getByRole("button", { name: t("meeting:volume") }));
    fireEvent.change(screen.getByRole("slider", { name: t("meeting:volume") }), { target: { value: "0.4" } });
    expect(audio.volume).toBe(0.4);
    fireEvent.click(screen.getByRole("button", { name: t("meeting:mute") }));
    expect(audio.muted).toBe(true);
  });

  it("does not render a playback fragments disclosure or any transcript list under the player", () => {
    const { container } = renderView();

    expect(container.querySelector("details, summary, ol, li")).toBeNull();
    expect(screen.queryByTestId("transcript-speaker-label")).toBeNull();
    expect(screen.queryByTestId("active-playback-passage")).toBeNull();
    const audio = mediaElement();
    setMediaTime(audio, 6);
    expect(container.querySelector("[data-passage-id], .meeting-active-preview")).toBeNull();
  });

  it("uses one native video clock only for explicit muxed evidence", () => {
    renderView({
      manifest: manifest({
        video_presence: "muxed",
        audio_source: { source_id: "muxed-audio", url: MUXED_URL, mime_type: null },
        muxed_video_source: { source_id: "muxed-video", url: MUXED_URL, mime_type: null },
        video_sources: [source("not-a-rendition", VIDEO_HIGH_URL)],
      }),
    });

    const video = screen.getByTestId("playback-media") as HTMLVideoElement;
    expect(video.src).toBe(MUXED_URL);
    expect(screen.queryByTestId("playback-audio")).toBeNull();
    expect(screen.queryByTestId("playback-video")).toBeNull();
    expect(qualityTrigger()).toBeNull();
  });

  it("keeps absent and every unknown legacy manifest audio-only, independent of MIME or video rows", () => {
    for (const legacy of [
      manifest({ video_presence: "absent", audio_source: { source_id: "a", url: MUXED_URL, mime_type: "video/webm" }, muxed_video_source: { source_id: "v", url: MUXED_URL, mime_type: "video/webm" }, video_sources: [source("v1", VIDEO_LOW_URL)] }),
      manifest({ video_presence: "unknown", audio_source: { source_id: "a", url: MUXED_URL, mime_type: null }, muxed_video_source: { source_id: "v", url: MUXED_URL, mime_type: "video/webm" }, video_sources: [] }),
      manifest({ video_presence: "unknown", audio_source: { source_id: "a", url: AUDIO_URL, mime_type: "audio/webm" }, muxed_video_source: null, video_sources: [source("legacy-video-no-offset", VIDEO_LOW_URL, null)] }),
    ]) {
      const { unmount } = renderView({ manifest: legacy });
      expect(mediaElement("audio").src).toBe(legacy.audio_source.url);
      expect(screen.queryByTestId("playback-media")).toBeNull();
      expect(screen.queryByTestId("playback-video")).toBeNull();
      expect(qualityTrigger()).toBeNull();
      unmount();
    }
  });

  it("pairs authoritative audio with muted, offset-qualified video only in separate mode", () => {
    renderView({ manifest: manifest({
      video_presence: "separate",
      video_sources: [source("low", VIDEO_LOW_URL, 1500)],
    }) });

    const audio = mediaElement("audio");
    const video = mediaElement("video");
    expect(audio.src).toBe(AUDIO_URL);
    expect(video.src).toBe(VIDEO_LOW_URL);
    expect(video.muted).toBe(true);
    setMediaTime(audio, 3);
    expect(video.currentTime).toBeCloseTo(1.5);
  });

  it("aligns signed positive and negative offsets and pauses video until a positive offset", () => {
    const positiveView = renderView({ manifest: manifest({
      video_presence: "separate",
      video_sources: [source("offset", VIDEO_LOW_URL, 1500)],
    }) });
    const audio = mediaElement("audio");
    const video = mediaElement("video");

    setMediaTime(audio, 1);
    expect(video.currentTime).toBe(0);
    expect(video.paused).toBe(true);
    setMediaTime(audio, 2);
    expect(video.currentTime).toBeCloseTo(0.5);
    positiveView.unmount();

    const negativeView = renderView({ manifest: manifest({
      video_presence: "separate",
      video_sources: [source("negative-offset", VIDEO_HIGH_URL, -500)],
    }) });
    const negativeAudio = mediaElement("audio");
    setMediaTime(negativeAudio, 1);
    expect(mediaElement("video").currentTime).toBeCloseTo(1.5);
    negativeView.unmount();
  });

  it("offers source selection only for multiple playable separate videos and preserves audio position/source", () => {
    const { unmount } = renderView({ manifest: manifest({
      video_presence: "separate",
      video_sources: [source("low", VIDEO_LOW_URL, 0), source("high", VIDEO_HIGH_URL, -500)],
    }) });
    const audio = mediaElement("audio");
    Object.defineProperty(audio, "currentTime", { configurable: true, writable: true, value: 7.25 });
    fireEvent.loadedMetadata(audio);
    fireEvent.click(qualityTrigger()!);
    expect(screen.getByRole("menuitemradio", { name: "low" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "high" }));
    expect(mediaElement("video").src).toBe(VIDEO_HIGH_URL);
    expect(audio.src).toBe(AUDIO_URL);
    expect(audio.currentTime).toBe(7.25);
    unmount();

    for (const video_sources of [[], [source("single", VIDEO_LOW_URL, 0)], [source("unknown-offset", VIDEO_LOW_URL, null)]]) {
      const view = renderView({ manifest: manifest({ video_presence: "separate", video_sources }) });
      expect(qualityTrigger()).toBeNull();
      view.unmount();
    }
  });

  it("keeps controls disabled while media metadata or duration is unavailable", () => {
    renderView({ loading: true });
    expect(screen.getByRole("status")).toBeVisible();
    const controls = [
      ...screen.getAllByRole("slider"),
      ...screen.queryAllByRole("combobox"),
      ...screen.getAllByRole("button"),
    ];
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      if (control.classList.contains("meeting-timeline-slider")) {
        expect(control).toHaveAttribute("aria-disabled", "true");
        expect(control).toHaveAttribute("tabindex", "-1");
      } else expect(control).toBeDisabled();
    }
  });

  it("refreshes an expired signed source once at the saved position and stops after the renewed source fails", async () => {
    const onRefreshManifest = vi.fn().mockResolvedValue(
      manifest({ audio_source: { source_id: "renewed", url: "https://media.example.test/renewed", mime_type: "audio/webm" } }),
    );
    renderView({ onRefreshManifest });
    const audio = mediaElement();
    setMediaTime(audio, 8.75);
    fireEvent.error(audio);
    await waitFor(() => expect(onRefreshManifest).toHaveBeenCalledWith(8750));
    expect(audio.currentTime).toBe(8.75);
    fireEvent.error(audio);
    await waitFor(() => expect(screen.getByRole("alert")).toBeVisible());
    expect(onRefreshManifest).toHaveBeenCalledTimes(1);
    expect(audio.paused).toBe(true);
  });

  it("pauses both tracks and exposes an accessible error if either paired track fails to start", async () => {
    const play = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("synthetic video start failure"));
    const pause = vi.fn();
    HTMLMediaElement.prototype.play = play;
    HTMLMediaElement.prototype.pause = pause;
    renderView({ manifest: manifest({ video_presence: "separate", video_sources: [source("paired", VIDEO_LOW_URL, 0)] }) });
    const audio = mediaElement();
    Object.defineProperty(audio, "duration", { configurable: true, value: 30 });
    fireEvent.loadedMetadata(audio);

    fireEvent.click(screen.getByRole("button", { name: t("meeting:play") }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeVisible());
    expect(play).toHaveBeenCalledTimes(2);
    expect(pause).toHaveBeenCalledTimes(2);
    expect(mediaElement("audio").paused).toBe(true);
    expect(mediaElement("video").paused).toBe(true);
  });

  it("renders accessible unavailable and error states without out-of-scope controls", () => {
    const { rerender } = renderView({ manifest: null as unknown as PlaybackManifest });
    expect(screen.getByRole("status")).toBeVisible();
    rerender(<MeetingPlaybackView manifest={manifest()} loading={false} error="synthetic load failure" />);
    expect(screen.getByRole("alert")).toBeVisible();

    for (const excluded of [/edit/i, /library/i, /notes/i, /summary/i, /metadata/i]) {
      expect(screen.queryByRole("button", { name: excluded })).toBeNull();
      expect(screen.queryByRole("link", { name: excluded })).toBeNull();
    }
  });
});

it("shows a localized load failure even when no manifest is available", () => {
  render(<MeetingPlaybackView manifest={null} loading={false} error="Synthetic network failure" />);
  expect(screen.getByRole("alert")).toHaveTextContent(t("meeting:playbackLoadFailed"));
});

it("floats every control in one clear-glass capsule over the video, with no second seek bar or native select", () => {
  Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
  renderView({ manifest: manifest({ video_presence: "separate", video_sources: [source("low", VIDEO_LOW_URL), source("high", VIDEO_HIGH_URL)] }) });
  const toolbar = screen.getByRole("group", { name: t("meeting:controls") });
  expect(toolbar).toHaveClass("meeting-player-controls", "ui-glass", "ui-glass--clear", "ui-glass--float");
  expect(toolbar.parentElement).toContainElement(mediaElement("video"));
  expect(within(toolbar).getAllByRole("button").map(button => button.getAttribute("aria-label"))).toEqual([
    t("meeting:play"), t("meeting:speedCurrent", { rate: "1×" }), t("meeting:volume"),
    t("meeting:qualityCurrent", { quality: "low" }), t("meeting:fullscreen")]);
  expect(within(toolbar).queryAllByRole("slider")).toHaveLength(0);
  expect(document.querySelector("select, input[type='range']")).toBeNull();
  // The manifest's duration shows before the media reports one (a browser-recorded WebM never does).
  expect(toolbar.querySelector(".meeting-control-time")).toHaveTextContent("0:00 / 0:30");
});

it("puts the same capsule, in regular glass, on a plain card for an audio-only meeting", () => {
  renderView();
  const toolbar = screen.getByRole("group", { name: t("meeting:controls") });
  expect(toolbar).toHaveClass("ui-glass", "ui-glass--float");
  expect(toolbar).not.toHaveClass("ui-glass--clear");
  expect(toolbar.parentElement).toHaveClass("meeting-player-frame--audio");
});

it("seeks timeline markers through the original playback controller and tracks its clock", async () => {
  render(<MeetingPlaybackView manifest={manifest()} loading={false} error={null}
    timelineTurns={[{ id: "t1", startMs: 0, endMs: 15000, speakerId: "s1", speakerLabel: "Synthetic speaker", color: "var(--ds-speaker-1)" }]}
    keyPointTimes={[5000, 10000]} />);
  const audio = mediaElement();
  Object.defineProperty(audio, "duration", { configurable: true, value: 30 });
  fireEvent.loadedMetadata(audio);
  fireEvent.click(screen.getByRole("button", { name: t("meeting:keyPointAt", { time: "0:05" }) }));
  expect(audio.currentTime).toBe(5);
  fireEvent.seeked(audio);
  const timeline = screen.getByRole("slider", { name: t("meeting:timeline") });
  expect(timeline).toHaveAttribute("aria-valuenow", "5000");
  fireEvent.keyDown(timeline, { key: "ArrowRight" });
  expect(audio.currentTime).toBe(10);
  fireEvent.timeUpdate(audio);
  expect(timeline).toHaveAttribute("aria-valuenow", "10000");
});

describe("playback controls", () => {
  afterEach(() => {
    Reflect.deleteProperty(document, "fullscreenEnabled");
    Reflect.deleteProperty(document, "fullscreenElement");
    Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen");
    Reflect.deleteProperty(document, "exitFullscreen");
  });

  it("enables play, pause and seek for a browser-recorded WebM whose duration is infinite", async () => {
    const play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.play = play;
    renderView();
    const audio = mediaElement();
    Object.defineProperty(audio, "duration", { configurable: true, value: Infinity });
    fireEvent.loadedMetadata(audio);

    const toggle = screen.getByRole("button", { name: t("meeting:play") });
    expect(toggle).toBeEnabled();
    const timeline = screen.getByRole("slider", { name: t("meeting:timeline") });
    expect(timeline).toHaveAttribute("aria-disabled", "false");
    expect(timeline).toHaveAttribute("aria-valuemax", "30000");
    expect(document.querySelector(".meeting-control-time")).toHaveTextContent("0:00 / 0:30");
    clickTimeline(20000);
    expect(audio.currentTime).toBe(20);
    fireEvent.click(toggle);
    await waitFor(() => expect(play).toHaveBeenCalled());
  });

  it("pauses playback that a transcript turn started", async () => {
    const play = vi.fn().mockResolvedValue(undefined);
    const pause = vi.fn();
    HTMLMediaElement.prototype.play = play;
    HTMLMediaElement.prototype.pause = pause;
    let seekTo: ((timeMs: number, play?: boolean) => void) | undefined;
    render(<MeetingPlaybackView manifest={manifest()} loading={false} error={null}
      onSeekToReady={registered => { seekTo = registered; }} />);
    const audio = mediaElement();
    Object.defineProperty(audio, "duration", { configurable: true, value: Infinity });
    fireEvent.loadedMetadata(audio);

    seekTo?.(12000, true);
    await waitFor(() => expect(play).toHaveBeenCalled());
    expect(audio.currentTime).toBe(12);
    setPlaying(audio, true);
    fireEvent.click(screen.getByRole("button", { name: t("meeting:pause") }));
    expect(pause).toHaveBeenCalled();
    setPlaying(audio, false);
    expect(screen.getByRole("button", { name: t("meeting:play") })).toBeEnabled();
  });

  it("plays and pauses when the picture is clicked", async () => {
    const play = vi.fn().mockResolvedValue(undefined);
    const pause = vi.fn();
    HTMLMediaElement.prototype.play = play;
    HTMLMediaElement.prototype.pause = pause;
    renderView({ manifest: muxedManifest() });
    const video = screen.getByTestId("playback-media") as HTMLVideoElement;
    fireEvent.loadedMetadata(video);

    fireEvent.click(video);
    await waitFor(() => expect(play).toHaveBeenCalled());
    setPlaying(video, true);
    fireEvent.click(video);
    expect(pause).toHaveBeenCalled();
  });

  it("puts the picture, its controls and the timeline in full screen and leaves it again", async () => {
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
    let stage: HTMLElement | null = null;
    const requestFullscreen = vi.fn(function (this: HTMLElement) {
      stage = this;
      Object.defineProperty(document, "fullscreenElement", { configurable: true, value: this });
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });
    const exitFullscreen = vi.fn(() => {
      Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null });
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: requestFullscreen });
    Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exitFullscreen });
    renderView({ manifest: muxedManifest() });
    const video = screen.getByTestId("playback-media") as HTMLVideoElement;
    fireEvent.loadedMetadata(video);

    fireEvent.click(screen.getByRole("button", { name: t("meeting:fullscreen") }));
    expect(requestFullscreen).toHaveBeenCalledTimes(1);
    expect(stage).toContainElement(video);
    expect(stage).toContainElement(document.querySelector(".meeting-player-controls") as HTMLElement);
    expect(stage).toContainElement(document.querySelector(".meeting-timeline") as HTMLElement);
    const exit = await screen.findByRole("button", { name: t("meeting:exitFullscreen") });
    fireEvent.click(exit);
    expect(exitFullscreen).toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: t("meeting:fullscreen") })).toBeVisible();
  });

  it("offers no full screen for an audio-only recording", () => {
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
    renderView();
    fireEvent.loadedMetadata(mediaElement());
    expect(screen.queryByRole("button", { name: t("meeting:fullscreen") })).toBeNull();
  });
});

describe("speed menu and volume popover", () => {
  function ready(view = muxedManifest()) {
    renderView({ manifest: view });
    const media = (screen.queryByTestId("playback-media") ?? mediaElement()) as HTMLMediaElement;
    fireEvent.loadedMetadata(media);
    return media;
  }

  it("offers the five speeds as radio items of a menu and marks the current one", () => {
    const media = ready();
    const trigger = speedTrigger();
    expect(trigger).toHaveAccessibleName(t("meeting:speedCurrent", { rate: "1×" }));
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    fireEvent.click(trigger);
    const items = within(screen.getByRole("menu")).getAllByRole("menuitemradio");
    expect(items).toHaveLength(PLAYBACK_RATES.length);
    expect(items.map(item => item.textContent?.replace(",", "."))).toEqual(["0.75×", "1×", "1.25×", "1.5×", "2×"]);
    expect(items.filter(item => item.getAttribute("aria-checked") === "true")).toEqual([items[1]]);
    fireEvent.click(items[4]);
    expect(media.playbackRate).toBe(2);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(speedTrigger()).toHaveTextContent("2×");
    fireEvent.click(speedTrigger());
    expect(screen.getByRole("menuitemradio", { name: "2×" })).toHaveAttribute("aria-checked", "true");
  });

  it("opens the volume slider and the mute toggle in a popover from one icon button", () => {
    const media = ready();
    const trigger = screen.getByRole("button", { name: t("meeting:volume") });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("slider", { name: t("meeting:volume") })).toBeNull();
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const panel = screen.getByRole("dialog", { name: t("meeting:volume") });
    const slider = within(panel).getByRole("slider", { name: t("meeting:volume") });
    expect(slider).toHaveFocus();
    fireEvent.change(slider, { target: { value: "0.25" } });
    expect(media.volume).toBe(0.25);
    const mute = within(panel).getByRole("button", { name: t("meeting:mute") });
    expect(mute).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(mute);
    expect(media.muted).toBe(true);
    expect(within(panel).getByRole("button", { name: t("meeting:unmute") })).toHaveAttribute("aria-pressed", "true");
    // Raising the volume of a muted recording turns the sound back on.
    fireEvent.change(slider, { target: { value: "0.6" } });
    expect(media.muted).toBe(false);
    fireEvent.keyDown(slider, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
  });
});

describe("floating controls over a playing video", () => {
  afterEach(() => { vi.useRealTimers(); });

  function playingVideo() {
    vi.useFakeTimers();
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    renderView({ manifest: muxedManifest() });
    const video = screen.getByTestId("playback-media") as HTMLVideoElement;
    fireEvent.loadedMetadata(video);
    act(() => setPlaying(video, true));
    return video;
  }
  const frame = () => document.querySelector(".meeting-player-frame") as HTMLElement;
  const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  it("hides after 2.5 s of playback and comes back on pointer movement, keyboard focus or pause", () => {
    const video = playingVideo();
    advance(CONTROLS_HIDE_MS - 1);
    expect(frame()).not.toHaveClass("meeting-player-frame--idle");
    advance(1);
    expect(frame()).toHaveClass("meeting-player-frame--idle");

    fireEvent.pointerMove(video);
    expect(frame()).not.toHaveClass("meeting-player-frame--idle");
    advance(CONTROLS_HIDE_MS);
    expect(frame()).toHaveClass("meeting-player-frame--idle");

    fireEvent.focus(screen.getByRole("button", { name: t("meeting:pause") }));
    expect(frame()).not.toHaveClass("meeting-player-frame--idle");
    advance(CONTROLS_HIDE_MS);
    expect(frame()).toHaveClass("meeting-player-frame--idle");

    act(() => setPlaying(video, false));
    expect(frame()).not.toHaveClass("meeting-player-frame--idle");
    advance(CONTROLS_HIDE_MS * 4);
    expect(frame()).not.toHaveClass("meeting-player-frame--idle");
  });

  it("never hides while its speed menu or volume popover is open", () => {
    playingVideo();
    fireEvent.click(speedTrigger());
    advance(CONTROLS_HIDE_MS * 3);
    expect(frame()).not.toHaveClass("meeting-player-frame--idle");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: t("meeting:volume") }));
    advance(CONTROLS_HIDE_MS * 3);
    expect(frame()).not.toHaveClass("meeting-player-frame--idle");
    fireEvent.keyDown(screen.getByRole("slider", { name: t("meeting:volume") }), { key: "Escape" });
    (document.activeElement as HTMLElement | null)?.blur();
    advance(CONTROLS_HIDE_MS);
    expect(frame()).toHaveClass("meeting-player-frame--idle");
  });

  it("does not hide the controls of an audio-only meeting", () => {
    vi.useFakeTimers();
    renderView();
    const audio = mediaElement();
    fireEvent.loadedMetadata(audio);
    act(() => setPlaying(audio, true));
    advance(CONTROLS_HIDE_MS * 2);
    expect(frame()).not.toHaveClass("meeting-player-frame--idle");
  });
});

describe("a meeting that is still being recorded", () => {
  it("says calmly that it can be watched once it ends, as a status and not an error", () => {
    render(<MeetingPlaybackView manifest={null} loading={false} error="Error 404" recordingInProgress />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(t("meeting:stillRecording"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(t("meeting:playbackLoadFailed"))).toBeNull();
  });
});
