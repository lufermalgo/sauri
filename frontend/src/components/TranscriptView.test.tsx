// @vitest-environment jsdom
/**
 * Frontend component tests: transcript view.
 *
 * Feature: meeting-capture-transcription
 * Task: 15.5 — Validates: Requirements 9.1, 9.2, 4.5
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, cleanup, waitFor, fireEvent, act, within } from "@testing-library/react";
import type { Transcript, SpeechTurn } from "@sauri/shared-types";
import { PlaybackController } from "./PlaybackController";
import type { MeetingTranscript, TimedPassage } from "../api";

import { TranscriptView } from "./TranscriptView";
import * as api from "../api";
import { t } from "../i18n";
import { processingFailureText, remainingText } from "../processing-estimate";
import { createMemoryStorage } from "../test/storage";

vi.mock("../api", () => ({
  getMeeting: vi.fn(),
  listMeetings: vi.fn(),
  getMeetingSummary: vi.fn(),
  getLatestSummaryRequest: vi.fn(),
  getTranscript: vi.fn(),
  getPlaybackManifest: vi.fn(),
  getDiarization: vi.fn(),
  getSpeakerReview: vi.fn(),
  submitSpeakerDisposition: vi.fn(),
  reassignParagraphSpeaker: vi.fn(),
  SpeakerReviewRequestError: class SpeakerReviewRequestError extends Error {
    constructor(readonly reason: string) { super(reason); }
  },
  newIdempotencyKey: vi.fn(),
  regenerateTranscription: vi.fn(),
}));

beforeEach(() => {
  // The speakers panel remembers open or closed in localStorage: every test starts closed.
  vi.stubGlobal("localStorage", createMemoryStorage());
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.mocked(api.listMeetings).mockResolvedValue([{ id: "r-1", title: "Synthetic meeting", createdAt: "2026-11-14T12:00:00Z" } as Awaited<ReturnType<typeof api.listMeetings>>[number]]);
  vi.mocked(api.getMeetingSummary).mockResolvedValue(null);
  vi.mocked(api.getLatestSummaryRequest).mockResolvedValue(null);
  vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "completed" });
  vi.mocked(api.getSpeakerReview).mockResolvedValue(null as unknown as api.SpeakerReview);
  vi.spyOn(api, "getPlaybackManifest").mockResolvedValue(
    null as unknown as Awaited<ReturnType<typeof api.getPlaybackManifest>>,
  );
  vi.spyOn(api, "getDiarization").mockResolvedValue({ speakers: [], assignments: [] });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  // Since vitest 3, restoreAllMocks only restores spyOn spies; reset the vi.mock factory mocks too.
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

function transcript(
  turns: SpeechTurn[]
): Transcript & { segments: TimedPassage[]; turns: SpeechTurn[] } {
  return {
    id: "t-1",
    meetingId: "r-1",
    language: "es-CO",
    provider: "local",
    supportsTurns: true,
    createdAt: new Date().toISOString(),
    segments: [],
    turns,
  };
}

// Turn text below is realistic Spanish speech content (the product
// transcribes Spanish-language meeting audio) — spanish-sample-data.
function turn(overrides: Partial<SpeechTurn> = {}): SpeechTurn {
  return {
    id: "turn-1",
    transcriptId: "t-1",
    text: "Hola, buenas tardes.", // spanish-sample-data
    startMs: 0,
    endMs: 1500,
    sequence: 1,
    ...overrides,
  };
}

describe("TranscriptView — renders the transcript view", () => {
  it("shows the real title, date and turns without technical metadata", async () => {
    vi.spyOn(api, "getTranscript").mockResolvedValue(
      transcript([
        turn({ id: "t1", text: "Hola", startMs: 0, endMs: 1000, sequence: 1 }), // spanish-sample-data
        turn({ id: "t2", text: "¿Cómo estás?", startMs: 1000, endMs: 2500, sequence: 2 }), // spanish-sample-data
      ])
    );

    render(<TranscriptView meetingId="r-1" />);

    await waitFor(() => screen.getByRole("heading", { name: t("meeting:transcript") }));

    expect(await screen.findByRole("heading", { name: "Synthetic meeting" })).toBeVisible();
    expect(screen.getByText(new Date("2026-11-14T12:00:00Z").toLocaleDateString("es", { day: "numeric", month: "long", year: "numeric" }))).toBeVisible();
    expect(screen.queryByText(/es-CO|Provider|Language/)).not.toBeInTheDocument();
    expect(screen.getByText("Hola")).toBeDefined(); // spanish-sample-data
    expect(screen.getByText("¿Cómo estás?")).toBeDefined(); // spanish-sample-data
    // Each turn shows only its start time, without brackets or an end time.
    const stamp = document.querySelector(".meeting-turn .meeting-timestamp");
    expect(stamp).toHaveTextContent(/^0:00$/);
    expect(screen.queryByText(/\[|00:00.*00:01/)).not.toBeInTheDocument();
  });

  it("groups adjacent transcript fragments by their assigned speaker while preserving speaker changes", async () => {
    const transcriptData = transcript([
      turn({ id: "fragment-1", text: "Synthetic opening", startMs: 0, endMs: 500, sequence: 1 }),
      turn({ id: "fragment-2", text: "continues here", startMs: 500, endMs: 900, sequence: 2 }),
      turn({ id: "fragment-3", text: "Synthetic reply", startMs: 900, endMs: 1400, sequence: 3 }),
    ]);
    transcriptData.segments = transcriptData.turns.map((speechTurn) => ({
      id: speechTurn.id,
      text: speechTurn.text,
      startMs: speechTurn.startMs,
      endMs: speechTurn.endMs,
      sequence: speechTurn.sequence,
    }));
    vi.spyOn(api, "getTranscript").mockResolvedValue(transcriptData);
    const diarizationApi = api as unknown as {
      getDiarization: ReturnType<typeof vi.fn>;
    };
    diarizationApi.getDiarization.mockResolvedValue({
      speakers: [
        { id: "speaker-a", label: "Speaker A", sequence: 1 },
        { id: "speaker-b", label: "Speaker B", sequence: 2 },
      ],
      assignments: [
        { turn_id: "fragment-1", speaker_id: "speaker-a" },
        { turn_id: "fragment-2", speaker_id: "speaker-a" },
        { turn_id: "fragment-3", speaker_id: "speaker-b" },
      ],
    });

    render(<TranscriptView meetingId="r-1" />);

    const rows = await screen.findAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("Synthetic opening continues here");
    expect(rows[0].querySelector('[data-testid="transcript-speaker-label"]')?.textContent).toBe("Speaker A");
    expect(rows[1].textContent).toContain("Synthetic reply");
    expect(rows[1].querySelector('[data-testid="transcript-speaker-label"]')?.textContent).toBe("Speaker B");
  });

  it("seeks playback to the first source fragment when a grouped turn is activated", async () => {
    const transcriptData = transcript([
      turn({ id: "fragment-1", text: "Synthetic opening", startMs: 500, endMs: 900, sequence: 1 }),
      turn({ id: "fragment-2", text: "continues here", startMs: 900, endMs: 1300, sequence: 2 }),
    ]);
    transcriptData.segments = transcriptData.turns.map((speechTurn) => ({
      id: speechTurn.id,
      text: speechTurn.text,
      startMs: speechTurn.startMs,
      endMs: speechTurn.endMs,
      sequence: speechTurn.sequence,
    }));
    vi.spyOn(api, "getTranscript").mockResolvedValue(transcriptData);
    const diarizationApi = api as unknown as {
      getDiarization: ReturnType<typeof vi.fn>;
    };
    diarizationApi.getDiarization.mockResolvedValue({
      speakers: [{ id: "speaker-a", label: "Speaker A", sequence: 1 }],
      assignments: [
        { turn_id: "fragment-1", speaker_id: "speaker-a" },
        { turn_id: "fragment-2", speaker_id: "speaker-a" },
      ],
    });
    vi.spyOn(api, "getPlaybackManifest").mockResolvedValue({
      meeting_id: "r-1",
      duration_seconds: 10,
      video_presence: "absent",
      audio_source: { source_id: "audio-1", url: "https://media.example.test/audio.wav", mime_type: "audio/wav" },
      muxed_video_source: null,
      video_sources: [],
    });

    render(<TranscriptView meetingId="r-1" />);

    const seekButton = await screen.findByRole("button", { name: t("transcript:playAt", { time: "0:00" }) });
    await waitFor(() => expect(seekButton).toBeEnabled());
    await screen.findByTestId("playback-audio");
    fireEvent.click(seekButton);

    expect(screen.getByTestId("playback-audio")).toHaveProperty("currentTime", 0.5);
  });

  it("shows the speaker-identification state when diarization is not found", async () => {
    vi.spyOn(api, "getTranscript").mockResolvedValue(transcript([turn()]));
    vi.spyOn(api, "getDiarization").mockRejectedValue(new Error("Error 404"));

    render(<TranscriptView meetingId="r-1" />);

    await waitFor(() => expect(processingCard()).toHaveTextContent(t("processing:identifying")));
    expect(headerBadge()).toHaveTextContent(t("processing:identifying"));
  });

  it("renders a speaker label on every transcript row, including unresolved rows", async () => {
    const transcriptData = transcript([
      turn({ id: "t1", text: "Synthetic first turn", sequence: 1 }),
      turn({ id: "t2", text: "Synthetic second turn", sequence: 2 }),
      turn({ id: "t3", text: "Synthetic unresolved turn", sequence: 3 }),
    ]);
    transcriptData.segments = transcriptData.turns.map((speechTurn) => ({
      id: speechTurn.id,
      text: speechTurn.text,
      startMs: speechTurn.startMs,
      endMs: speechTurn.endMs,
      sequence: speechTurn.sequence,
    }));
    vi.spyOn(api, "getTranscript").mockResolvedValue(transcriptData);
    const diarizationApi = api as unknown as {
      getDiarization: ReturnType<typeof vi.fn>;
    };
    diarizationApi.getDiarization.mockResolvedValue({
      speakers: [
        { id: "speaker-a", label: "Speaker 1", sequence: 1 },
        { id: "speaker-b", label: "Speaker 2", sequence: 2 },
      ],
      assignments: [
        { turn_id: "t1", speaker_id: "speaker-a" },
        { turn_id: "t2", speaker_id: "speaker-b" },
      ],
    });
    vi.spyOn(api, "getSpeakerReview").mockResolvedValue({
      reviewId: "review-synthetic",
      revisionId: "revision-synthetic",
      status: "complete",
      labelsBySpeakerId: { "speaker-a": "Synthetic Person A", "speaker-b": "Synthetic Person B" },
      items: [
        { speakerId: "speaker-a", currentLabel: "Synthetic Person A", attributionState: "attributed", disposition: "named", expectedVersion: 1 },
        { speakerId: "speaker-b", currentLabel: "Synthetic Person B", attributionState: "attributed", disposition: "named", expectedVersion: 1 },
      ],
    });
    vi.spyOn(api, "getPlaybackManifest").mockResolvedValue({
      meeting_id: "r-1",
      duration_seconds: 10,
      video_presence: "absent",
      audio_source: { source_id: "audio-1", url: "https://media.example.test/audio.wav", mime_type: "audio/wav" },
      muxed_video_source: null,
      video_sources: [],
    });

    render(<TranscriptView meetingId="r-1" />);

    await waitFor(() => expect(screen.getAllByText("Synthetic Person A", { selector: '[data-testid="transcript-speaker-label"]' })).toHaveLength(1));
    const firstLabels = await screen.findAllByText("Synthetic Person A", { selector: '[data-testid="transcript-speaker-label"]' });
    const secondLabels = screen.getAllByText("Synthetic Person B", { selector: '[data-testid="transcript-speaker-label"]' });
    const unresolvedLabels = screen.getAllByText(t("transcript:legacyUnknownSpeaker"), { selector: '[data-testid="transcript-speaker-label"]' });
    const labels = [...firstLabels, ...secondLabels, ...unresolvedLabels];
    expect(document.querySelector("details")).toBeNull();
    expect(labels).toHaveLength(3);
    labels.forEach((label) => expect(label).toBeVisible());
    expect(firstLabels).toHaveLength(1);
    expect(secondLabels).toHaveLength(1);
    expect(unresolvedLabels).toHaveLength(1);
    const firstColor = firstLabels[0].closest("li")!.style.getPropertyValue("--meeting-speaker");
    const secondColor = secondLabels[0].closest("li")!.style.getPropertyValue("--meeting-speaker");
    expect(firstColor).toMatch(/^var\(--ds-speaker-/);
    expect(secondColor).toMatch(/^var\(--ds-speaker-/);
    expect(secondColor).not.toBe(firstColor);
  });

  it("renders the playback player before the transcript", async () => {
    vi.spyOn(api, "getTranscript").mockResolvedValue(transcript([turn()]));
    vi.spyOn(api, "getPlaybackManifest").mockResolvedValue({
      meeting_id: "r-1",
      duration_seconds: 10,
      video_presence: "absent",
      audio_source: {
        source_id: "audio-1",
        url: "https://media.example.test/audio.wav",
        mime_type: "audio/wav",
      },
      muxed_video_source: null,
      video_sources: [],
    });

    render(<TranscriptView meetingId="r-1" />);

    const player = await screen.findByTestId("playback-audio");
    const transcriptHeading = await screen.findByRole("heading", { name: t("meeting:transcript") });
    expect(
      player.compareDocumentPosition(transcriptHeading) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows the empty-state message when there are no segments", async () => {
    vi.spyOn(api, "getTranscript").mockResolvedValue(transcript([]));

    render(<TranscriptView meetingId="r-1" />);

    await waitFor(() => screen.getByText(t("meeting:emptyTranscript")));
  });

  it("has no back link: the sidebar leads to the library", async () => {
    vi.spyOn(api, "getTranscript").mockResolvedValue(transcript([turn()]));

    render(<TranscriptView meetingId="r-1" />);
    await waitFor(() => screen.getByRole("heading", { name: t("meeting:transcript") }));

    expect(screen.queryByRole("link", { name: t("shell:notFound.backToLibrary") })).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("unauthenticated flow: API error is shown as an alert", async () => {
    vi.spyOn(api, "getTranscript").mockRejectedValue(
      new Error("Not authenticated: token not found")
    );

    render(<TranscriptView meetingId="r-1" />);

    const alert = await waitFor(() => screen.getByRole("alert"));
    expect(alert).toHaveTextContent(t("meeting:transcriptLoadFailed"));
  });
});

// Synthetic fixtures for speaker review.
function review(overrides: Partial<api.SpeakerReview> = {}): api.SpeakerReview {
  return {
    reviewId: "review-1", revisionId: "revision-1", status: "pending",
    labelsBySpeakerId: { "speaker-1": "Speaker 1", "speaker-2": "Known Speaker" },
    items: [
      { speakerId: "speaker-1", currentLabel: "Speaker 1", attributionState: "uncertain", disposition: null, expectedVersion: 1 },
      { speakerId: "speaker-2", currentLabel: "Known Speaker", attributionState: "attributed", disposition: null, expectedVersion: 1 },
    ],
    ...overrides,
  };
}

const speakersName = new RegExp(`^${t("speakerReview:heading")}`);

/** The speakers icon in the player header (its name carries the pending count). */
function speakersIcon() {
  return screen.findByRole("button", { name: speakersName });
}

