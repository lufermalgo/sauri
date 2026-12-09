import { beforeAll, describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { CaptureControls, type CaptureControlsProps } from "./CaptureControls";
import { panelCopy as copy } from "../../i18n/spanish";
const defaults: CaptureControlsProps = { captureState: "idle", microphones: [], onToggleCapture: vi.fn(), elapsedTimeMs: 0 };

// jsdom has no modal dialogs; opening one is enough for these tests.
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } });
});

function sourceButton() { return within(screen.getByRole("group", { name: copy.sourceMenu })).getAllByRole("button")[0]; }

describe("CaptureControls", () => {
  it("renders the compact control row and the primary button without title or subtitle", () => {
    render(<CaptureControls {...defaults} />);
    expect(screen.queryByRole("heading")).not.toBeInTheDocument();
    expect(sourceButton()).toHaveTextContent(copy.screenAudio);
    expect(sourceButton()).toHaveAttribute("aria-haspopup", "menu");
    expect(sourceButton()).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("switch", { name: copy.microphone })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: copy.microphoneSelector })).toBeDisabled();
    expect(screen.queryByRole("button", { name: copy.settings })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy.newRecording })).toBeEnabled();
  });
  it("shows the source and microphone as one grouped list with their current values", () => {
    const mic = { deviceId: "mic-test", label: "USB" };
    const view = render(<CaptureControls {...defaults} microphones={[mic]} selectedMicrophone={mic} />);
    const group = screen.getByRole("group", { name: copy.sourceMenu });
    expect(within(group).getByText(copy.sourceLabel)).toBeInTheDocument();
    expect(within(group).getByText("USB")).toBeInTheDocument();
    view.rerender(<CaptureControls {...defaults} microphones={[mic]} selectedMicrophone={mic} microphoneEnabled={false} />);
    expect(within(group).getByText(copy.microphoneOff)).toBeInTheDocument();
  });
  it("offers the three sources and reports the chosen one, disabling the tab when unavailable", () => {
    const onChangeSource = vi.fn();
    const view = render(<CaptureControls {...defaults} onChangeSource={onChangeSource} />);
    fireEvent.click(sourceButton());
    expect(sourceButton()).toHaveAttribute("aria-expanded", "true");
    expect(screen.getAllByRole("menuitemradio").map(item => item.textContent)).toEqual([copy.screenAudio, copy.audioOnly, copy.currentTab]);
    expect(screen.getByRole("menuitemradio", { name: copy.screenAudio })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("menuitemradio", { name: copy.currentTab })).toBeDisabled();
    fireEvent.click(screen.getByRole("menuitemradio", { name: copy.audioOnly }));
    expect(onChangeSource).toHaveBeenCalledWith("audio_only");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(sourceButton()).toHaveFocus();
    view.rerender(<CaptureControls {...defaults} onChangeSource={onChangeSource} currentTabAvailable />);
    fireEvent.click(sourceButton());
    fireEvent.click(screen.getByRole("menuitemradio", { name: copy.currentTab }));
    expect(onChangeSource).toHaveBeenLastCalledWith("current-tab");
  });
  it("supports the keyboard: arrows open and move, Escape closes and returns focus", () => {
    render(<CaptureControls {...defaults} currentTabAvailable />);
    fireEvent.keyDown(sourceButton(), { key: "ArrowDown" });
    const items = screen.getAllByRole("menuitemradio");
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "End" });
    expect(items[2]).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "ArrowDown" });
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(sourceButton()).toHaveFocus();
  });
  it("closes the menu on an outside press", () => {
    render(<CaptureControls {...defaults} />);
    fireEvent.click(sourceButton());
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
  it("toggles the microphone, which disables the device control with an explanation", () => {
    const onToggleMicrophone = vi.fn();
    const mic = { deviceId: "mic-test", label: "USB" };
    const view = render(<CaptureControls {...defaults} microphones={[mic]} selectedMicrophone={mic} onToggleMicrophone={onToggleMicrophone} />);
    expect(screen.getByRole("button", { name: copy.microphoneSelector })).toBeEnabled();
    fireEvent.click(screen.getByRole("switch", { name: copy.microphone }));
    expect(onToggleMicrophone).toHaveBeenCalledOnce();
    view.rerender(<CaptureControls {...defaults} microphones={[mic]} selectedMicrophone={mic} microphoneEnabled={false} />);
    const device = screen.getByRole("button", { name: copy.microphoneSelector });
    expect(device).toBeDisabled();
    expect(device).toHaveAttribute("title", copy.enableMicrophoneHint);
    expect(screen.getByRole("switch", { name: copy.microphone })).toHaveAttribute("aria-checked", "false");
  });
  it("chooses the input device from the menu", () => {
    const onSelectMicrophone = vi.fn();
    const mics = [{ deviceId: "mic-a", label: "Built-in" }, { deviceId: "mic-b", label: "USB" }];
    render(<CaptureControls {...defaults} microphones={mics} selectedMicrophone={mics[0]} onSelectMicrophone={onSelectMicrophone} />);
    fireEvent.click(screen.getByRole("button", { name: copy.microphoneSelector }));
    expect(screen.getByRole("menu", { name: copy.microphoneMenu })).toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: "Built-in" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "USB" }));
    expect(onSelectMicrophone).toHaveBeenCalledWith(mics[1]);
  });
  it("starts from the primary button", () => {
    const onToggleCapture = vi.fn();
    render(<CaptureControls {...defaults} onToggleCapture={onToggleCapture} />);
    fireEvent.click(screen.getByRole("button", { name: copy.newRecording }));
    expect(onToggleCapture).toHaveBeenCalledOnce();
  });
  it("renders only actual source metadata and the timer while recording", () => {
    render(<CaptureControls {...defaults} captureState="recording" elapsedTimeMs={65000} tabTitle="Meet" recordedVideo recordedMicrophone="USB" />);
    expect(screen.getByText("01:05")).toBeInTheDocument();
    expect(screen.getByText(`${copy.tab} Meet`)).toBeInTheDocument();
    expect(screen.getByText(copy.tabVideo)).toBeInTheDocument();
    expect(screen.getByText("USB")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: copy.sourceMenu })).not.toBeInTheDocument();
  });
  it("does not claim unreported video or microphone sources", () => {
    render(<CaptureControls {...defaults} captureState="recording" />);
    expect(screen.queryByText(copy.tabVideo)).not.toBeInTheDocument();
    expect(screen.getByLabelText(copy.recordingSources).children).toHaveLength(1);
  });
  it("disables every start control while selecting and shows a localized error", () => {
    render(<CaptureControls {...defaults} selecting currentTabAvailable startError={copy.startError} />);
    expect(screen.getByRole("button", { name: copy.newRecording })).toBeDisabled();
    expect(sourceButton()).toBeDisabled();
    expect(screen.getByRole("switch", { name: copy.microphone })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(copy.startError);
  });
  it("blocks the primary button and explains it when the selected tab cannot be recorded", () => {
    render(<CaptureControls {...defaults} source="current-tab" />);
    expect(sourceButton()).toHaveTextContent(copy.currentTab);
    expect(screen.getByRole("button", { name: copy.newRecording })).toBeDisabled();
    expect(screen.getByRole("note")).toHaveTextContent(copy.tabUnavailable);
  });
  it("tells the user the tab has no on-page controls only when it cannot host them", () => {
    const { rerender } = render(<CaptureControls {...defaults} captureState="recording" />);
    expect(screen.queryByText(copy.noOverlay)).not.toBeInTheDocument();
    rerender(<CaptureControls {...defaults} captureState="recording" overlayUnavailable />);
    expect(screen.getByText(copy.noOverlay)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: copy.stop })).toBeEnabled();
  });
  it("shows the live status above a system-font timer instead of a header badge", () => {
    const { rerender } = render(<CaptureControls {...defaults} captureState="recording" elapsedTimeMs={3000} />);
    expect(screen.getByText(copy.recording)).toBeInTheDocument();
    rerender(<CaptureControls {...defaults} captureState="recording" elapsedTimeMs={3000} paused />);
    expect(screen.getByText(copy.paused)).toBeInTheDocument();
  });
  it("discards only after confirming from the more menu, and keeping returns to the menu button", () => {
    const onCancel = vi.fn();
    render(<CaptureControls {...defaults} captureState="recording" onCancel={onCancel} />);
    expect(screen.queryByRole("button", { name: copy.discard })).not.toBeInTheDocument();
    const more = screen.getByRole("button", { name: copy.more });
    fireEvent.click(more);
    const item = screen.getByRole("menuitem", { name: copy.discard });
    expect(item).toHaveFocus();
    fireEvent.click(item);
    const dialog = screen.getByRole("alertdialog", { name: copy.discardHeading });
    expect(within(dialog).getByRole("button", { name: copy.keepRecording })).toHaveFocus();
    fireEvent.click(within(dialog).getByRole("button", { name: copy.keepRecording }));
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(more).toHaveFocus();
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: copy.discard }));
    fireEvent.click(screen.getByRole("button", { name: copy.confirmDiscard }));
    expect(onCancel).toHaveBeenCalledOnce();
  });
  it("closes the more menu with Escape and returns focus to its button", () => {
    render(<CaptureControls {...defaults} captureState="recording" />);
    const more = screen.getByRole("button", { name: copy.more });
    fireEvent.keyDown(more, { key: "ArrowDown" });
    expect(screen.getByRole("menu", { name: copy.more })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(more).toHaveFocus();
  });
});
