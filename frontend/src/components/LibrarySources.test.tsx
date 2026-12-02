// @vitest-environment jsdom
/**
 * Library sources in the side panel: every recording, in progress, failed and audio only, each with its count,
 * filtering the list beside it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MeetingOrigin, ProcessState } from "@sauri/shared-types";
import type { MeetingListItem } from "@sauri/shared-types";
import * as api from "../api";
import { countSources } from "../library-sources";
import { PortalShell } from "./PortalShell";
import { RecordingLibrary } from "./RecordingLibrary";
import { t } from "../i18n";

function meeting(id: string, title: string, processState: ProcessState, mediaKind: MeetingListItem["mediaKind"]): MeetingListItem {
  return {
    id, title, processState, mediaKind,
    meetLink: null, origin: MeetingOrigin.Link, failureCause: null, createdAt: "2026-10-28T17:45:00Z",
    durationSeconds: 60, speakerCount: null, summaryTopic: null, thumbnailUrl: null,
  } as MeetingListItem;
}

const MEETINGS = [
  meeting("a", "Ready video", ProcessState.Completed, "video"),
  meeting("b", "Failed audio", ProcessState.Failed, "audio"),
  meeting("c", "Busy video", ProcessState.Transcribing, "video"),
  meeting("d", "Ready audio", ProcessState.Completed, "audio"),
];

beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: !/max-width/.test(query), media: query, addEventListener: () => undefined, removeEventListener: () => undefined,
  }));
  vi.spyOn(api, "listMeetings").mockResolvedValue(MEETINGS);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const titles = () => Array.from(document.querySelectorAll(".library-item-title")).map((node) => node.textContent);
const source = (key: "processing" | "failed" | "audio", count: number) =>
  screen.getByRole("button", { name: t("shell:sources.withCount", { label: t(`shell:sources.${key}`), count }) });

describe("library sources", () => {
  it("counts each source once per recording", () => {
    expect(countSources(MEETINGS)).toEqual({ all: 4, processing: 1, failed: 1, audio: 2 });
  });

  it("shows the counts in the side panel and filters the list from there", async () => {
    render(
      <PortalShell route={{ name: "library" }} user={null} onLogout={vi.fn()}>
        <RecordingLibrary refreshKey={0} onSelectMeeting={vi.fn()} />
      </PortalShell>,
    );
    await screen.findByRole("search");
    const sources = screen.getByRole("list", { name: t("shell:sources.label") });
    expect(within(sources).getAllByRole("button")).toHaveLength(3);
    expect(titles()).toHaveLength(4);

    fireEvent.click(source("failed", 1));
    expect(source("failed", 1)).toHaveAttribute("aria-pressed", "true");
    expect(titles()).toEqual(["Failed audio"]);

    fireEvent.click(source("audio", 2));
    expect(source("failed", 1)).toHaveAttribute("aria-pressed", "false");
    expect(titles().sort()).toEqual(["Failed audio", "Ready audio"]);

    // The same source again, or the library item, goes back to every recording.
    fireEvent.click(source("audio", 2));
    expect(titles()).toHaveLength(4);
    fireEvent.click(source("processing", 1));
    expect(titles()).toEqual(["Busy video"]);
    fireEvent.click(screen.getByRole("button", { name: t("shell:library") }));
    expect(titles()).toHaveLength(4);
    expect(source("processing", 1)).toHaveAttribute("aria-pressed", "false");
  });
});