/** Opens the speakers panel with one click on the header icon. */
async function openReview() {
  fireEvent.click(await speakersIcon());
  return screen.findByRole("complementary", { name: t("speakerReview:heading") });
}

function reviewConflict(): Error {
  return Object.assign(new Error(t("speakerReview:conflict")), { reason: "conflict" });
}

describe("TranscriptView — speaker review", () => {
  const loadReview = () => vi.mocked(api.getSpeakerReview);
  const submit = () => vi.mocked(api.submitSpeakerDisposition);
  const loadTranscript = () => vi.spyOn(api, "getTranscript").mockResolvedValue(transcript([turn()]));

  beforeEach(() => {
    let counter = 0;
    vi.mocked(api.newIdempotencyKey).mockImplementation(() => `key-${++counter}`);
  });

  it("shows each pending speaker with a play icon, an initials avatar and a pencil, and no text action buttons", async () => {
    loadTranscript();
    loadReview().mockResolvedValue(review());
    render(<TranscriptView meetingId="r-1" />);
    const dialog = await openReview();
    expect(await screen.findByRole("heading", { name: t("transcript:numberedSpeaker", { number: "1" }) })).toBeDefined();
    expect(screen.getByText(t("speakerReview:pending"))).toBeInTheDocument();
    const [generic, suggested] = within(dialog).getAllByRole("article");
    expect(within(generic).getByText("H1")).toBeInTheDocument();
    expect(within(generic).getByText(t("speakerReview:pendingState"))).toBeInTheDocument();
    expect(within(suggested).getByText("K")).toBeInTheDocument();
    // Only a pending speaker shows its state; a suggested one has the accept chip and keeps the state for screen readers.
    expect(within(suggested).getByText(t("speakerReview:suggestedState"))).toHaveClass("meeting-sr-only");
    for (const label of [t("transcript:numberedSpeaker", { number: "1" }), "Known Speaker"]) {
      expect(screen.getByRole("button", { name: t("speakerReview:listenTo", { label }) })).toBeDefined();
      expect(screen.getByRole("button", { name: t("speakerReview:editName", { label }) })).toBeEnabled();
    }
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    for (const name of ["Guardar", "Confirmar", "Corregir", "Escuchar"]) {
      expect(within(dialog).queryByRole("button", { name: new RegExp(`^${name}$`) })).not.toBeInTheDocument();
    }
  });

  it("plays the speaker's longest stretch on the original recording", async () => {
    vi.mocked(api.getTranscript).mockResolvedValue({
      ...transcript([]),
      presentation: "words",
      turns: [
        { ...turn({ id: "w1", sequence: 1, startMs: 0, endMs: 1000 }), speakerId: "speaker-1", speakerLabel: "Speaker 1", wordCount: 2, hasAmbiguous: false },
        { ...turn({ id: "w2", sequence: 2, startMs: 1000, endMs: 2000 }), speakerId: "speaker-2", speakerLabel: "Known Speaker", wordCount: 2, hasAmbiguous: false },
        { ...turn({ id: "w3", sequence: 3, startMs: 2000, endMs: 9000 }), speakerId: "speaker-1", speakerLabel: "Speaker 1", wordCount: 9, hasAmbiguous: false },
      ],
    });
    vi.mocked(api.getPlaybackManifest).mockResolvedValue(playback);
    loadReview().mockResolvedValue(review());
    const play = vi.spyOn(PlaybackController.prototype, "playInterval").mockResolvedValue();
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    const button = await screen.findByRole("button", { name: t("speakerReview:listenTo", { label: t("transcript:numberedSpeaker", { number: "1" }) }) });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(play).toHaveBeenCalledWith(2000, 9000));
    // Speaker 2 only has one second of speech: still playable, with a warning.
    expect(screen.getByRole("button", { name: t("speakerReview:listenTo", { label: "Known Speaker" }) })).toBeEnabled();
    expect(screen.getByText(t("speakerReview:shortInterval"))).toBeVisible();
  });

  it("disables listening and explains why when the speaker has no usable stretch", async () => {
    loadTranscript();
    vi.mocked(api.getPlaybackManifest).mockResolvedValue(playback);
    vi.mocked(api.getDiarization).mockResolvedValue({ speakers: [], assignments: [{ turn_id: "turn-1", speaker_id: "speaker-2" }] });
    loadReview().mockResolvedValue(review());
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByTestId("playback-audio");
    await openReview();
    expect(await screen.findByRole("button", { name: t("speakerReview:listenTo", { label: t("transcript:numberedSpeaker", { number: "1" }) }) })).toBeDisabled();
    expect(screen.getByText(t("speakerReview:noInterval"))).toBeVisible();
  });

  /** Types a new name into the speaker's inline editor and commits it with Enter. */
  async function typeName(label: string, value: string) {
    fireEvent.click(await screen.findByRole("button", { name: t("speakerReview:editName", { label }) }));
    const input = screen.getByRole("textbox", { name: t("speakerReview:nameFor", { label }) });
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: "Enter" });
  }

  it.each([
    ["names a generic speaker as named", "speaker-1", t("transcript:numberedSpeaker", { number: "1" }), "named"],
    ["renames a speaker that already had a name as corrected", "speaker-2", "Known Speaker", "corrected"],
  ] as const)("%s, with version and idempotency key", async (_title, speakerId, label, disposition) => {
    loadTranscript(); loadReview().mockResolvedValue(review());
    const update = submit().mockResolvedValue(review());
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    await typeName(label, "  Ana  ");
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update).toHaveBeenCalledWith("r-1", "revision-1", speakerId, {
      disposition, expectedVersion: 1, idempotencyKey: "key-1", label: "Ana",
    });
  });

  it("keeps a suggested name as final with one tap, using the confirmed disposition", async () => {
    loadTranscript(); loadReview().mockResolvedValue(review());
    const update = submit().mockResolvedValue(review({ items: [review().items[0], { ...review().items[1], disposition: "confirmed" }] }));
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    fireEvent.click(await screen.findByRole("button", { name: t("speakerReview:acceptSuggestion", { name: "Known Speaker" }) }));
    await waitFor(() => expect(update).toHaveBeenCalledWith("r-1", "revision-1", "speaker-2", {
      disposition: "confirmed", expectedVersion: 1, idempotencyKey: "key-1",
    }));
    await waitFor(() => expect(screen.queryByRole("button", { name: t("speakerReview:acceptSuggestion", { name: "Known Speaker" }) })).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "Known Speaker" })).toBeDefined();
    expect(screen.getByRole("heading", { name: t("transcript:numberedSpeaker", { number: "1" }) })).toBeDefined();
  });

  it("leaves every pending generic speaker unnamed with the confirmed disposition and clears the pending dot", async () => {
    loadTranscript();
    const base = review({
      labelsBySpeakerId: { "speaker-1": "Speaker 1", "speaker-2": "Speaker 2" },
      items: [
        { ...review().items[0] },
        { ...review().items[1], currentLabel: "Speaker 2" },
        { ...review().items[0], speakerId: "speaker-3", currentLabel: "Speaker 3", disposition: "named" },
      ],
    });
    loadReview().mockResolvedValue(base);
    const update = submit()
      .mockResolvedValueOnce({ ...base, items: [{ ...base.items[0], disposition: "confirmed", expectedVersion: 2 }, base.items[1], base.items[2]] })
      .mockResolvedValueOnce({ ...base, status: "complete", items: [
        { ...base.items[0], disposition: "confirmed", expectedVersion: 2 }, { ...base.items[1], disposition: "confirmed", expectedVersion: 2 }, base.items[2],
      ] });
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    expect(screen.getByRole("button", { name: t("meeting:speakersButtonPending", { count: 2 }) })).toHaveClass("ui-icon-button--alert");
    fireEvent.click(await screen.findByRole("button", { name: t("speakerReview:leaveUnnamed") }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls.map(call => [call[2], call[3].disposition, call[3].label])).toEqual([
      ["speaker-1", "confirmed", undefined], ["speaker-2", "confirmed", undefined],
    ]);
    await waitFor(() => expect(screen.getByRole("button", { name: t("meeting:speakersButton") })).not.toHaveClass("ui-icon-button--alert"));
    expect(screen.getByText(t("speakerReview:complete"))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t("speakerReview:leaveUnnamed") })).not.toBeInTheDocument();
    expect(screen.getAllByText(t("speakerReview:unnamedState"))).toHaveLength(2);
    for (const state of screen.getAllByText(t("speakerReview:unnamedState"))) expect(state).toHaveClass("meeting-sr-only");
    // The generic labels stay as the names.
    expect(screen.getByRole("heading", { name: t("transcript:numberedSpeaker", { number: "1" }) })).toBeDefined();
  });

  it("shows the chosen name on every turn of that speaker after saving", async () => {
    vi.mocked(api.getTranscript).mockResolvedValue({
      ...transcript([]),
      presentation: "words",
      turns: [
        { ...turn({ id: "w1", sequence: 1, startMs: 0, endMs: 1000 }), speakerId: "speaker-1", speakerLabel: "Speaker 1", wordCount: 2, hasAmbiguous: false },
        { ...turn({ id: "w2", sequence: 2, startMs: 1000, endMs: 2000 }), speakerId: "speaker-2", speakerLabel: "Known Speaker", wordCount: 2, hasAmbiguous: false },
        { ...turn({ id: "w3", sequence: 3, startMs: 2000, endMs: 3000 }), speakerId: "speaker-1", speakerLabel: "Speaker 1", wordCount: 2, hasAmbiguous: false },
      ],
    });
    loadReview().mockResolvedValue(review());
    submit().mockResolvedValue(review({
      labelsBySpeakerId: { "speaker-1": "Ana", "speaker-2": "Known Speaker" },
      items: [{ ...review().items[0], currentLabel: "Ana", disposition: "named", expectedVersion: 2 }, review().items[1]],
    }));
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    await typeName(t("transcript:numberedSpeaker", { number: "1" }), "Ana");
    const panel = screen.getByRole("region", { name: t("meeting:transcript") });
    await waitFor(() => expect(within(panel).getAllByText("Ana", { selector: '[data-testid="transcript-speaker-label"]' })).toHaveLength(2));
    expect(within(panel).getAllByText("Known Speaker", { selector: '[data-testid="transcript-speaker-label"]' })).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Ana" })).toBeDefined();
    expect(within(screen.getByRole("heading", { name: "Ana" }).closest("article") as HTMLElement).getByText("A")).toBeInTheDocument();
    // The assigned state is no longer a visible label: it stays only for assistive technology.
    expect(screen.getByText(t("speakerReview:namedState"))).toHaveClass("meeting-sr-only");
  });

  it("asks for the summary again after a name is saved and shows the text with the new name", async () => {
    loadTranscript(); loadReview().mockResolvedValue(review());
    const stored = {
      summaryId: "s-1", meetingId: "r-1", templateId: "tpl", templateName: "General", templateVersion: 1,
      keyPoints: [], reviewState: "draft" as const, generation: 1,
      createdAt: "2026-11-14T12:00:00Z", updatedAt: "2026-11-14T12:00:00Z",
    };
    const loadSummary = vi.mocked(api.getMeetingSummary);
    loadSummary.mockResolvedValue({ ...stored, topic: "Talk led by Hablante 1" }); // spanish-sample-data
    vi.mocked(api.getLatestSummaryRequest).mockResolvedValue({ eventId: "e-1", generation: 1, status: "succeeded" } as Awaited<ReturnType<typeof api.getLatestSummaryRequest>>);
    submit().mockResolvedValue(review({
      labelsBySpeakerId: { "speaker-1": "Ana", "speaker-2": "Known Speaker" },
      items: [{ ...review().items[0], currentLabel: "Ana", disposition: "named", expectedVersion: 2 }, review().items[1]],
    }));
    render(<TranscriptView meetingId="r-1" />);
    expect(await screen.findByText("Talk led by Hablante 1")).toBeVisible(); // spanish-sample-data
    const before = loadSummary.mock.calls.length;
    loadSummary.mockResolvedValue({ ...stored, topic: "Talk led by Ana" });
    await openReview();
    await typeName(t("transcript:numberedSpeaker", { number: "1" }), "Ana");
    expect(await screen.findByText("Talk led by Ana")).toBeVisible();
    expect(loadSummary.mock.calls.length).toBe(before + 1);
    expect(screen.queryByText("Talk led by Hablante 1")).not.toBeInTheDocument(); // spanish-sample-data
  });

  it("reuses the idempotency key when the same name is retried after a failure", async () => {
    loadTranscript(); loadReview().mockResolvedValue(review());
    const update = submit().mockRejectedValueOnce(new Error("Error 503")).mockResolvedValue(review());
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    await typeName(t("transcript:numberedSpeaker", { number: "1" }), "Ana");
    // The error shows next to the input, which stays open with the typed name.
    expect(await screen.findByText(t("speakerReview:saveFailed"), { selector: "p" })).toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: t("speakerReview:nameFor", { label: t("transcript:numberedSpeaker", { number: "1" }) }) });
    expect(input).toHaveValue("Ana");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[0][3].idempotencyKey).toBe("key-1");
    expect(update.mock.calls[1][3].idempotencyKey).toBe("key-1");

    fireEvent.click(screen.getByRole("button", { name: t("speakerReview:acceptSuggestion", { name: "Known Speaker" }) }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(3));
    expect(update.mock.calls[2][3].idempotencyKey).toBe("key-2");
  });

  it("explains a stale review next to the input and uses a new key for the next action", async () => {
    loadTranscript(); loadReview().mockResolvedValue(review());
    const update = submit().mockRejectedValueOnce(reviewConflict()).mockResolvedValue(review());
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    await typeName(t("transcript:numberedSpeaker", { number: "1" }), "Ana");
    expect((await screen.findByText(t("speakerReview:conflict"), { selector: "p" })).textContent).toBe(t("speakerReview:conflict"));
    fireEvent.keyDown(screen.getByRole("textbox", { name: t("speakerReview:nameFor", { label: t("transcript:numberedSpeaker", { number: "1" }) }) }), { key: "Enter" });
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls[1][3].idempotencyKey).toBe("key-2");
  });

  it("reports a failed one-tap action in the dialog alert", async () => {
    loadTranscript(); loadReview().mockResolvedValue(review());
    submit().mockRejectedValueOnce(new Error("Error 503"));
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    fireEvent.click(await screen.findByRole("button", { name: t("speakerReview:acceptSuggestion", { name: "Known Speaker" }) }));
    expect(await screen.findByRole("alert")).toHaveTextContent(t("speakerReview:saveFailed"));
  });

  it("saves two names edited back to back in order, so the last snapshot keeps both", async () => {
    loadTranscript(); loadReview().mockResolvedValue(review());
    const first = review({ items: [{ ...review().items[0], disposition: "named", expectedVersion: 2 }, review().items[1]],
      labelsBySpeakerId: { "speaker-1": "Ana", "speaker-2": "Known Speaker" } });
    const both = review({ status: "complete", items: [first.items[0], { ...review().items[1], disposition: "corrected", expectedVersion: 2 }],
      labelsBySpeakerId: { "speaker-1": "Ana", "speaker-2": "Bruno" } });
    let releaseFirst: (value: api.SpeakerReview) => void = () => {};
    const update = submit()
      .mockImplementationOnce(() => new Promise<api.SpeakerReview>(resolve => { releaseFirst = resolve; }))
      .mockResolvedValueOnce(both);
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    await typeName(t("transcript:numberedSpeaker", { number: "1" }), "Ana");
    await typeName("Known Speaker", "Bruno");
    expect(update).toHaveBeenCalledTimes(1);
    await act(async () => releaseFirst(first));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Bruno" })).toBeDefined());
    expect(screen.getByRole("heading", { name: "Ana" })).toBeDefined();
    expect(screen.getByText(t("speakerReview:complete"))).toBeInTheDocument();
  });

  it("asks for the review again after remounting", async () => {
    loadTranscript();
    const load = loadReview().mockResolvedValue(review());
    const view = render(<TranscriptView meetingId="r-1" />);
    await openReview();
    expect(await screen.findByRole("heading", { name: t("transcript:numberedSpeaker", { number: "1" }) })).toBeDefined();
    view.unmount();
    loadTranscript();
    render(<TranscriptView meetingId="r-1" />);
    // The panel was left open, so the new visit shows it again without a click.
    expect(await screen.findByRole("heading", { name: t("transcript:numberedSpeaker", { number: "1" }) })).toBeDefined();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("exposes review actions as keyboard-operable native buttons in play, pencil order", async () => {
    loadTranscript(); loadReview().mockResolvedValue(review());
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    await screen.findByRole("button", { name: t("speakerReview:editName", { label: t("transcript:numberedSpeaker", { number: "1" }) }) });
    const article = screen.getByRole("heading", { name: t("transcript:numberedSpeaker", { number: "1" }) }).closest("article");
    const buttons = within(article as HTMLElement).getAllByRole("button");
    expect(buttons.map(button => button.getAttribute("aria-label"))).toEqual([t("speakerReview:listenTo", { label: t("transcript:numberedSpeaker", { number: "1" }) }), t("speakerReview:editName", { label: t("transcript:numberedSpeaker", { number: "1" }) })]);
    for (const button of buttons) expect(button.tagName).toBe("BUTTON");
  });
});

