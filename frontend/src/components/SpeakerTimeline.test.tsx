// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SpeakerTimeline, type TimelineTurn } from "./SpeakerTimeline";
import { t } from "../i18n";

afterEach(cleanup);
// jsdom has no PointerEvent, so pointer events would lose their coordinates; a MouseEvent carries them.
if (typeof window.PointerEvent === "undefined") {
  class PointerEventStub extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
    }
  }
  window.PointerEvent = PointerEventStub as unknown as typeof PointerEvent;
}
const turns: TimelineTurn[] = [
  { id: "a", startMs: 10000, endMs: 30000, speakerId: "s1", speakerLabel: "Synthetic One", color: "var(--ds-speaker-1)" },
  { id: "b", startMs: 30000, endMs: 90000, speakerId: "s2", speakerLabel: "Synthetic Two", color: "var(--ds-speaker-2)" },
];
function setup(overrides: Partial<Parameters<typeof SpeakerTimeline>[0]> = {}) {
  const onSeek = vi.fn();
  render(<SpeakerTimeline turns={turns} durationMs={100000} currentTimeMs={15000} keyPointTimes={[20000, 60000]}
    onSeek={onSeek} {...overrides} />);
  return onSeek;
}

describe("SpeakerTimeline", () => {
  it("positions proportional segments, retaining silence and the actual speaker colors", () => {
    setup();
    const segments = screen.getAllByTestId("timeline-segment");
    expect(segments[0]).toHaveStyle({ left: "10%", width: "20%", background: "var(--ds-speaker-1)" });
    expect(segments[1]).toHaveStyle({ left: "30%", width: "60%", background: "var(--ds-speaker-2)" });
    expect(screen.getByText("Synthetic One")).toBeVisible();
    expect(screen.getByText("Synthetic Two")).toBeVisible();
    // Key points are diamonds on the track; their meaning lives in their tooltip, not in the legend.
    expect(document.querySelector(".meeting-timeline-legend")).not.toHaveTextContent(/punto|key point/i);
    const slider = screen.getByRole("slider", { name: t("meeting:timeline") });
    expect(slider).toHaveAttribute("aria-valuenow", "15000");
    expect(slider).toHaveAttribute("aria-valuemin", "0");
    expect(slider).toHaveAttribute("aria-valuemax", "100000");
    expect(slider).toHaveAttribute("aria-valuetext", t("meeting:timelinePosition", { time: "0:15" }));
    expect(slider).toHaveAttribute("tabindex", "0");
  });

  it("seeks to a key point and to the clicked position, clamped to the duration", () => {
    const seek = setup();
    fireEvent.click(screen.getByRole("button", { name: t("meeting:keyPointAt", { time: "0:20" }) }));
    expect(seek).toHaveBeenLastCalledWith(20000);
    const slider = screen.getByRole("slider");
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({ left: 20, width: 200 } as DOMRect);
    fireEvent.click(slider, { clientX: 70 });
    expect(seek).toHaveBeenLastCalledWith(25000);
    fireEvent.click(slider, { clientX: 500 });
    expect(seek).toHaveBeenLastCalledWith(100000);
  });

  it.each([["ArrowLeft", 10000], ["ArrowRight", 20000], ["PageDown", 0], ["PageUp", 45000], ["Home", 0], ["End", 100000]])("seeks using %s", (key, expected) => {
    const seek = setup();
    fireEvent.keyDown(screen.getByRole("slider"), { key });
    expect(seek).toHaveBeenCalledWith(expected);
  });

  it.each([[0, "ArrowLeft", 0], [99000, "ArrowRight", 100000]])("clamps keyboard movement at %s", (currentTimeMs, key, expected) => {
    const seek = setup({ currentTimeMs });
    fireEvent.keyDown(screen.getByRole("slider"), { key });
    expect(seek).toHaveBeenCalledWith(expected);
  });

  it("moves 30 s with Page Up and Page Down from the middle of the track", () => {
    const seek = setup({ currentTimeMs: 50000 });
    fireEvent.keyDown(screen.getByRole("slider"), { key: "PageUp" });
    expect(seek).toHaveBeenLastCalledWith(80000);
    fireEvent.keyDown(screen.getByRole("slider"), { key: "PageDown" });
    expect(seek).toHaveBeenLastCalledWith(20000);
  });

  it("shows the time under the pointer and drags the playhead while the button is held", () => {
    const seek = setup();
    const slider = screen.getByRole("slider");
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({ left: 0, width: 200 } as DOMRect);
    fireEvent.pointerMove(slider, { clientX: 50 });
    expect(document.querySelector(".meeting-timeline-hover")).toHaveTextContent("0:25");
    expect(document.querySelector(".meeting-timeline-hover")).toHaveAttribute("aria-hidden", "true");
    expect(seek).not.toHaveBeenCalled();
    fireEvent.pointerDown(slider, { clientX: 50, button: 0, pointerId: 1 });
    fireEvent.pointerMove(slider, { clientX: 100, pointerId: 1 });
    expect(seek).toHaveBeenLastCalledWith(50000);
    fireEvent.pointerUp(slider, { pointerId: 1 });
    fireEvent.pointerMove(slider, { clientX: 150 });
    expect(seek).toHaveBeenLastCalledWith(50000);
    fireEvent.pointerLeave(slider);
    expect(document.querySelector(".meeting-timeline-hover")).toBeNull();
  });

  it("draws key points as diamonds whose tooltip names the key point and its time", () => {
    setup();
    const marker = screen.getByRole("button", { name: t("meeting:keyPointAt", { time: "1:00" }) });
    expect(marker).toHaveClass("meeting-key-point");
    expect(marker).toHaveAccessibleDescription(t("meeting:keyPointAt", { time: "1:00" }));
    expect(screen.getAllByRole("tooltip", { hidden: true }).map(tip => tip.textContent))
      .toContain(t("meeting:keyPointAt", { time: "1:00" }));
  });

  it("disables seeking without playable media", () => {
    const seek = setup({ disabled: true });
    expect(screen.getByRole("slider")).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("button", { name: t("meeting:keyPointAt", { time: "0:20" }) }));
    expect(seek).not.toHaveBeenCalled();
  });

  it("ignores invalid intervals and markers without dividing by zero", () => {
    setup({ durationMs: 0, turns: [...turns, { ...turns[0], id: "invalid", startMs: null }], keyPointTimes: [NaN, -1, 100] });
    expect(screen.queryByTestId("timeline-segment")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuenow", "0");
  });
});