const playback: api.PlaybackManifest = {
  meeting_id: "r-1", duration_seconds: 180, video_presence: "absent",
  audio_source: { source_id: "audio-1", url: "http://localhost/synthetic.wav", mime_type: "audio/wav" },
  muxed_video_source: null, video_sources: [],
};

function attributedTranscript(): MeetingTranscript {
  return {
    ...transcript([]),
    presentation: "words",
    segments: [{ id: "legacy", text: "Legacy segment must not be shown", startMs: 0, endMs: 90000, sequence: 1 }],
    turns: [
      { ...turn({ id: "word-turn-1", sequence: 1, text: "Synthetic attributed turn", startMs: 65432, endMs: 68000 }),
        speakerId: "speaker-a", speakerLabel: "Speaker A", wordCount: 3, hasAmbiguous: false },
      { ...turn({ id: "word-turn-2", sequence: 2, text: "Synthetic uncertain turn", startMs: 68000, endMs: 70000 }),
        speakerId: null, speakerLabel: null, wordCount: 3, hasAmbiguous: true },
      { ...turn({ id: "word-turn-3", sequence: 3, text: "Synthetic returning turn", startMs: 70000, endMs: 72000 }),
        speakerId: "speaker-a", speakerLabel: "Speaker A", wordCount: 3, hasAmbiguous: false },
    ],
  };
}

describe("TranscriptView — attributed word turns", () => {
  beforeEach(() => {
    vi.mocked(api.getTranscript).mockResolvedValue(attributedTranscript());
    vi.mocked(api.getPlaybackManifest).mockResolvedValue(playback);
  });

  it("shows backend speaker labels, null attribution, ambiguity and exact timestamp seeks", async () => {
    const seek = vi.spyOn(PlaybackController.prototype, "seekTo");
    render(<TranscriptView meetingId="r-1" />);
    const panel = await screen.findByRole("region", { name: t("meeting:transcript") });
    const button = await within(panel).findByRole("button", { name: t("transcript:playAt", { time: "1:05" }) });
    await screen.findByTestId("playback-audio");
    expect(within(panel).getAllByText("Speaker A")).toHaveLength(2);
    expect(within(panel).getByText(t("transcript:unknownSpeaker"))).toBeVisible();
    expect(within(panel).getAllByLabelText(t("transcript:ambiguous"))).toHaveLength(1);
    expect(within(panel).getByRole("button", { name: t("transcript:playAt", { time: "1:08" }) }))
      .toHaveAccessibleDescription(new RegExp(t("transcript:ambiguous")));
    expect(within(panel).getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByText("Legacy segment must not be shown")).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(seek).toHaveBeenCalledWith(65432);
    expect(screen.getByTestId("playback-audio")).toHaveProperty("currentTime", 65.432);
  });

  it("highlights and follows the visible word turn using the actual media clock, including seeks and gaps", async () => {
    render(<TranscriptView meetingId="r-1" />);
    const audio = await screen.findByTestId("playback-audio") as HTMLAudioElement;
    const panel = screen.getByRole("region", { name: t("meeting:transcript") });
    const rows = within(panel).getAllByRole("listitem");
    const scroll = vi.fn();
    Object.defineProperty(rows[1], "scrollIntoView", { value: scroll });
    audio.currentTime = 68.25;
    fireEvent.timeUpdate(audio);
    expect(rows[1]).toHaveAttribute("aria-current", "true");
    expect(rows[1]).toHaveClass("meeting-turn--active");
    expect(rows[0]).not.toHaveAttribute("aria-current");
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
    fireEvent.timeUpdate(audio);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(audio.currentTime).toBe(68.25);
    audio.currentTime = 70;
    fireEvent.seeked(audio);
    expect(rows[2]).toHaveAttribute("aria-current", "true");
    expect(rows[1]).not.toHaveAttribute("aria-current");
    audio.currentTime = 72;
    fireEvent.timeUpdate(audio);
    rows.forEach((row) => expect(row).not.toHaveAttribute("aria-current"));
  });
});

describe("TranscriptView — who said a paragraph", () => {
  function wordTranscript(secondSpeaker: string, corrected = false): MeetingTranscript {
    return {
      ...transcript([]),
      presentation: "words",
      segments: [],
      turns: [
        { ...turn({ id: "w-1", sequence: 1, text: "Synthetic opening", startMs: 0, endMs: 2000 }),
          speakerId: "speaker-1", speakerLabel: "Speaker 1", wordCount: 2, hasAmbiguous: false,
          firstWordSequence: 1, lastWordSequence: 2, corrected: false },
        { ...turn({ id: "w-2", sequence: 2, text: "Synthetic misheard reply", startMs: 2000, endMs: 4000 }),
          speakerId: secondSpeaker, speakerLabel: null, wordCount: 3, hasAmbiguous: false,
          firstWordSequence: 3, lastWordSequence: 5, corrected },
      ],
    };
  }
  // Review items arrive in no particular order; the choice lists speakers by their number.
  const named = () => review({
    labelsBySpeakerId: { "speaker-1": "Synthetic Person A", "speaker-2": "Synthetic Person B" },
    items: review().items.map((item) => ({ ...item, disposition: "named" as const })).reverse(),
  });

  beforeEach(() => {
    vi.mocked(api.getTranscript).mockResolvedValue(wordTranscript("speaker-2"));
    vi.mocked(api.getSpeakerReview).mockResolvedValue(named());
    vi.mocked(api.getDiarization).mockResolvedValue({
      speakers: [{ id: "speaker-1", label: "Speaker 1", sequence: 1 }, { id: "speaker-2", label: "Speaker 2", sequence: 2 }],
      assignments: [],
    } as unknown as api.MeetingDiarization);
  });

  /** Opens the picker of the paragraph at ``index`` (0-based). */
  async function openPicker(index: number) {
    const triggers = await screen.findAllByRole("button", { name: t("transcript:changeSpeaker") });
    fireEvent.click(triggers[index]);
    return screen.findByRole("dialog", { name: t("transcript:whoSaidThis") });
  }

  it("moves a paragraph to another speaker of the meeting and shows it corrected", async () => {
    vi.mocked(api.reassignParagraphSpeaker).mockResolvedValue({ speakerId: "speaker-1", createdSpeaker: false });
    render(<TranscriptView meetingId="r-1" />);
    const panel = await openPicker(1);
    expect(within(panel).getByRole("button", { name: "Synthetic Person B" })).toHaveAttribute("aria-pressed", "true");
    expect(within(panel).getAllByRole("listitem").map((option) => option.textContent))
      .toEqual(["Synthetic Person A", "Synthetic Person B"]);

    vi.mocked(api.getTranscript).mockResolvedValue(wordTranscript("speaker-1", true));
    fireEvent.click(within(panel).getByRole("button", { name: "Synthetic Person A" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(api.reassignParagraphSpeaker).toHaveBeenCalledWith(
      "r-1", "revision-1", { first: 3, last: 5 }, { speakerId: "speaker-1" },
    );
    const labels = screen.getAllByTestId("transcript-speaker-label").map((label) => label.textContent);
    expect(labels).toEqual(["Synthetic Person A", "Synthetic Person A"]);
    expect(screen.getByText(t("transcript:corrected"))).toBeVisible();
  });

  it("gives a paragraph to someone new by name, and asks for the name first", async () => {
    vi.mocked(api.reassignParagraphSpeaker).mockResolvedValue({ speakerId: "speaker-3", createdSpeaker: true });
    render(<TranscriptView meetingId="r-1" />);
    const panel = await openPicker(1);
    const field = within(panel).getByLabelText(t("transcript:otherPerson"));

    fireEvent.click(within(panel).getByRole("button", { name: t("transcript:assignSpeaker") }));
    expect(await within(panel).findByText(t("transcript:speakerNameRequired"))).toBeVisible();
    expect(api.reassignParagraphSpeaker).not.toHaveBeenCalled();

    fireEvent.change(field, { target: { value: "  Synthetic Person C " } });
    fireEvent.click(within(panel).getByRole("button", { name: t("transcript:assignSpeaker") }));
    await waitFor(() => expect(api.reassignParagraphSpeaker).toHaveBeenCalledWith(
      "r-1", "revision-1", { first: 3, last: 5 }, { newSpeakerLabel: "Synthetic Person C" },
    ));
    await waitFor(() => expect(api.getSpeakerReview).toHaveBeenCalledTimes(2));
  });

  it("keeps the choice open with a message when the speakers changed meanwhile", async () => {
    vi.mocked(api.reassignParagraphSpeaker).mockRejectedValue(new api.SpeakerReviewRequestError("conflict"));
    render(<TranscriptView meetingId="r-1" />);
    const panel = await openPicker(1);

    fireEvent.click(within(panel).getByRole("button", { name: "Synthetic Person A" }));

    expect(await within(panel).findByRole("alert")).toHaveTextContent(t("speakerReview:conflict"));
    expect(screen.getAllByTestId("transcript-speaker-label").map((label) => label.textContent))
      .toEqual(["Synthetic Person A", "Synthetic Person B"]);
  });

  it("offers no paragraph change on transcripts without word timing", async () => {
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn({ id: "segment-1", text: "Synthetic segment" })]));
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByText("Synthetic segment");
    expect(screen.queryByRole("button", { name: t("transcript:changeSpeaker") })).not.toBeInTheDocument();
  });
});

function processingCard(): HTMLElement {
  return document.querySelector(".meeting-processing") as HTMLElement;
}

/** The status in the toolbar's meta line; absent once the meeting is ready («Lista» is never shown). */
function headerBadge(): HTMLElement {
  return document.querySelector(".meeting-header .meeting-status") as HTMLElement;
}

describe("TranscriptView — processing polling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "queued" });
    vi.mocked(api.getTranscript).mockRejectedValue(new Error("Error 404"));
    vi.mocked(api.getDiarization).mockRejectedValue(new Error("Error 404"));
    vi.mocked(api.getSpeakerReview).mockRejectedValue(new Error("Error 404"));
  });

  async function open() {
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<TranscriptView meetingId="r-1" />); });
    return view;
  }

  async function advance(ms = 5000) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  it("polls every five seconds from queued through transcription and identification to completion", async () => {
    await open();
    expect(within(document.querySelector(".meeting-processing") as HTMLElement).getByText(t("processing:queued"))).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await advance(4999);
    expect(api.getMeeting).toHaveBeenCalledTimes(1);
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "transcribing" });
    await advance(1);
    expect(api.getMeeting).toHaveBeenCalledTimes(2);
    expect(within(document.querySelector(".meeting-processing") as HTMLElement).getByText(t("processing:transcribing"))).toBeVisible();
    vi.mocked(api.getTranscript).mockResolvedValue({ ...transcript([turn()]), presentation: "segments" });
    await advance();
    expect(within(processingCard()).getByText(t("processing:identifying"))).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "completed" });
    vi.mocked(api.getDiarization).mockResolvedValue({ speakers: [], assignments: [] });
    vi.mocked(api.getTranscript).mockResolvedValue(attributedTranscript());
    await advance();
    expect(screen.getByText("Synthetic attributed turn")).toBeVisible();
    // Speakers are done; the automatic summary request is expected next, so the header is not ready yet.
    expect(headerBadge()).toHaveTextContent(t("processing:summarizing"));
    expect(screen.queryByText(t("meeting:ready"))).not.toBeInTheDocument();
    // The summary stage keeps only the stepper in the card: no headline, bar, figures or hint.
    const summaryCard = document.querySelector(".meeting-processing") as HTMLElement;
    expect(summaryCard.querySelector("[aria-current='step']")).toHaveTextContent(t("processing:steps.summary"));
    expect(within(summaryCard).queryByRole("status")).not.toBeInTheDocument();
    expect(within(summaryCard).queryByRole("progressbar")).not.toBeInTheDocument();
    const calls = vi.mocked(api.getMeeting).mock.calls.length;
    await advance(10000);
    // No summary request appeared: the card briefly confirms completion, then goes away.
    expect(within(document.querySelector(".meeting-processing") as HTMLElement).getByRole("status"))
      .toHaveTextContent(t("processing:completed"));
    expect(headerBadge()).toBeNull();
    await advance(20000);
    expect(document.querySelector(".meeting-processing")).not.toBeInTheDocument();
    expect(api.getMeeting).toHaveBeenCalledTimes(calls);
    await advance(20000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops while hidden and resumes immediately when visible, without polling after unmount", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const view = await open();
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    await advance(20000);
    expect(api.getMeeting).toHaveBeenCalledTimes(1);
    expect(api.getTranscript).toHaveBeenCalledTimes(1);
    expect(api.getDiarization).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    hidden.mockReturnValue(false);
    await act(async () => { fireEvent(document, new Event("visibilitychange")); });
    expect(api.getMeeting).toHaveBeenCalledTimes(2);
    await advance();
    expect(api.getMeeting).toHaveBeenCalledTimes(3);
    view.unmount();
    await advance(10000);
    expect(api.getMeeting).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not start hidden and clears a pending poll if an in-flight request ends while hidden", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await open();
    await advance(10000);
    expect(api.getMeeting).not.toHaveBeenCalled();
    let finish!: (state: api.MeetingState) => void;
    vi.mocked(api.getMeeting).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    hidden.mockReturnValue(false);
    await act(async () => { fireEvent(document, new Event("visibilitychange")); });
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    await act(async () => { finish({ meetingId: "r-1", processState: "transcribing" }); });
    await advance(15000);
    expect(api.getMeeting).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops on failure even without diarization and never invents a retry action", async () => {
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "failed", failureCause: "engine_failure" });
    await open();
    expect(screen.getByText(new RegExp(processingFailureText("engine_failure")))).toBeVisible();
    expect(screen.queryByRole("button", { name: t("summary:retry") })).not.toBeInTheDocument();
    await advance(20000);
    expect(api.getMeeting).toHaveBeenCalledTimes(1);
    fireEvent(document, new Event("visibilitychange"));
    expect(api.getMeeting).toHaveBeenCalledTimes(1);
  });

  it("lets the owner retry an interrupted meeting and follows the new run", async () => {
    vi.mocked(api.getMeeting).mockResolvedValueOnce({
      meetingId: "r-1", processState: "failed", failureCause: "processing_interrupted",
    });
    vi.mocked(api.regenerateTranscription).mockResolvedValue(undefined);
    await open();
    expect(screen.getByText(new RegExp(processingFailureText("processing_interrupted")))).toBeVisible();
    await advance(20000);
    expect(api.getMeeting).toHaveBeenCalledTimes(1); // polling had stopped at the failure

    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "transcribing" });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: t("processing:retry") })); });
    await advance(100);

    expect(api.regenerateTranscription).toHaveBeenCalledWith("r-1");
    expect(vi.mocked(api.getMeeting).mock.calls.length).toBeGreaterThan(1);
    expect(screen.queryByRole("button", { name: t("processing:retry") })).not.toBeInTheDocument();
  });

  it("explains a recording without speech, offers no retry and shows no transcript placeholder", async () => {
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "failed", failureCause: "no_speech_detected" });
    await open();
    expect(screen.getByText(t("processing:noSpeechTitle"))).toBeVisible();
    expect(screen.getByText(t("processing:noSpeechBody"))).toBeVisible();
    expect(screen.queryByText(processingFailureText("engine_failure"))).not.toBeInTheDocument();
    expect(screen.queryByText(t("processing:transcriptPending"))).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /reintentar/i })).not.toBeInTheDocument();
    await advance(20000);
    expect(api.getMeeting).toHaveBeenCalledTimes(1);
  });

  it("keeps polling completed with missing speakers and reloads word turns after the revision arrives", async () => {
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "completed" });
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    await open();
    expect(within(processingCard()).getByText(t("processing:identifying"))).toBeVisible();
    expect(headerBadge()).toHaveTextContent(t("processing:identifying"));
    expect(screen.queryByText(t("meeting:ready"))).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await advance(4999);
    expect(api.getDiarization).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(api.getDiarization).toHaveBeenCalledTimes(2);
    expect(within(processingCard()).getByText(t("processing:identifying"))).toBeVisible();

    vi.mocked(api.getDiarization).mockResolvedValue({ speakers: [], assignments: [] });
    vi.mocked(api.getTranscript).mockResolvedValue(attributedTranscript());
    await advance();
    expect(api.getTranscript).toHaveBeenCalledTimes(3);
    expect(vi.mocked(api.getTranscript).mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      vi.mocked(api.getDiarization).mock.invocationCallOrder.at(-1)!,
    );
    expect(screen.getByText("Synthetic attributed turn")).toBeVisible();
    expect(screen.queryByText(t("processing:identifying"))).not.toBeInTheDocument();
    await advance(20000);
    expect(api.getMeeting).toHaveBeenCalledTimes(3);
    expect(api.getDiarization).toHaveBeenCalledTimes(3);
    // The summary wait and the success state end on their own timers.
    await advance(20000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("follows the automatic summary after speakers, then confirms completion and hides the card", async () => {
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "completed" });
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    vi.mocked(api.getLatestSummaryRequest).mockResolvedValue(null);
    vi.mocked(api.getMeetingSummary).mockResolvedValue(null);
    await open();
    const card = () => document.querySelector(".meeting-processing") as HTMLElement | null;
    expect(within(card()!).getByRole("status")).toHaveTextContent(t("processing:identifying"));
    // Transcription is completed, yet the header follows the stage still running.
    expect(headerBadge()).toHaveTextContent(t("processing:identifying"));
    vi.mocked(api.getDiarization).mockResolvedValue({ speakers: [], assignments: [] });
    vi.mocked(api.getLatestSummaryRequest).mockResolvedValue({ eventId: "e-1", generation: 1, status: "pending" });
    await advance();
    expect(headerBadge()).toHaveTextContent(t("processing:summarizing"));
    expect(screen.queryByText(t("meeting:ready"))).not.toBeInTheDocument();
    expect(card()!.querySelector("[aria-current='step']")).toHaveTextContent(t("processing:steps.summary"));
    // The progress moved out of the card into the summary section.
    expect(within(card()!).queryByRole("progressbar")).not.toBeInTheDocument();
    expect(within(card()!).queryByText(t("processing:leaveHint"))).not.toBeInTheDocument();
    const summarySection = screen.getByRole("region", { name: t("summary:tab") });
    expect(within(summarySection).getByRole("progressbar", { name: t("processing:summarizing") })).toBeInTheDocument();
    expect(within(summarySection).getByText(t("processing:leaveHint"))).toBeVisible();
    // A running summary keeps the card past the short wait for the automatic request.
    vi.mocked(api.getLatestSummaryRequest).mockResolvedValue({ eventId: "e-1", generation: 1, status: "running" });
    await advance(15000);
    expect(card()!.querySelector("[aria-current='step']")).toHaveTextContent(t("processing:steps.summary"));
    expect(headerBadge()).toHaveTextContent(t("processing:summarizing"));
    vi.mocked(api.getMeetingSummary).mockResolvedValue({
      summaryId: "s-1", meetingId: "r-1", templateId: "t", templateName: "General", templateVersion: 1,
      topic: "Synthetic topic", keyPoints: [], reviewState: "draft", generation: 1,
      createdAt: "2026-11-14T12:00:00Z", updatedAt: "2026-11-14T12:00:00Z",
    });
    vi.mocked(api.getLatestSummaryRequest).mockResolvedValue({ eventId: "e-1", generation: 1, status: "succeeded" });
    await advance();
    expect(within(card()!).getByRole("status")).toHaveTextContent(t("processing:completed"));
    expect(headerBadge()).toBeNull();
    await advance(3000);
    expect(card()).toBeNull();
    expect(headerBadge()).toBeNull();
    // Final state: no poll of the meeting, speakers or summary request keeps running.
    const settledCalls = vi.mocked(api.getLatestSummaryRequest).mock.calls.length;
    await advance(30000);
    expect(api.getLatestSummaryRequest).toHaveBeenCalledTimes(settledCalls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops speaker polling at fifteen minutes and explains the wait limit", async () => {
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "completed" });
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    await open();
    await advance(15 * 60 * 1000 - 1);
    expect(within(processingCard()).getByText(t("processing:identifying"))).toBeVisible();
    expect(api.getDiarization).toHaveBeenCalledTimes(180);
    await advance(1);
    expect(screen.getByText(t("processing:speakerWaitExpired"))).toBeVisible();
    expect(processingCard()).not.toHaveTextContent(t("processing:identifying"));
    expect(vi.getTimerCount()).toBe(0);
    await advance(20000);
    await act(async () => { fireEvent(document, new Event("visibilitychange")); });
    expect(api.getMeeting).toHaveBeenCalledTimes(180);
    expect(api.getTranscript).toHaveBeenCalledTimes(180);
    expect(api.getDiarization).toHaveBeenCalledTimes(180);
  });

  it("does not query hidden while waiting for speakers and includes hidden time in the limit", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "completed" });
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    await open();
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    await advance(20000);
    expect(api.getDiarization).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    await act(async () => { fireEvent(document, new Event("visibilitychange")); });
    expect(api.getDiarization).toHaveBeenCalledTimes(2);
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    await advance(15 * 60 * 1000 - 20000);
    expect(screen.getByText(t("processing:speakerWaitExpired"))).toBeInTheDocument();
    hidden.mockReturnValue(false);
    await act(async () => { fireEvent(document, new Event("visibilitychange")); });
    expect(api.getMeeting).toHaveBeenCalledTimes(2);
    expect(api.getTranscript).toHaveBeenCalledTimes(2);
    expect(api.getDiarization).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores a speaker revision that arrives after the wait limit during a slow request", async () => {
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "completed" });
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    await open();
    let finish!: (revision: api.MeetingDiarization) => void;
    vi.mocked(api.getDiarization).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await advance();
    await advance(15 * 60 * 1000 - 5000);
    expect(screen.getByText(t("processing:speakerWaitExpired"))).toBeVisible();
    vi.mocked(api.getTranscript).mockResolvedValue(attributedTranscript());
    await act(async () => { finish({ speakers: [], assignments: [] }); });
    expect(api.getTranscript).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Synthetic attributed turn")).not.toBeInTheDocument();
    await advance(10000);
    expect(api.getDiarization).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the speaker deadline on failure and on unmount", async () => {
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "completed" });
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    const view = await open();
    // Poll timer, speaker deadline and the one-second progress ticker of the processing card.
    expect(vi.getTimerCount()).toBe(3);
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "failed", failureCause: "engine_failure" });
    await advance();
    expect(vi.getTimerCount()).toBe(0);
    await advance(15 * 60 * 1000);
    expect(screen.queryByText(t("processing:speakerWaitExpired"))).not.toBeInTheDocument();
    view.unmount();
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "completed" });
    const next = await open();
    expect(vi.getTimerCount()).toBe(3);
    next.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not mislabel a diarization service error as pending identification", async () => {
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "transcribing" });
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    vi.mocked(api.getDiarization).mockRejectedValue(new Error("Error 503"));
    await open();
    expect(within(document.querySelector(".meeting-processing") as HTMLElement).getByText(t("processing:transcribing"))).toBeVisible();
    expect(screen.getByText(t("processing:diarizationFailed"))).toBeVisible();
    expect(screen.queryByText(t("processing:identifying"))).not.toBeInTheDocument();
  });

  it("does not overlap requests when a slow response outlasts the polling period", async () => {
    let finish!: (state: api.MeetingState) => void;
    vi.mocked(api.getMeeting).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await open();
    await advance(15000);
    await act(async () => { fireEvent(document, new Event("visibilitychange")); });
    expect(api.getMeeting).toHaveBeenCalledTimes(1);
    await act(async () => { finish({ meetingId: "r-1", processState: "queued" }); });
    await advance(4999);
    expect(api.getMeeting).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(api.getMeeting).toHaveBeenCalledTimes(2);
  });

  it("ignores results from a previous meeting when navigating during a request", async () => {
    let finish!: (state: api.MeetingState) => void;
    vi.mocked(api.getMeeting).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const view = await open();
    await act(async () => { view.rerender(<TranscriptView meetingId="new-meeting" />); });
    expect(within(document.querySelector(".meeting-processing") as HTMLElement).getByText(t("processing:queued"))).toBeVisible();
    await act(async () => { finish({ meetingId: "r-1", processState: "failed", failureCause: "engine_failure" }); });
    expect(within(document.querySelector(".meeting-processing") as HTMLElement).getByText(t("processing:queued"))).toBeVisible();
    expect(screen.queryByText(new RegExp(t("processing:failed")))).not.toBeInTheDocument();
  });
});

describe("TranscriptView — Terra composition", () => {
  beforeEach(() => {
    vi.mocked(api.getTranscript).mockResolvedValue(attributedTranscript());
    vi.mocked(api.getPlaybackManifest).mockResolvedValue(playback);
  });

  it("keeps the transcript visible alongside exactly two side tabs without turn editing", async () => {
    render(<TranscriptView meetingId="r-1" />);
    const panel = await screen.findByRole("region", { name: t("meeting:transcript") });
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map(tab => tab.textContent)).toEqual([t("meeting:summaryTab"), t("meeting:chatTab")]);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    expect(panel).toBeVisible();
    const rows = within(panel).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.querySelector(".meeting-timestamp")).toHaveTextContent(/^\d+:\d{2}$/);
      expect(row.querySelector(".meeting-speaker")).not.toBeEmptyDOMElement();
      expect(row.textContent).toContain("Synthetic");
    }
    expect(within(panel).queryByRole("textbox")).not.toBeInTheDocument();
    expect(panel.querySelector("[contenteditable]" )).not.toBeInTheDocument();
    fireEvent.click(tabs[1]);
    const chat = screen.getByRole("tabpanel", { name: t("meeting:chatTab") });
    expect(chat).toHaveTextContent(t("meeting:chatUnavailable"));
    expect(within(chat).queryByRole("textbox")).not.toBeInTheDocument();
    expect(within(chat).queryByRole("button")).not.toBeInTheDocument();
    expect(panel).toBeVisible();
    fireEvent.keyDown(tabs[1], { key: "Home" });
    expect(tabs[0]).toHaveFocus();
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
  });

  it("keeps transcript-following active even when the chat tab is selected", async () => {
    render(<TranscriptView meetingId="r-1" />);
    const audio = await screen.findByTestId("playback-audio") as HTMLAudioElement;
    const rows = within(screen.getByRole("region", { name: t("meeting:transcript") })).getAllByRole("listitem");
    const scroll = vi.fn();
    Object.defineProperty(rows[1], "scrollIntoView", { value: scroll });
    fireEvent.click(screen.getByRole("tab", { name: t("meeting:chatTab") }));
    audio.currentTime = 68.25;
    fireEvent.timeUpdate(audio);
    expect(rows[1]).toHaveAttribute("aria-current", "true");
    expect(rows[1]).toHaveClass("meeting-turn--active");
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("reports unavailable metadata without inventing a title or a date", async () => {
    vi.mocked(api.listMeetings).mockRejectedValueOnce(new Error("Synthetic failure"));
    render(<TranscriptView meetingId="r-1" />);
    expect(await screen.findByText(t("meeting:metadataFailed"))).toBeVisible();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(t("meeting:untitled"));
    expect(document.querySelector("time")).not.toBeInTheDocument();
  });
});

describe("TranscriptView — visual QA refinements", () => {
  beforeEach(() => {
    vi.mocked(api.getTranscript).mockResolvedValue(attributedTranscript());
    vi.mocked(api.getPlaybackManifest).mockResolvedValue(playback);
  });

  it("makes the full two-line turn a native button that seeks and starts playback", async () => {
    const seek = vi.spyOn(PlaybackController.prototype, "seekTo");
    const play = vi.spyOn(PlaybackController.prototype, "resume");
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByTestId("playback-audio");
    const panel = screen.getByRole("region", { name: t("meeting:transcript") });
    const row = within(panel).getAllByRole("listitem")[0];
    const action = within(row).getByRole("button", { name: t("transcript:playAt", { time: "1:05" }) });
    expect(action.tagName).toBe("BUTTON");
    expect(action).toHaveAccessibleDescription("Speaker A Synthetic attributed turn");
    expect(within(row).getAllByRole("button")).toHaveLength(1);
    expect(action.querySelector(".meeting-turn-meta .meeting-timestamp")).toHaveTextContent(/^1:05$/);
    expect(action.querySelector(".meeting-turn-meta .meeting-speaker")).toHaveTextContent("Speaker A");
    expect(action.querySelector(".meeting-turn-text")).toHaveTextContent("Synthetic attributed turn");
    expect(action.textContent).not.toContain(t("transcript:play"));
    action.focus();
    expect(action).toHaveFocus();
    fireEvent.click(within(action).getByText("Synthetic attributed turn"));
    expect(seek).toHaveBeenCalledWith(65432);
    expect(play).toHaveBeenCalledTimes(1);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    const audio = screen.getByTestId("playback-audio") as HTMLAudioElement;
    fireEvent.timeUpdate(audio);
    expect(row).toHaveAttribute("aria-current", "true");
    expect(action).toHaveAttribute("aria-current", "true");
    expect(row).toHaveClass("meeting-turn--active");
    expect(row.style.getPropertyValue("--meeting-speaker")).toBe("var(--ds-speaker-unresolved)");
  });

  it("keeps untimed turns readable but not playable", async () => {
    const data = attributedTranscript();
    const untimed = { ...data, turns: [{ ...data.turns[0], startMs: null }, ...data.turns.slice(1)] };
    vi.mocked(api.getTranscript).mockResolvedValue(untimed as unknown as MeetingTranscript);
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByTestId("playback-audio");
    const panel = screen.getByRole("region", { name: t("meeting:transcript") });
    const row = within(panel).getAllByRole("listitem")[0];
    expect(within(row).getByRole("button")).toBeDisabled();
    expect(within(row).getByText("Synthetic attributed turn")).toBeVisible();
  });

  it.each(["words", "segments"] as const)("localizes only numeric backend labels in %s presentation", async presentation => {
    const data = attributedTranscript();
    data.presentation = presentation;
    data.turns = [{ ...data.turns[0], speakerId: "speaker-4", speakerLabel: "Speaker 4" }];
    data.segments = data.turns.map(({ id, text, startMs, endMs, sequence }) => ({ id, text, startMs, endMs, sequence }));
    vi.mocked(api.getTranscript).mockResolvedValue(data);
    vi.mocked(api.getDiarization).mockResolvedValue({
      speakers: [{ id: "speaker-4", label: "Speaker 4", sequence: 4 }],
      assignments: [{ turn_id: data.turns[0].id, speaker_id: "speaker-4" }],
    });
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByTestId("playback-audio");
    const labels = screen.getAllByTestId("transcript-speaker-label");
    expect(labels).toHaveLength(1);
    labels.forEach(label => expect(label).toHaveTextContent(t("transcript:numberedSpeaker", { number: "4" })));
    expect(data.turns[0].speakerLabel).toBe("Speaker 4");
    const row = within(screen.getByRole("region", { name: t("meeting:transcript") })).getByRole("listitem");
    expect(row.style.getPropertyValue("--meeting-speaker")).toBe("var(--ds-speaker-4)");
  });

  it.each(["named", "corrected"] as const)("preserves an explicitly %s user name even if it matches a default label", async disposition => {
    const data = attributedTranscript();
    data.turns = [{ ...data.turns[0], speakerId: "speaker-1", speakerLabel: "Speaker 4" }];
    vi.mocked(api.getTranscript).mockResolvedValue(data);
    vi.mocked(api.getSpeakerReview).mockResolvedValue(review({
      labelsBySpeakerId: { "speaker-1": "Speaker 4" },
      // A second speaker stays pending so the speakers icon keeps its pending dot.
      items: [{ ...review().items[0], currentLabel: "Speaker 4", disposition }, review().items[1]],
    }));
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    expect(await screen.findByRole("heading", { name: "Speaker 4" })).toBeVisible();
    const labels = screen.getAllByTestId("transcript-speaker-label");
    labels.forEach(label => expect(label).toHaveTextContent("Speaker 4"));
    expect(screen.getByRole("button", { name: t("speakerReview:editName", { label: "Speaker 4" }) })).toBeVisible();
  });

  it.each(["Speaker A", "Speaker4", "Speaker 4 Smith"])("preserves the backend name %s", async label => {
    const data = attributedTranscript();
    data.turns = [{ ...data.turns[0], speakerLabel: label }];
    vi.mocked(api.getTranscript).mockResolvedValue(data);
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByTestId("playback-audio");
    screen.getAllByTestId("transcript-speaker-label").forEach(element => expect(element).toHaveTextContent(label));
  });

  it("shows a completed meeting with no status at all, only its date, and no full-width status block", async () => {
    render(<TranscriptView meetingId="r-1" />);
    const date = await waitFor(() => {
      const time = document.querySelector(".meeting-header .meeting-details time");
      expect(time).toHaveAttribute("datetime", "2026-11-14T12:00:00Z");
      return time!;
    });
    await screen.findByTestId("playback-audio");
    expect(date.parentElement?.querySelector(".meeting-status")).toBeNull();
    expect(screen.queryByText(t("meeting:ready"))).not.toBeInTheDocument();
    expect(document.querySelector(".meeting-processing")).not.toBeInTheDocument();
  });

  it("preserves the actual processing text in a soft card until completed", async () => {
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "transcribing" });
    render(<TranscriptView meetingId="r-1" />);
    await screen.findAllByText(t("processing:transcribing"));
    expect(document.querySelector(".meeting-processing")).toHaveTextContent(t("processing:transcribing"));
    expect(screen.queryByText(t("meeting:ready"))).not.toBeInTheDocument();
  });

  it("does not hide ongoing speaker identification when ASR is already completed", async () => {
    vi.mocked(api.getDiarization).mockRejectedValue(new Error("Error 404"));
    render(<TranscriptView meetingId="r-1" />);
    await waitFor(() => expect(processingCard()).toHaveTextContent(t("processing:identifying")));
    expect(headerBadge()).toHaveTextContent(t("processing:identifying"));
    expect(headerBadge()).toHaveClass("meeting-status--progress");
    expect(screen.queryByText(t("meeting:ready"))).not.toBeInTheDocument();
  });
});

describe("TranscriptView — redesigned meeting", () => {
  beforeEach(() => {
    vi.mocked(api.getTranscript).mockResolvedValue(attributedTranscript());
    vi.mocked(api.getPlaybackManifest).mockResolvedValue(playback);
  });

  it("shows the speakers icon with a pending dot and keeps the panel out of the page until it is opened", async () => {
    const pending = review({ items: [review().items[0]], labelsBySpeakerId: { "speaker-1": "Speaker 1" } });
    vi.mocked(api.getSpeakerReview).mockResolvedValue(pending);
    render(<TranscriptView meetingId="r-1" />);
    const icon = await screen.findByRole("button", { name: t("meeting:speakersButtonPending", { count: 1 }) });
    expect(icon).toHaveClass("ui-icon-button--alert");
    expect(icon).not.toHaveAttribute("aria-haspopup");
    expect(icon).toHaveAttribute("aria-expanded", "false");
    expect(icon.closest(".meeting-header")).not.toBeNull();
    expect(document.querySelector(".meeting-pending-speakers")).toBeNull();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: t("speakerReview:heading") })).not.toBeInTheDocument();
    expect(screen.queryByText(t("speakerReview:pendingState"))).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: t("speakerReview:nameFor", { label: t("transcript:numberedSpeaker", { number: "1" }) }) })).not.toBeInTheDocument();
  });

  it("opens the speakers panel with a single click as a docked region, not a modal, with no popover in between", async () => {
    vi.mocked(api.getSpeakerReview).mockResolvedValue(review());
    render(<TranscriptView meetingId="r-1" />);
    const icon = await speakersIcon();
    fireEvent.mouseEnter(icon);
    expect(screen.queryByRole("complementary", { name: t("speakerReview:heading") })).not.toBeInTheDocument();
    fireEvent.click(icon);
    const dock = await screen.findByRole("complementary", { name: t("speakerReview:heading") });
    expect(icon).toHaveAttribute("aria-expanded", "true");
    expect(icon).toHaveAttribute("aria-controls", dock.id);
    // The explanation is a one-line hint at the top of the panel while speakers are pending.
    expect(within(dock).getByText(t("speakerReview:pending"))).toBeVisible();
    expect(within(dock).getByText(t("speakerReview:pending"))).not.toHaveClass("meeting-sr-only");
    expect(dock).not.toHaveAttribute("aria-modal");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.querySelector(".ui-modal-backdrop")).toBeNull();
    // It sits in the player card, after the video controls, so it never covers them.
    const player = document.querySelector(".meeting-player")!;
    expect(player).toContainElement(dock);
    expect(player.querySelector(".meeting-player-controls")!.compareDocumentPosition(dock)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // A second click on the icon closes it again.
    fireEvent.click(icon);
    expect(screen.queryByRole("complementary", { name: t("speakerReview:heading") })).not.toBeInTheDocument();
    expect(icon).toHaveAttribute("aria-expanded", "false");
    expect(icon).toHaveFocus();
  });

  it("opens the panel from the icon, hides the dot after the last speaker is named and keeps the panel open", async () => {
    const pending = review({ items: [review().items[0]], labelsBySpeakerId: { "speaker-1": "Speaker 1" } });
    vi.mocked(api.getSpeakerReview).mockResolvedValue(pending);
    vi.mocked(api.submitSpeakerDisposition).mockResolvedValue({
      ...pending, status: "complete", labelsBySpeakerId: { "speaker-1": "Luc\u00eda" },
      items: [{ ...pending.items[0], disposition: "named", expectedVersion: 2 }],
    });
    render(<TranscriptView meetingId="r-1" />);
    const dialog = await openReview();
    expect(within(dialog).getByText(t("speakerReview:pendingState"))).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: t("speakerReview:editName", { label: t("transcript:numberedSpeaker", { number: "1" }) }) }));
    const input = within(dialog).getByRole("textbox", { name: t("speakerReview:nameFor", { label: t("transcript:numberedSpeaker", { number: "1" }) }) });
    fireEvent.change(input, { target: { value: "Luc\u00eda" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByRole("button", { name: t("meeting:speakersButton") })).toBeInTheDocument());
    expect(screen.getByRole("button", { name: t("meeting:speakersButton") })).not.toHaveClass("ui-icon-button--alert");
    // The panel stays until the user closes it.
    expect(screen.getByRole("complementary", { name: t("speakerReview:heading") })).toBeInTheDocument();
    expect(within(dialog).getByText(t("speakerReview:namedState"))).toHaveClass("meeting-sr-only");
    expect(within(dialog).queryByText(t("speakerReview:pendingState"))).not.toBeInTheDocument();
    expect(within(dialog).getByText("L")).toBeVisible();
    expect(within(dialog).getByText(t("speakerReview:complete"))).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: t("speakerReview:close") }));
    expect(screen.queryByRole("complementary", { name: t("speakerReview:heading") })).not.toBeInTheDocument();
    // The icon stays so the review can be reopened, and it takes the focus back.
    expect(screen.getByRole("button", { name: t("meeting:speakersButton") })).toHaveFocus();
  });

  it.each([
    ["the close button", () => fireEvent.click(screen.getByRole("button", { name: t("speakerReview:close") }))],
    ["Escape", () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })],
  ])("closes the panel with %s and returns focus to the speakers icon", async (_name, close) => {
    vi.mocked(api.getSpeakerReview).mockResolvedValue(review());
    render(<TranscriptView meetingId="r-1" />);
    const opener = await speakersIcon();
    await openReview();
    // Opened by the user: focus moves into the panel, to its first control.
    expect(screen.getByRole("button", { name: t("speakerReview:close") })).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: t("speakerReview:heading") })).toContainElement(document.activeElement as HTMLElement);
    close();
    expect(screen.queryByRole("complementary", { name: t("speakerReview:heading") })).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
    expect(opener).toHaveAccessibleName(t("meeting:speakersButtonPending", { count: 2 }));
  });

  it("lets the closed panel animate out, hidden and inert, before it leaves the page", async () => {
    vi.mocked(api.getSpeakerReview).mockResolvedValue(review());
    render(<TranscriptView meetingId="r-1" />);
    const opener = await speakersIcon();
    await openReview();
    expect(document.querySelector(".meeting-dock")).not.toHaveClass("meeting-dock--leaving");
    fireEvent.click(screen.getByRole("button", { name: t("speakerReview:close") }));
    const leaving = document.querySelector(".meeting-dock") as HTMLElement;
    expect(leaving).toHaveClass("meeting-dock--leaving");
    expect(leaving).toHaveAttribute("aria-hidden", "true");
    expect(leaving).toHaveAttribute("inert");
    expect(leaving).not.toHaveAttribute("id");
    expect(opener).toHaveAttribute("aria-expanded", "false");
    await waitFor(() => expect(document.querySelector(".meeting-dock")).toBeNull());
  });

  it("stops an excerpt that is playing when the panel closes", async () => {
    vi.mocked(api.getTranscript).mockResolvedValue({
      ...transcript([]), presentation: "words",
      turns: [
        { ...turn({ id: "w1", sequence: 1, startMs: 0, endMs: 9000 }), speakerId: "speaker-1", speakerLabel: "Speaker 1", wordCount: 2, hasAmbiguous: false },
        { ...turn({ id: "w2", sequence: 2, startMs: 9000, endMs: 20000 }), speakerId: "speaker-2", speakerLabel: "Known Speaker", wordCount: 2, hasAmbiguous: false },
      ],
    });
    vi.mocked(api.getSpeakerReview).mockResolvedValue(review());
    const play = vi.spyOn(PlaybackController.prototype, "playInterval").mockResolvedValue();
    const pause = vi.spyOn(PlaybackController.prototype, "pause").mockImplementation(() => {});
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByTestId("playback-audio");
    await openReview();
    const first = t("transcript:numberedSpeaker", { number: "1" });
    const listen = screen.getByRole("button", { name: t("speakerReview:listenTo", { label: first }) });
    await waitFor(() => expect(listen).toBeEnabled());
    fireEvent.click(listen);
    await waitFor(() => expect(play).toHaveBeenCalledWith(0, 9000));
    // While playing, the same button stops it.
    expect(listen).toHaveAttribute("aria-pressed", "true");
    // One excerpt at a time: starting another speaker moves the pressed state.
    const other = screen.getByRole("button", { name: t("speakerReview:listenTo", { label: "Known Speaker" }) });
    fireEvent.click(other);
    await waitFor(() => expect(play).toHaveBeenLastCalledWith(9000, 20000));
    expect(other).toHaveAttribute("aria-pressed", "true");
    expect(listen).toHaveAttribute("aria-pressed", "false");
    pause.mockClear();
    fireEvent.click(screen.getByRole("button", { name: t("speakerReview:close") }));
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it("does not touch playback when the panel closes and no excerpt is playing", async () => {
    vi.mocked(api.getSpeakerReview).mockResolvedValue(review());
    const pause = vi.spyOn(PlaybackController.prototype, "pause").mockImplementation(() => {});
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByTestId("playback-audio");
    await openReview();
    pause.mockClear();
    fireEvent.click(screen.getByRole("button", { name: t("speakerReview:close") }));
    expect(pause).not.toHaveBeenCalled();
  });

  it("keeps the icon without a dot when nobody is pending, and the panel has no pending hint", async () => {
    vi.mocked(api.getSpeakerReview).mockResolvedValue(review({ status: "complete", labelsBySpeakerId: { "speaker-1": "Luc\u00eda", "speaker-2": "Known Speaker" }, items: [
      { ...review().items[0], currentLabel: "Luc\u00eda", disposition: "named" }, { ...review().items[1], disposition: "corrected" },
      { ...review().items[0], speakerId: "speaker-3", currentLabel: "Mario", disposition: "confirmed" },
    ] }));
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByRole("region", { name: t("meeting:transcript") });
    const icon = await screen.findByRole("button", { name: t("meeting:speakersButton") });
    expect(icon).not.toHaveClass("ui-icon-button--alert");
    expect(screen.queryByText(t("speakerReview:namedState"))).not.toBeInTheDocument();
    fireEvent.click(icon);
    const dock = await screen.findByRole("complementary", { name: t("speakerReview:heading") });
    expect(within(dock).getByText(t("speakerReview:complete"))).toHaveClass("meeting-sr-only");
    expect(within(dock).queryByText(t("speakerReview:pending"))).not.toBeInTheDocument();
  });

  it("renders no speakers icon without review data, without speakers or when there was no speech", async () => {
    vi.mocked(api.getSpeakerReview).mockRejectedValue(new Error("Error 404"));
    const { unmount } = render(<TranscriptView meetingId="r-1" />);
    await screen.findByRole("region", { name: t("meeting:transcript") });
    expect(screen.queryByRole("button", { name: speakersName })).not.toBeInTheDocument();
    unmount();
    vi.mocked(api.getSpeakerReview).mockResolvedValue(review({ items: [], labelsBySpeakerId: {} }));
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByRole("region", { name: t("meeting:transcript") });
    expect(screen.queryByRole("button", { name: speakersName })).not.toBeInTheDocument();
    cleanup();
    vi.mocked(api.getSpeakerReview).mockResolvedValue(review());
    vi.mocked(api.getTranscript).mockRejectedValue(new Error("Error 404"));
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "failed", failureCause: "no_speech_detected" });
    render(<TranscriptView meetingId="r-1" />);
    expect(await screen.findByText(t("processing:noSpeechTitle"))).toBeVisible();
    expect(screen.queryByRole("button", { name: speakersName })).not.toBeInTheDocument();
  });

  it("opens the editor only in the row whose pencil was used and leaves the other rows untouched", async () => {
    vi.mocked(api.getSpeakerReview).mockResolvedValue(review());
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    const first = t("transcript:numberedSpeaker", { number: "1" });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: t("speakerReview:editName", { label: first }) }));
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: t("speakerReview:nameFor", { label: first }) })).toHaveValue(first);
    expect(screen.getByRole("button", { name: t("speakerReview:editName", { label: "Known Speaker" }) })).toBeEnabled();
    expect(screen.getByRole("heading", { name: "Known Speaker" })).toBeVisible();
  });

  it("disables transcript following without disabling active highlighting", async () => {
    render(<TranscriptView meetingId="r-1" />);
    const audio = await screen.findByTestId("playback-audio") as HTMLAudioElement;
    const panel = screen.getByRole("region", { name: t("meeting:transcript") });
    const rows = within(panel).getAllByRole("listitem");
    const rowScroll = vi.fn();
    Object.defineProperty(rows[1], "scrollIntoView", { value: rowScroll });
    const follow = screen.getByRole("switch", { name: t("meeting:followPlayback") });
    expect(follow).toHaveClass("ui-switch");
    expect(follow).toHaveAttribute("aria-checked", "true");
    fireEvent.click(follow);
    expect(follow).toHaveAttribute("aria-checked", "false");
    audio.currentTime = 68.25;
    fireEvent.timeUpdate(audio);
    expect(rows[1]).toHaveAttribute("aria-current", "true");
    expect(rowScroll).not.toHaveBeenCalled();
    // The visible label toggles it too.
    fireEvent.click(screen.getByText(t("meeting:followPlayback")));
    expect(follow).toHaveAttribute("aria-checked", "true");
    expect(rowScroll).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("renders hidden skeletons for the header, player, transcript and panel while opening", async () => {
    let finish!: (data: MeetingTranscript) => void;
    vi.mocked(api.getTranscript).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const { container } = render(<TranscriptView meetingId="r-1" />);
    expect(screen.getByRole("status")).toHaveTextContent(t("meeting:opening"));
    expect(container.querySelector(".meeting-playback-card .meeting-loading-heading")).toBeInTheDocument();
    for (const selector of [".meeting-playback-card", ".meeting-transcript", ".meeting-side-column"]) {
      expect(container.querySelector(`${selector} .ui-skeleton`)).toBeInTheDocument();
    }
    expect(container.querySelector(".meeting-body")).toHaveAttribute("aria-hidden", "true");
    await waitFor(() => expect(api.getTranscript).toHaveBeenCalled());
    await act(async () => { finish(attributedTranscript()); });
    expect(screen.queryByText(t("meeting:opening"))).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: t("meeting:transcript") })).toBeVisible();
  });

  it("keeps ghost turns and an estimated, labelled processing progress when no transcript exists yet", async () => {
    vi.mocked(api.getTranscript).mockRejectedValue(new Error("Error 404"));
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "transcribing" });
    render(<TranscriptView meetingId="r-1" />);
    const panel = await screen.findByRole("region", { name: t("meeting:transcript") });
    expect(within(panel).getByText(t("meeting:transcriptPlaceholder"))).toBeVisible();
    expect(within(panel).getByText(t("processing:transcriptPending"))).toBeVisible();
    expect(panel.querySelector(".meeting-transcript-skeleton")).toHaveAttribute("aria-hidden", "true");
    expect(panel.querySelectorAll(".meeting-skeleton-turn")).toHaveLength(3);
    // The 180 s recording allows an honest estimate: determinate, capped and marked as estimated.
    const bar = screen.getByRole("progressbar", { name: t("processing:transcribing") });
    expect(Number(bar.getAttribute("aria-valuenow"))).toBeLessThanOrEqual(95);
    expect(document.querySelector(".processing-remaining")?.textContent).toMatch(
      new RegExp(`${t("processing:remainingUnderMinute")}|${remainingText(1)}|${remainingText(2)}|${t("processing:overtime")}`));
    expect(within(document.querySelector(".meeting-processing") as HTMLElement).getByRole("status")).toHaveTextContent(t("processing:transcribing"));
  });

  it("lays the meeting out as a header strip over panes: player above transcript, notes beside them", async () => {
    vi.mocked(api.getSpeakerReview).mockResolvedValue(review());
    render(<TranscriptView meetingId="r-1" />);
    await speakersIcon();
    const view = document.querySelector(".meeting-view")!;
    // No notice is left, so the notices strip is not rendered at all (no empty gap).
    expect([...view.children].map(child => child.className)).toEqual(["meeting-header ui-toolbar", "meeting-body ui-scroll-edge"]);
    const body = view.querySelector(".meeting-body")!;
    expect([...body.children].map(child => child.className)).toEqual(["meeting-main ui-scroll-edge", "meeting-side-column"]);
    const main = body.querySelector(".meeting-main")!;
    expect([...main.children].map(child => child.className)).toEqual(["meeting-playback-card", "meeting-transcript"]);
    // The transcript scrolls inside its own pane; the notes and chat live in the side pane.
    expect(main.querySelector(".meeting-transcript > .meeting-transcript-body")).not.toBeNull();
    expect(body.querySelector(".meeting-side-column .meeting-sidebar [role=tablist]")).not.toBeNull();
    expect(document.querySelector(".meeting-notices")).toBeNull();
    expect(body.querySelector(".meeting-speaker-review")).toBeNull();
    expect(screen.queryByRole("region", { name: t("speakerReview:heading") })).not.toBeInTheDocument();
  });

  it("keeps the follow-playback toggle in the transcript pane header, not in the scrolling body", async () => {
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    render(<TranscriptView meetingId="r-1" />);
    const follow = await screen.findByRole("switch", { name: t("meeting:followPlayback") });
    expect(follow.closest(".meeting-transcript-heading")).not.toBeNull();
    expect(follow.closest(".meeting-transcript-body")).toBeNull();
  });
});

describe("TranscriptView — speakers panel beside the video", () => {
  const storageKey = "sauri_speaker_dock_open";
  const dockName = { name: t("speakerReview:heading") };
  const first = t("transcript:numberedSpeaker", { number: "1" });

  beforeEach(() => {
    vi.mocked(api.getTranscript).mockResolvedValue(attributedTranscript());
    vi.mocked(api.getPlaybackManifest).mockResolvedValue(playback);
    vi.mocked(api.getSpeakerReview).mockResolvedValue(review());
  });

  it("starts closed and remembers the choice per browser", async () => {
    const { unmount } = render(<TranscriptView meetingId="r-1" />);
    await openReview();
    expect(localStorage.getItem(storageKey)).toBe("1");
    unmount();
    // A new visit opens the panel again, without taking focus from where the user is.
    render(<TranscriptView meetingId="r-1" />);
    const dock = await screen.findByRole("complementary", dockName);
    expect(dock).not.toContainElement(document.activeElement as HTMLElement);
    fireEvent.click(within(dock).getByRole("button", { name: t("speakerReview:close") }));
    expect(localStorage.getItem(storageKey)).toBe("0");
    cleanup();
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByRole("region", { name: t("meeting:transcript") });
    await speakersIcon();
    expect(screen.queryByRole("complementary", dockName)).not.toBeInTheDocument();
  });

  it("still opens when the browser refuses to store the choice", async () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } });
    render(<TranscriptView meetingId="r-1" />);
    await openReview();
    expect(screen.getByRole("complementary", dockName)).toBeInTheDocument();
  });

  it("is a labelled region with no modal behavior: no backdrop, no inert page, no scroll lock", async () => {
    render(<TranscriptView meetingId="r-1" />);
    const dock = await openReview();
    expect(dock.tagName).toBe("ASIDE");
    expect(dock).not.toHaveAttribute("aria-modal");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(document.querySelector("[inert]")).toBeNull();
    expect(document.body.style.overflow).not.toBe("hidden");
    // The video and its controls stay reachable (not hidden from the accessibility tree).
    expect(screen.getByRole("button", { name: t("meeting:play") })).toBeVisible();
    expect(screen.getByTestId("playback-audio")).toBeInTheDocument();
  });

  it("types a name without touching the video: Space and arrows stay in the field and nothing plays or seeks", async () => {
    const play = vi.spyOn(PlaybackController.prototype, "resume").mockResolvedValue();
    const pause = vi.spyOn(PlaybackController.prototype, "pause").mockImplementation(() => {});
    const seek = vi.spyOn(PlaybackController.prototype, "seekTo").mockImplementation(() => {});
    render(<TranscriptView meetingId="r-1" />);
    const dock = await openReview();
    await screen.findByTestId("playback-audio");
    play.mockClear(); pause.mockClear(); seek.mockClear();
    fireEvent.click(within(dock).getByRole("button", { name: t("speakerReview:editName", { label: first }) }));
    const input = within(dock).getByRole("textbox", { name: t("speakerReview:nameFor", { label: first }) });
    expect(input).toHaveFocus();
    for (const key of [" ", "ArrowRight", "ArrowLeft", "k"]) fireEvent.keyDown(input, { key });
    fireEvent.change(input, { target: { value: "Ana Maria" } });
    expect(input).toHaveValue("Ana Maria");
    expect(input).toHaveFocus();
    expect(play).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
    expect(seek).not.toHaveBeenCalled();
    // Escape cancels the edit only; the panel stays open.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.getByRole("complementary", dockName)).toBeInTheDocument();
  });

  it("keeps the same video element while the panel opens and closes", async () => {
    render(<TranscriptView meetingId="r-1" />);
    const media = await screen.findByTestId("playback-audio");
    const player = document.querySelector(".meeting-player")!;
    await openReview();
    expect(screen.getByTestId("playback-audio")).toBe(media);
    expect(document.querySelector(".meeting-player")).toBe(player);
    fireEvent.click(screen.getByRole("button", { name: t("speakerReview:close") }));
    expect(screen.getByTestId("playback-audio")).toBe(media);
  });

  it("stacks under the timeline in the player card by default and docks only with a video picture", async () => {
    render(<TranscriptView meetingId="r-1" />);
    const dock = await openReview();
    const player = document.querySelector(".meeting-player")!;
    // Audio only: the stacked layout (after the timeline), never the side-by-side grid.
    expect(player).not.toHaveClass("meeting-player--docked");
    expect(player.lastElementChild).toBe(dock);
    expect(document.querySelector(".meeting-body")).toHaveClass("meeting-body--dock");
    cleanup();
    vi.mocked(api.getPlaybackManifest).mockResolvedValue({
      ...playback, video_presence: "muxed",
      muxed_video_source: { source_id: "m", url: "https://example.test/m.mp4", mime_type: "video/mp4" },
    });
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByTestId("playback-media");
    expect(document.querySelector(".meeting-player")).toHaveClass("meeting-player--docked");
    expect(document.querySelector(".meeting-player")!.lastElementChild).toBe(await screen.findByRole("complementary", dockName));
  });

  it("highlights the speaker talking at the current position", async () => {
    vi.mocked(api.getTranscript).mockResolvedValue({
      ...transcript([]), presentation: "words",
      turns: [
        { ...turn({ id: "w1", sequence: 1, startMs: 0, endMs: 9000 }), speakerId: "speaker-1", speakerLabel: "Speaker 1", wordCount: 2, hasAmbiguous: false },
        { ...turn({ id: "w2", sequence: 2, startMs: 9000, endMs: 20000 }), speakerId: "speaker-2", speakerLabel: "Known Speaker", wordCount: 2, hasAmbiguous: false },
      ],
    });
    render(<TranscriptView meetingId="r-1" />);
    const dock = await openReview();
    const rows = within(dock).getAllByRole("article");
    expect(rows.some(row => row.hasAttribute("aria-current"))).toBe(false);
    const audio = await screen.findByTestId("playback-audio") as HTMLAudioElement;
    const at = (seconds: number) => {
      Object.defineProperty(audio, "currentTime", { value: seconds, configurable: true });
      fireEvent.timeUpdate(audio);
    };
    at(12);
    expect(rows[1]).toHaveAttribute("aria-current", "true");
    expect(rows[0]).not.toHaveAttribute("aria-current");
    at(3);
    expect(rows[0]).toHaveAttribute("aria-current", "true");
    expect(rows[1]).not.toHaveAttribute("aria-current");
  });

  it("does not render the panel when there is no speaker review", async () => {
    localStorage.setItem(storageKey, "1");
    vi.mocked(api.getSpeakerReview).mockRejectedValue(new Error("Error 404"));
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByRole("region", { name: t("meeting:transcript") });
    expect(screen.queryByRole("complementary", dockName)).not.toBeInTheDocument();
  });
});

describe("TranscriptView — meeting header strip", () => {
  const muxedPlayback: api.PlaybackManifest = {
    ...playback, video_presence: "muxed",
    muxed_video_source: { source_id: "video-1", url: "http://localhost/synthetic.mp4", mime_type: "video/mp4" },
  };

  async function openCard() {
    render(<TranscriptView meetingId="r-1" />);
    await screen.findByRole("heading", { level: 1, name: "Synthetic meeting" });
    return document.querySelector(".meeting-view") as HTMLElement;
  }

  function expectHeaderStrip(view: HTMLElement) {
    const header = view.querySelector(".meeting-header") as HTMLElement;
    const title = within(header).getByRole("heading", { level: 1 });
    expect(title).toHaveTextContent("Synthetic meeting");
    expect(title).toHaveAttribute("title", "Synthetic meeting");
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(within(header).getByRole("button", { name: t("meeting:download") })).toBeVisible();
    expect(within(header).getByRole("button", { name: t("meeting:deleteRecording") })).toBeVisible();
    expect(header.querySelector("time")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /biblioteca/i })).not.toBeInTheDocument();
    // The strip leads the view, above the player, the processing strip and the panes.
    expect(view.firstElementChild).toBe(header);
    return header;
  }

  it("shows the header strip, the actions and the video in the ready state", async () => {
    vi.mocked(api.getPlaybackManifest).mockResolvedValue(muxedPlayback);
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    vi.mocked(api.getDiarization).mockResolvedValue({ speakers: [{ id: "s1", label: "Speaker 1", sequence: 1 }], assignments: [] });
    const view = await openCard();
    const header = expectHeaderStrip(view);
    expect(await within(header).findByText(t("meeting:speakerCount", { count: 1 }))).toBeVisible();
    expect(within(header).queryByText(t("meeting:ready"))).not.toBeInTheDocument();
    expect(within(header).getByText("3:00")).toBeVisible();
    const player = screen.getByRole("region", { name: t("meeting:playback") });
    expect(player.querySelector("video")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 2, name: t("meeting:playback") })).not.toBeInTheDocument();
  });

  it("shows the header with an audio-only recording", async () => {
    vi.mocked(api.getPlaybackManifest).mockResolvedValue(playback);
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    const view = await openCard();
    expectHeaderStrip(view);
    const player = await screen.findByRole("region", { name: t("meeting:playback") });
    expect(player.querySelector("audio")).toBeInTheDocument();
    expect(player.querySelector("video")).not.toBeInTheDocument();
  });

  it("shows the header while processing and puts the processing strip right below it", async () => {
    vi.mocked(api.getTranscript).mockRejectedValue(new Error("Error 404"));
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "transcribing" });
    const view = await openCard();
    const header = expectHeaderStrip(view);
    expect(within(header).getByText(t("processing:transcribing"))).toBeVisible();
    const player = await screen.findByRole("region", { name: t("meeting:playback") });
    expect(within(player).getByText(t("meeting:playbackUnavailable"))).toBeVisible();
    const processing = document.querySelector(".meeting-processing")!;
    expect(header.nextElementSibling).toBe(processing.parentElement);
    expect(processing.parentElement).toHaveClass("meeting-notices");
    expect(processing.closest(".meeting-card, .ui-card")).toBeNull();
  });

  it("shows the header when the playback manifest cannot be loaded", async () => {
    vi.mocked(api.getPlaybackManifest).mockRejectedValue(new Error("Error 500"));
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    const view = await openCard();
    expectHeaderStrip(view);
    const player = screen.getByRole("region", { name: t("meeting:playback") });
    expect(await within(player).findByRole("alert")).toHaveTextContent(t("meeting:playbackLoadFailed"));
  });

  it("says calmly that a meeting still being recorded can be watched once it ends, instead of a load error", async () => {
    vi.mocked(api.getTranscript).mockRejectedValue(new Error("Error 404"));
    vi.mocked(api.getPlaybackManifest).mockRejectedValue(new Error("Error 404"));
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "recording" });
    const view = await openCard();
    expectHeaderStrip(view);
    const player = screen.getByRole("region", { name: t("meeting:playback") });
    expect(await within(player).findByText(t("meeting:stillRecording"))).toHaveAttribute("role", "status");
    expect(within(player).queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(t("meeting:playbackLoadFailed"))).not.toBeInTheDocument();
  });

  it("shows the header when processing failed", async () => {
    vi.mocked(api.getTranscript).mockRejectedValue(new Error("Error 404"));
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "failed", failureCause: "engine_failure" });
    const view = await openCard();
    expectHeaderStrip(view);
    expect(screen.getByText(new RegExp(processingFailureText("engine_failure")))).toBeVisible();
  });

  it("shows the header for a recording without speech", async () => {
    vi.mocked(api.getTranscript).mockRejectedValue(new Error("Error 404"));
    vi.mocked(api.getMeeting).mockResolvedValue({ meetingId: "r-1", processState: "failed", failureCause: "no_speech_detected" });
    const view = await openCard();
    expectHeaderStrip(view);
    expect(screen.getByText(t("processing:noSpeechTitle"))).toBeVisible();
  });

  it("shows the header when the status cannot be loaded", async () => {
    vi.mocked(api.getMeeting).mockRejectedValue(new Error("Error 500"));
    vi.mocked(api.getTranscript).mockRejectedValue(new Error("Error 404"));
    render(<TranscriptView meetingId="r-1" />);
    expect(await screen.findByRole("button", { name: t("meeting:deleteRecording") })).toBeVisible();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("keeps rename (pencil) and delete (icon button) reachable from the header", async () => {
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    const view = await openCard();
    const header = view.querySelector(".meeting-header") as HTMLElement;
    expect(within(header).queryByRole("menuitem")).not.toBeInTheDocument();
    expect(within(header).getByRole("button", { name: t("meeting:deleteRecording") })).toBeEnabled();
    fireEvent.click(within(header).getByRole("button", { name: t("meeting:renameTitle") }));
    expect(within(header).getByRole("textbox", { name: t("meeting:titleLabel") })).toHaveValue("Synthetic meeting");
    expect(within(header).getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("offers a back button only when the list is not beside the meeting", async () => {
    vi.mocked(api.getTranscript).mockResolvedValue(transcript([turn()]));
    const onBack = vi.fn();
    const { rerender } = render(<TranscriptView meetingId="r-1" />);
    await screen.findByRole("heading", { level: 1, name: "Synthetic meeting" });
    expect(screen.queryByRole("button", { name: t("meeting:backToList") })).not.toBeInTheDocument();
    rerender(<TranscriptView meetingId="r-1" onBack={onBack} />);
    fireEvent.click(await screen.findByRole("button", { name: t("meeting:backToList") }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
