// @vitest-environment jsdom
/**
 * Recording library: truthful list, states, and client-side search.
 *
 * Spec: portal-visual-design — PV4.2 (Property 2) and PV9.2.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, cleanup, waitFor, fireEvent, within } from "@testing-library/react";
import { FailureCause, ProcessState, MeetingOrigin } from "@sauri/shared-types";
import type { MeetingListItem } from "@sauri/shared-types";

import { RecordingLibrary } from "./RecordingLibrary";
import { LIBRARY_CHANGED_EVENT } from "../library-events";
import * as api from "../api";
import { t } from "../i18n";

/** The row's date as the list shows it: «28 oct · 12:45», with the year only when it is not the current one. */
function listDate(iso: string): string {
  const date = new Date(iso);
  const day = new Intl.DateTimeFormat("es", date.getFullYear() === new Date().getFullYear()
    ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" }).format(date);
  return `${day} · ${new Intl.DateTimeFormat("es", { timeStyle: "short" }).format(date)}`;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

function meeting(overrides: Partial<MeetingListItem> = {}): MeetingListItem {
  return {
    id: "r-1",
    meetLink: "https://meet.google.com/abc-defg-hij",
    origin: MeetingOrigin.Link,
    processState: ProcessState.Queued,
    failureCause: null,
    createdAt: "2026-10-28T17:45:00Z",
    title: "Synthetic meeting",
    durationSeconds: null,
    speakerCount: null,
    summaryTopic: null,
    thumbnailUrl: null,
    mediaKind: null,
    ...overrides,
  };
}

function renderLibrary(onSelectMeeting = vi.fn()) {
  render(<RecordingLibrary refreshKey={0} onSelectMeeting={onSelectMeeting} />);
  return onSelectMeeting;
}

/** The search card only exists once the list has loaded. */
async function listLoaded() {
  await screen.findByRole("search");
}

/** The search field, expanding it first when it is still the collapsed icon. */
function searchBox(): HTMLInputElement {
  if (!screen.queryByRole("searchbox")) fireEvent.click(screen.getByRole("button", { name: t("library:search.text") }));
  return screen.getByRole("searchbox", { name: t("library:search.text") }) as HTMLInputElement;
}

function typeSearch(value: string) {
  fireEvent.change(searchBox(), { target: { value } });
}

function datesButton(): HTMLElement {
  return screen.getByRole("button", { name: /^Fechas/ });
}

function setDates(from: string, to: string) {
  if (!screen.queryByRole("dialog", { name: t("library:search.dates") })) fireEvent.click(datesButton());
  fireEvent.change(screen.getByLabelText(t("library:search.from")), { target: { value: from } });
  fireEvent.change(screen.getByLabelText(t("library:search.to")), { target: { value: to } });
}

function sortButton(): HTMLElement {
  return screen.getByRole("button", { name: /^Ordenar/ });
}

function chooseSort(label: string) {
  fireEvent.click(sortButton());
  fireEvent.click(screen.getByRole("menuitemradio", { name: label }));
}

/** The button that opens a recording (a row also holds a checkbox and an actions menu button). */
function rowOpen(name: RegExp): HTMLElement {
  const matches = screen.getAllByRole("button", { name }).filter((button) => button.classList.contains("library-item"));
  expect(matches).toHaveLength(1);
  return matches[0];
}

function renderedTitles(): string[] {
  return screen.getAllByRole("button")
    .map((button) => button.querySelector(".library-item-title")?.textContent)
    .filter((title): title is string => typeof title === "string");
}

/** ISO string of a local date/time, so grouping does not depend on the machine time zone. */
function localIso(year: number, month: number, day: number, hour = 10, minute = 0): string {
  return new Date(year, month - 1, day, hour, minute).toISOString();
}

describe("RecordingLibrary list", () => {
  it("orders by the date the recording was made, not by the API order", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue([
      meeting({ id: "b", title: "Second by name", createdAt: "2026-01-02T10:00:00Z" }),
      meeting({ id: "a", title: "First by name", createdAt: "2026-01-01T10:00:00Z" }),
      meeting({ id: "c", title: "Third by name", createdAt: "2026-01-03T10:00:00Z" }),
    ]);
    renderLibrary();
    await screen.findByRole("heading", { name: t("library:title") });
    await listLoaded();

    expect(renderedTitles()).toEqual(["Third by name", "Second by name", "First by name"]);
  });

  it("shows readable Spanish state labels and the formatted date", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue([
      meeting({ id: "1", processState: ProcessState.Queued }),
      meeting({ id: "2", processState: ProcessState.Joining }),
      meeting({ id: "3", processState: ProcessState.Recording }),
      meeting({ id: "4", processState: ProcessState.Transcribing }),
      meeting({ id: "5", processState: ProcessState.Completed }),
      meeting({ id: "6", processState: ProcessState.Failed }),
    ]);
    renderLibrary();
    await listLoaded();

    for (const state of ["queued", "joining", "recording", "transcribing", "completed", "failed"] as const) {
      expect(screen.getByText(t(`library:states.${state}`))).toBeDefined();
    }
    const expected = listDate("2026-10-28T17:45:00Z");
    expect(screen.getAllByText(expected).length).toBe(6);
  });

  it("shows the untitled label when the title is empty", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue([meeting({ title: "" })]);
    renderLibrary();
    expect(await screen.findByText(t("library:untitled"))).toBeDefined();
  });

  it("the header upload button has a plus icon and is the primary action", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue([meeting()]);
    renderLibrary();
    await listLoaded();
    const button = screen.getByRole("button", { name: t("library:upload") });
    expect(button.className).toContain("ui-button--primary");
    expect(button.querySelector("svg")).not.toBeNull();
  });

  it("treats a null title from the API as untitled", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue([
      meeting({ title: null as unknown as string }),
    ]);
    renderLibrary();
    expect(await screen.findByText(t("library:untitled"))).toBeDefined();
    typeSearch("x");
    expect(screen.getByText(t("library:noMatch"))).toBeDefined();
  });

  it("selecting a card calls onSelectMeeting with that meeting", async () => {
    const chosen = meeting({ id: "r-2", title: "Chosen one" });
    vi.spyOn(api, "listMeetings").mockResolvedValue([meeting({ id: "r-1" }), chosen]);
    const onSelectMeeting = renderLibrary();

    await listLoaded();
    fireEvent.click(rowOpen(/Chosen one/));
    expect(onSelectMeeting).toHaveBeenCalledWith(chosen);
  });

  it("shows the empty state with an upload button that navigates to /upload", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue([]);
    renderLibrary();
    await screen.findByText(t("library:empty"));

    const buttons = screen.getAllByRole("button", { name: t("library:upload") });
    fireEvent.click(buttons[buttons.length - 1]);
    expect(window.location.pathname).toBe("/upload");
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("the header upload button navigates to /upload", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue([meeting()]);
    renderLibrary();
    await listLoaded();

    fireEvent.click(screen.getByRole("button", { name: t("library:upload") }));
    expect(window.location.pathname).toBe("/upload");
  });

  it("shows a loading status and an aria-hidden skeleton while the list is requested", async () => {
    vi.spyOn(api, "listMeetings").mockReturnValue(new Promise(() => {}));
    const { container } = render(<RecordingLibrary refreshKey={0} onSelectMeeting={vi.fn()} />);
    expect(await screen.findByText(t("library:loading"))).toHaveAttribute("role", "status");

    const skeleton = container.querySelector(".library-skeleton");
    expect(skeleton?.getAttribute("aria-hidden")).toBe("true");
    expect(skeleton?.querySelectorAll("li")).toHaveLength(3);
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("removes the skeleton once the list has loaded", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue([meeting()]);
    const { container } = render(<RecordingLibrary refreshKey={0} onSelectMeeting={vi.fn()} />);
    expect(container.querySelector(".library-skeleton")).not.toBeNull();

    await listLoaded();
    expect(container.querySelector(".library-skeleton")).toBeNull();
    expect(screen.queryByText(t("library:loading"))).toBeNull();
  });

  it("shows an alert with Reintentar and asks for the list again", async () => {
    const listMeetings = vi.spyOn(api, "listMeetings")
      .mockRejectedValueOnce(new Error("Not authenticated: token not found"))
      .mockResolvedValue([meeting({ title: "After retry" })]);
    renderLibrary();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(t("library:error"));
    expect(listMeetings).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: t("library:retry") }));
    expect(await screen.findByText("After retry")).toBeDefined();
    expect(listMeetings).toHaveBeenCalledTimes(2);
  });
});

describe("RecordingLibrary date groups", () => {
  beforeEach(() => {
    // Only Date is faked so Testing Library timers keep working.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 10, 14, 12, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const dated = [
    meeting({ id: "old", title: "Old one", createdAt: localIso(2026, 10, 28) }),
    meeting({ id: "week", title: "Week one", createdAt: localIso(2026, 11, 12) }),
    meeting({ id: "now", title: "Today one", createdAt: localIso(2026, 11, 14, 9, 0) }),
    meeting({ id: "edge", title: "Six days ago", createdAt: localIso(2026, 11, 8) }),
    meeting({ id: "limit", title: "Seven days ago", createdAt: localIso(2026, 11, 7) }),
  ];

  function groupTitles(heading: string): string[] {
    const section = screen.getByRole("heading", { name: heading }).closest("section") as HTMLElement;
    return within(section).getAllByRole("button")
      .filter((button) => button.classList.contains("library-item"))
      .map((button) => button.querySelector(".library-item-title")?.textContent ?? "");
  }

  it("groups by local date under HOY, ESTA SEMANA and ANTERIORES in that order", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue(dated);
    renderLibrary();
    await listLoaded();

    const headings = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    expect(headings).toEqual([t("library:groups.today"), t("library:groups.thisWeek"), t("library:groups.earlier")]);
    expect(groupTitles(t("library:groups.today"))).toEqual(["Today one"]);
    expect(groupTitles(t("library:groups.thisWeek"))).toEqual(["Week one", "Six days ago"]);
    expect(groupTitles(t("library:groups.earlier"))).toEqual(["Seven days ago", "Old one"]);
  });

  describe("recording date and processed date", () => {
    // Uploaded today, recorded months ago; and one recorded today.
    const uploaded = [
      meeting({ id: "old", title: "Old video", createdAt: localIso(2026, 11, 14, 11, 0), recordedAt: localIso(2026, 6, 2, 9, 30) }),
      meeting({ id: "live", title: "Recorded today", createdAt: localIso(2026, 11, 14, 10, 0), recordedAt: localIso(2026, 11, 14, 8, 0) }),
      meeting({ id: "week", title: "Last week", createdAt: localIso(2026, 11, 13, 10, 0), recordedAt: localIso(2026, 11, 13, 9, 0) }),
    ];
    const shown = listDate;

    it("is the default: an old video uploaded today is not under HOY, and its card shows the recording date", async () => {
      vi.spyOn(api, "listMeetings").mockResolvedValue(uploaded);
      renderLibrary();
      await listLoaded();

      expect(groupTitles(t("library:groups.today"))).toEqual(["Recorded today"]);
      expect(groupTitles(t("library:groups.thisWeek"))).toEqual(["Last week"]);
      expect(groupTitles(t("library:groups.earlier"))).toEqual(["Old video"]);
      expect(within(rowOpen(/Old video/)).getByText(shown(localIso(2026, 6, 2, 9, 30)))).toBeDefined();
      expect(sortButton().getAttribute("aria-label")).toBe(
        t("library:search.sortCurrent", { choice: t("library:search.sortRecordedNewest") }));
    });

    it("sorting by processed date groups by that date and shows it on the cards", async () => {
      vi.spyOn(api, "listMeetings").mockResolvedValue(uploaded);
      renderLibrary();
      await listLoaded();

      chooseSort(t("library:search.sortProcessedNewest"));
      expect(groupTitles(t("library:groups.today"))).toEqual(["Old video", "Recorded today"]);
      expect(groupTitles(t("library:groups.thisWeek"))).toEqual(["Last week"]);
      expect(screen.queryByRole("heading", { name: t("library:groups.earlier") })).toBeNull();
      expect(within(rowOpen(/Old video/)).getByText(shown(localIso(2026, 11, 14, 11, 0)))).toBeDefined();
    });

    it("each oldest-first option is a flat list ordered by its own date", async () => {
      vi.spyOn(api, "listMeetings").mockResolvedValue(uploaded);
      renderLibrary();
      await listLoaded();

      chooseSort(t("library:search.sortRecordedOldest"));
      expect(screen.queryAllByRole("heading", { level: 2 })).toHaveLength(0);
      expect(renderedTitles()).toEqual(["Old video", "Last week", "Recorded today"]);

      chooseSort(t("library:search.sortProcessedOldest"));
      expect(renderedTitles()).toEqual(["Last week", "Recorded today", "Old video"]);

      chooseSort(t("library:search.sortTitle"));
      expect(renderedTitles()).toEqual(["Last week", "Old video", "Recorded today"]);

      chooseSort(t("library:search.sortRecordedNewest"));
      expect(renderedTitles()).toEqual(["Recorded today", "Last week", "Old video"]);
    });

    it("the calendar filter uses the date of the active sort", async () => {
      vi.spyOn(api, "listMeetings").mockResolvedValue(uploaded);
      renderLibrary();
      await listLoaded();

      setDates("2026-11-14", "2026-11-14");
      expect(renderedTitles()).toEqual(["Recorded today"]);

      chooseSort(t("library:search.sortProcessedNewest"));
      expect(renderedTitles()).toEqual(["Old video", "Recorded today"]);

      chooseSort(t("library:search.sortTitle"));
      expect(renderedTitles()).toEqual(["Recorded today"]);
    });

    it("a recording from an older backend, with no recording date, uses its processed date", async () => {
      vi.spyOn(api, "listMeetings").mockResolvedValue([
        meeting({ id: "legacy", title: "Legacy", createdAt: localIso(2026, 11, 14, 9, 0) }),
      ]);
      renderLibrary();
      await listLoaded();
      expect(groupTitles(t("library:groups.today"))).toEqual(["Legacy"]);
    });
  });

  it("does not show empty groups", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue([dated[2]]);
    renderLibrary();
    await listLoaded();
    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent))
      .toEqual([t("library:groups.today")]);
  });

  it("puts recordings without a valid date under ANTERIORES", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue([
      meeting({ id: "n", title: "No date", createdAt: null }),
      meeting({ id: "bad", title: "Bad date", createdAt: "not-a-date" }),
    ]);
    renderLibrary();
    await listLoaded();
    expect(groupTitles(t("library:groups.earlier"))).toEqual(["No date", "Bad date"]);
  });

  it("shows a flat list without group headings while a search is active", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue(dated);
    renderLibrary();
    await listLoaded();

    typeSearch("o");
    expect(screen.queryAllByRole("heading", { level: 2 })).toHaveLength(0);
    expect(screen.getByRole("list", { name: t("library:listLabel") })).toBeDefined();
    expect(renderedTitles()).toHaveLength(5);

    fireEvent.click(screen.getByRole("button", { name: t("library:search.clearFilters") }));
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(3);
  });

  it("shows a flat list when the order is not the default", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue(dated);
    renderLibrary();
    await listLoaded();

    chooseSort(t("library:search.sortRecordedOldest"));
    expect(screen.queryAllByRole("heading", { level: 2 })).toHaveLength(0);
  });
});

describe("RecordingLibrary row content", () => {
  async function openWith(items: MeetingListItem[]) {
    vi.spyOn(api, "listMeetings").mockResolvedValue(items);
    const view = render(<RecordingLibrary refreshKey={0} onSelectMeeting={vi.fn()} />);
    await listLoaded();
    return view;
  }

  it("shows the duration in mm:ss and the speaker count, and no inline summary", async () => {
    const { container } = await openWith([meeting({
      processState: ProcessState.Completed,
      summaryTopic: "Quarterly results and delivery plan",
      durationSeconds: 3260,
      speakerCount: 3,
    })]);
    expect(screen.getByText("54:20").className).toContain("library-item-duration");
    expect(screen.getByText(t("library:speakers", { count: 3 }))).toBeDefined();
    // The summary is not a second line of the row any more: it only exists as the row's tooltip.
    expect(container.querySelector(".library-item-topic")).toBeNull();
    expect(container.querySelector(".library-item")?.textContent).not.toContain("Quarterly results");
  });

  it("formats durations of an hour or more as h:mm:ss", async () => {
    await openWith([meeting({ durationSeconds: 3725 }), meeting({ id: "2", durationSeconds: 59 })]);
    expect(screen.getByText("1:02:05")).toBeDefined();
    expect(screen.getByText("00:59")).toBeDefined();
  });

  it("uses the singular for one speaker", async () => {
    await openWith([meeting({ speakerCount: 1 })]);
    expect(screen.getByText(t("library:speakers", { count: 1 }))).toBeDefined();
    expect(t("library:speakers", { count: 1 })).not.toBe(t("library:speakers", { count: 2 }));
    expect(t("library:speakers", { count: 2 })).toContain("2");
  });

  it("omits duration, speakers and topic when they are null", async () => {
    const { container } = await openWith([meeting({ processState: ProcessState.Completed })]);
    expect(container.querySelector(".library-item-duration")).toBeNull();
    expect(container.querySelector(".library-item-topic")).toBeNull();
    expect(container.textContent).not.toContain(t("library:speakers", { count: 2 }).slice(2));
  });

  it("has no extra line for in-progress, failed or no-speech recordings", async () => {
    const { container } = await openWith([
      meeting({ id: "1", processState: ProcessState.Transcribing }),
      meeting({ id: "2", processState: ProcessState.Failed }),
      meeting({ id: "3", processState: ProcessState.Failed, failureCause: FailureCause.NoSpeechDetected }),
    ]);
    for (const item of container.querySelectorAll(".library-item")) {
      expect(item.querySelector(".library-item-topic")).toBeNull();
    }
    expect(screen.queryByRole("button", { name: t("library:retry") })).toBeNull();
    // The cause of a failure is not lost: it is the row's tooltip (the chip itself says "Con error").
    const tooltips = Array.from(container.querySelectorAll(".library-row-tip")).map((tip) => tip.textContent);
    expect(tooltips).toEqual([t("library:failedCause"), t("library:noSpeechCause")]);
    expect(screen.getAllByText(t("library:states.failed"))).toHaveLength(2);
  });

  it("puts the failure cause before the summary in the tooltip of a failed row", async () => {
    const { container } = await openWith([
      meeting({ processState: ProcessState.Failed, summaryTopic: "Partial notes" }),
    ]);
    expect(container.querySelector(".library-row-tip")?.textContent).toBe(`${t("library:failedCause")} Partial notes`);
    const row = container.querySelector(".library-item") as HTMLElement;
    expect(row.getAttribute("aria-describedby")).toBe(container.querySelector(".library-row-tip")?.id);
  });

  it("does not use a fallback line for a queued recording", async () => {
    const { container } = await openWith([meeting({ processState: ProcessState.Queued })]);
    expect(container.querySelector(".library-item-topic")).toBeNull();
  });

  it("marks each row with its state (the status is text in the meta line, no colored edge)", async () => {
    const { container } = await openWith([
      meeting({ id: "1", processState: ProcessState.Completed }),
      meeting({ id: "2", processState: ProcessState.Recording }),
      meeting({ id: "3", processState: ProcessState.Failed }),
      meeting({ id: "4", processState: ProcessState.Queued }),
    ]);
    const edges = Array.from(container.querySelectorAll(".library-item"))
      .map((item) => Array.from(item.classList).find((name) => name.startsWith("library-item--")));
    expect(edges).toEqual([
      "library-item--ready", "library-item--progress", "library-item--failed", "library-item--queued",
    ]);
  });
});

describe("RecordingLibrary as the list pane", () => {
  async function openPane(selectedId?: string) {
    vi.spyOn(api, "listMeetings").mockResolvedValue([
      meeting({ id: "a", title: "First", processState: ProcessState.Completed }),
      meeting({ id: "b", title: "Second", processState: ProcessState.Completed }),
    ]);
    const view = render(<RecordingLibrary refreshKey={0} selectedId={selectedId} onSelectMeeting={vi.fn()} />);
    await listLoaded();
    return view;
  }

  it("is a labelled pane whose one window toolbar holds the title, the search tools and the upload capsule", async () => {
    const { container } = await openPane();
    const pane = screen.getByRole("region", { name: t("library:title") });
    expect(pane).toHaveClass("ui-pane");
    const header = container.querySelector(".ui-pane-header") as HTMLElement;
    expect(within(header).getByRole("heading", { level: 1, name: t("library:title") })).toHaveClass("ui-pane-title");
    const upload = within(header).getByRole("button", { name: t("library:upload") });
    expect(upload).toHaveClass("ui-button--primary", "ui-button--sm", "ui-button--capsule");
    expect(upload).toHaveTextContent(t("library:uploadShort"));
    // The search tools share the toolbar row (macOS unified toolbar) and the rows scroll in the pane body under it.
    expect(header).toHaveClass("ui-toolbar");
    expect(header.contains(screen.getByRole("search"))).toBe(true);
    expect(header.nextElementSibling).toHaveClass("ui-pane-body");
    expect(container.querySelector(".ui-pane-body .library-item")).not.toBeNull();
  });

  it("marks only the open recording with aria-current", async () => {
    await openPane("b");
    expect(rowOpen(/Second/)).toHaveAttribute("aria-current", "true");
    expect(rowOpen(/First/)).not.toHaveAttribute("aria-current");
  });

  it("marks nothing when no recording is open", async () => {
    const { container } = await openPane();
    expect(container.querySelector('.library-item[aria-current]')).toBeNull();
  });

  it("turns the list title into a plain label while a recording is open (one h1 per screen)", async () => {
    await openPane("a");
    expect(screen.queryByRole("heading", { level: 1 })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: t("library:title") })).toBeInTheDocument();
  });

  it("refreshes quietly when a recording is renamed or deleted elsewhere", async () => {
    const view = await openPane();
    // Since vitest 3, spyOn returns the spy openPane already made: clear it to count only the refresh.
    const list = vi.spyOn(api, "listMeetings").mockResolvedValue([meeting({ id: "b", title: "Second renamed" })]);
    list.mockClear();
    window.dispatchEvent(new Event(LIBRARY_CHANGED_EVENT));
    await waitFor(() => expect(rowOpen(/Second renamed/)).toBeDefined());
    expect(screen.queryByRole("button", { name: /First/ })).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
    // No loading state in between: the toolbar never left.
    expect(view.container.querySelector('[role="search"]')).not.toBeNull();
  });
});

describe("RecordingLibrary search", () => {
  const items = [
    meeting({ id: "1", title: "Planning meeting", createdAt: "2026-10-28T17:45:00Z" }),
    meeting({ id: "2", title: "Client interview", createdAt: "2026-09-10T15:00:00Z" }),
    meeting({ id: "3", title: "Closing notes", createdAt: "2026-11-02T15:00:00Z" }),
  ];

  async function openSearch() {
    vi.spyOn(api, "listMeetings").mockResolvedValue(items);
    renderLibrary();
    await listLoaded();
  }

  it("typing filters by title (case insensitive) and the clear-filters icon restores", async () => {
    await openSearch();
    expect(screen.queryByRole("button", { name: t("library:search.clearFilters") })).toBeNull();

    typeSearch("PLANNING");
    expect(renderedTitles()).toEqual(["Planning meeting"]);

    fireEvent.click(screen.getByRole("button", { name: t("library:search.clearFilters") }));
    await waitFor(() => expect(renderedTitles()).toHaveLength(3));
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("button", { name: t("library:search.clearFilters") })).toBeNull();
  });

  it("date range narrows the list", async () => {
    await openSearch();
    setDates("2026-10-01", "2026-10-31");
    expect(renderedTitles()).toEqual(["Planning meeting"]);
  });

  it("changing the order reorders the list", async () => {
    await openSearch();

    chooseSort(t("library:search.sortRecordedOldest"));
    expect(renderedTitles()).toEqual(["Client interview", "Planning meeting", "Closing notes"]);

    chooseSort(t("library:search.sortTitle"));
    expect(renderedTitles()).toEqual(["Client interview", "Closing notes", "Planning meeting"]);
  });

  it("shows the no-match message when nothing matches", async () => {
    await openSearch();
    typeSearch("zzzz");
    expect(screen.getByText(t("library:noMatch"))).toBeDefined();
    expect(screen.queryByRole("list", { name: t("library:listLabel") })).toBeNull();
  });

  it("keeps the no-match message and the way out when only the date range excludes everything", async () => {
    await openSearch();
    setDates("2030-01-01", "2030-01-31");
    expect(screen.getByText(t("library:noMatch"))).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: t("library:search.clearFilters") }));
    expect(renderedTitles()).toHaveLength(3);
  });
});

describe("RecordingLibrary toolbar", () => {
  const items = [
    meeting({ id: "1", title: "Planning meeting", createdAt: "2026-10-28T17:45:00Z" }),
    meeting({ id: "2", title: "Client interview", createdAt: "2026-09-10T15:00:00Z" }),
  ];

  async function openToolbar() {
    vi.spyOn(api, "listMeetings").mockResolvedValue(items);
    renderLibrary();
    await listLoaded();
  }

  function describedText(element: HTMLElement): string | null {
    const id = element.getAttribute("aria-describedby");
    return id ? document.getElementById(id)?.textContent ?? null : null;
  }

  it("starts as three icon buttons with an accessible name and a matching tooltip", async () => {
    await openToolbar();
    const toolbar = screen.getByRole("search", { name: t("library:search.regionLabel") });
    const buttons = within(toolbar).getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      t("library:search.text"), t("library:search.dates"), t("library:search.sortCurrent", { choice: t("library:search.sortRecordedNewest") }),
    ]);
    for (const button of buttons) expect(describedText(button)).toBe(button.getAttribute("aria-label"));
    expect(toolbar.querySelector("input:not([type=checkbox])")).toBeNull();
    expect(screen.queryByLabelText(t("library:search.from"))).toBeNull();
  });

  it("expands the search field with focus, keeps it while it has text and closes it with Escape", async () => {
    await openToolbar();
    fireEvent.click(screen.getByRole("button", { name: t("library:search.text") }));
    const input = screen.getByRole("searchbox", { name: t("library:search.text") });
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: "plan" } });
    fireEvent.blur(input);
    expect(screen.getByRole("searchbox")).toBe(input);
    expect(renderedTitles()).toEqual(["Planning meeting"]);

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(renderedTitles()).toHaveLength(2);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: t("library:search.text") }));
  });

  it("the close button clears the term and collapses the field", async () => {
    await openToolbar();
    typeSearch("plan");
    fireEvent.click(screen.getByRole("button", { name: t("library:search.closeSearch") }));
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(renderedTitles()).toHaveLength(2);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: t("library:search.text") }));
  });

  it("an empty search field folds back into its icon when focus leaves it", async () => {
    await openToolbar();
    const input = searchBox();
    fireEvent.blur(input, { relatedTarget: document.body });
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.getByRole("button", { name: t("library:search.text") })).toBeDefined();
  });

  it("keeps focus in the field while typing", async () => {
    await openToolbar();
    const input = searchBox();
    fireEvent.change(input, { target: { value: "p" } });
    fireEvent.change(input, { target: { value: "pl" } });
    expect(document.activeElement).toBe(screen.getByRole("searchbox"));
    expect(screen.getByRole("searchbox")).toBe(input);
  });

  it("the date popover is a non-modal dialog with two labeled dates and applies on change", async () => {
    await openToolbar();
    const trigger = datesButton();
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: t("library:search.dates") });
    expect(dialog.getAttribute("aria-modal")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(screen.getByLabelText(t("library:search.from")));
    expect((screen.getByLabelText(t("library:search.to")) as HTMLInputElement).type).toBe("date");

    fireEvent.change(screen.getByLabelText(t("library:search.from")), { target: { value: "2026-10-01" } });
    expect(renderedTitles()).toEqual(["Planning meeting"]);
  });

  it("shows the active range in the name and tooltip of the date icon and marks it active", async () => {
    await openToolbar();
    expect(datesButton().className).not.toContain("ui-icon-button--active");
    setDates("2026-11-01", "2026-11-15");
    const label = t("library:search.datesRange", { from: "01/11/2026", to: "15/11/2026" });
    expect(label).toBe("Fechas: 01/11/2026 – 15/11/2026");
    const trigger = screen.getByRole("button", { name: label });
    expect(trigger.className).toContain("ui-icon-button--active");
    expect(describedText(trigger)).toBe(label);
  });

  it("names a one-sided range", async () => {
    await openToolbar();
    fireEvent.click(datesButton());
    fireEvent.change(screen.getByLabelText(t("library:search.from")), { target: { value: "2026-10-01" } });
    expect(screen.getByRole("button", { name: "Fechas: desde 01/10/2026" })).toBeDefined();
  });

  it("the date popover's own Limpiar clears only the dates and returns focus to the icon", async () => {
    await openToolbar();
    typeSearch("e");
    setDates("2026-10-01", "2026-10-31");
    fireEvent.click(screen.getByRole("button", { name: t("library:search.clear") }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: t("library:search.dates") }));
    expect(screen.getByRole("searchbox")).toBeDefined();
    expect(renderedTitles()).toHaveLength(2);
  });

  it("opens the date popover with ArrowDown and closes it with Escape returning focus to the icon", async () => {
    await openToolbar();
    const trigger = datesButton();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("dialog", { name: t("library:search.dates") })).toBeDefined();
    fireEvent.keyDown(screen.getByLabelText(t("library:search.from")), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes the date popover on a click outside without moving focus", async () => {
    await openToolbar();
    fireEvent.click(datesButton());
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the sort menu has radio items, checks the current one and applies a choice", async () => {
    await openToolbar();
    const trigger = sortButton();
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    fireEvent.click(trigger);
    const radios = screen.getAllByRole("menuitemradio");
    expect(radios.map((radio) => [radio.textContent, radio.getAttribute("aria-checked")])).toEqual([
      [t("library:search.sortRecordedNewest"), "true"], [t("library:search.sortRecordedOldest"), "false"],
      [t("library:search.sortProcessedNewest"), "false"], [t("library:search.sortProcessedOldest"), "false"],
      [t("library:search.sortTitle"), "false"],
    ]);
    expect(radios[0].querySelector("svg")).not.toBeNull();
    expect(radios[1].querySelector("svg")).toBeNull();

    fireEvent.click(radios[4]);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: t("library:search.sortCurrent", { choice: t("library:search.sortTitle") }) }));
    expect(screen.getByRole("button", { name: t("library:search.sortCurrent", { choice: t("library:search.sortTitle") }) }).className)
      .toContain("ui-icon-button--active");
    expect(renderedTitles()).toEqual(["Client interview", "Planning meeting"]);
    fireEvent.click(sortButton());
    expect(screen.getByRole("menuitemradio", { name: t("library:search.sortTitle") }).getAttribute("aria-checked")).toBe("true");
  });

  it("closes the sort menu with Escape and returns focus to the icon", async () => {
    await openToolbar();
    const trigger = sortButton();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const first = screen.getAllByRole("menuitemradio")[0];
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("clear filters resets the search and dates but keeps the sort", async () => {
    await openToolbar();
    chooseSort(t("library:search.sortTitle"));
    typeSearch("e");
    setDates("2026-10-01", "2026-10-31");
    expect(renderedTitles()).toEqual(["Planning meeting"]);

    fireEvent.click(screen.getByRole("button", { name: t("library:search.clearFilters") }));
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("button", { name: t("library:search.clearFilters") })).toBeNull();
    expect(screen.getByRole("button", { name: t("library:search.dates") })).toBeDefined();
    expect(renderedTitles()).toEqual(["Client interview", "Planning meeting"]);
    expect(screen.getByRole("button", { name: t("library:search.sortCurrent", { choice: t("library:search.sortTitle") }) })).toBeDefined();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: t("library:search.text") }));
  });

  it("does not render the toolbar while loading, on error or with no recordings", async () => {
    vi.spyOn(api, "listMeetings").mockResolvedValue([]);
    renderLibrary();
    await screen.findByText(t("library:empty"));
    expect(screen.queryByRole("search")).toBeNull();
  });
});

describe("RecordingLibrary processing progress", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function openWith(items: MeetingListItem[]) {
    const list = vi.spyOn(api, "listMeetings").mockResolvedValue(items);
    const view = render(<RecordingLibrary refreshKey={0} onSelectMeeting={vi.fn()} />);
    await listLoaded();
    return { view, list };
  }

  it("shows the stage and an estimated percentage for a recording in transcription", async () => {
    const now = Date.now();
    // 20 min of audio with Whisper: transcription 192 s, speakers 15 s, summary 144 s; 60 s in → ≈ 17 %.
    const { view } = await openWith([meeting({
      processState: ProcessState.Transcribing, durationSeconds: 1200,
      createdAt: new Date(now - 60_000).toISOString(),
    })]);
    const progress = view.container.querySelector(".library-item-progress") as HTMLElement;
    expect(progress.textContent).toBe(t("processing:libraryProgress", { stage: t("processing:steps.transcription"), percent: 17 }));
    const bar = within(progress).getByRole("progressbar", { name: t("processing:libraryProgressLabel") });
    expect(bar.getAttribute("aria-valuenow")).toBe("17");
  });

  it("says it is taking longer instead of a frozen percentage", async () => {
    const { view } = await openWith([meeting({
      processState: ProcessState.Queued, durationSeconds: 600, createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    })]);
    expect(view.container.querySelector(".library-item-progress")?.textContent)
      .toBe(t("processing:libraryOvertime", { stage: t("processing:steps.transcription") }));
  });

  it("shows no estimate without a duration or for finished recordings", async () => {
    const { view } = await openWith([
      meeting({ id: "a", processState: ProcessState.Transcribing, durationSeconds: null }),
      meeting({ id: "b", processState: ProcessState.Completed, durationSeconds: 600 }),
    ]);
    expect(view.container.querySelector(".library-item-progress")).toBeNull();
    expect(view.container.textContent).not.toContain("%");
  });

  it("refreshes quietly every ten seconds while a recording is in progress, then every fifteen", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { list } = await openWith([meeting({ processState: ProcessState.Transcribing, durationSeconds: 600,
      createdAt: new Date().toISOString() })]);
    expect(list).toHaveBeenCalledTimes(1);
    list.mockResolvedValue([meeting({ processState: ProcessState.Completed, durationSeconds: 600 })]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(list).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getByText(t("library:states.completed"))).toBeDefined());
    expect(screen.queryByText(t("library:loading"))).toBeNull();
    // Idle now: the slower look for recordings that arrive from outside.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("shows a recording that arrives from outside while the list is idle, and when the window is back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { list } = await openWith([meeting({ id: "old", title: "Old meeting", processState: ProcessState.Completed })]);
    list.mockResolvedValue([
      meeting({ id: "new", title: "Recording from the extension", processState: ProcessState.Completed }),
      meeting({ id: "old", title: "Old meeting", processState: ProcessState.Completed }),
    ]);
    await vi.advanceTimersByTimeAsync(15_000);
    await waitFor(() => expect(screen.getByText("Recording from the extension")).toBeDefined());

    list.mockResolvedValue([
      meeting({ id: "third", title: "Another one on return", processState: ProcessState.Completed }),
      meeting({ id: "new", title: "Recording from the extension", processState: ProcessState.Completed }),
    ]);
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(screen.getByText("Another one on return")).toBeDefined());
  });
});

describe("RecordingLibrary thumbnails", () => {
  const URL_A = "https://storage.invalid/a/thumbnail.jpg?sig=1";

  async function openWith(items: MeetingListItem[]) {
    const list = vi.spyOn(api, "listMeetings").mockResolvedValue(items);
    const view = render(<RecordingLibrary refreshKey={0} onSelectMeeting={vi.fn()} />);
    await listLoaded();
    return { view, list };
  }

  const thumb = (container: HTMLElement) => container.querySelector(".library-item-thumb") as HTMLElement;

  it("shows the preview frame as a decorative lazy image at the start of the row", async () => {
    const { view } = await openWith([meeting({ thumbnailUrl: URL_A, mediaKind: "video" })]);
    const image = thumb(view.container).querySelector("img") as HTMLImageElement;

    expect(image.getAttribute("src")).toBe(URL_A);
    expect(image.getAttribute("alt")).toBe("");
    expect(image.getAttribute("loading")).toBe("lazy");
    expect(thumb(view.container).querySelector("svg")).toBeNull();
    // The thumbnail is the first thing in the row button, before the title block.
    const button = view.container.querySelector("button.library-item") as HTMLElement;
    expect(button.firstElementChild).toBe(thumb(view.container));
  });

  it("shows the generic video tile when the frame is not available yet", async () => {
    const { view } = await openWith([meeting({ thumbnailUrl: null, mediaKind: "video" })]);

    expect(thumb(view.container).querySelector("img")).toBeNull();
    expect(thumb(view.container).querySelector("svg.lucide-video")).not.toBeNull();
  });

  it("shows the audio tile for recordings without video", async () => {
    const { view } = await openWith([meeting({ thumbnailUrl: null, mediaKind: "audio" })]);

    expect(thumb(view.container).querySelector("svg.lucide-audio-lines")).not.toBeNull();
    expect(thumb(view.container).querySelector("img")).toBeNull();
  });

  it("falls back to the generic tile when the image fails to load", async () => {
    const { view } = await openWith([meeting({ thumbnailUrl: URL_A, mediaKind: "video" })]);

    fireEvent.error(thumb(view.container).querySelector("img") as HTMLImageElement);

    await waitFor(() => expect(thumb(view.container).querySelector("img")).toBeNull());
    expect(thumb(view.container).querySelector("svg")).not.toBeNull();
  });

  it("adds no tab stop and no accessible name to the row", async () => {
    const { view } = await openWith([meeting({ thumbnailUrl: URL_A, mediaKind: "video" })]);

    expect(view.container.querySelectorAll("button.library-item")).toHaveLength(1);
    expect(thumb(view.container).querySelector("[tabindex], a, button")).toBeNull();
    expect(rowOpen(/Synthetic meeting/)).toBeDefined();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("keeps the same preview link across quiet refreshes so the image is not reloaded", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { view, list } = await openWith([
        meeting({ processState: ProcessState.Transcribing, thumbnailUrl: URL_A, mediaKind: "video" }),
      ]);
      list.mockResolvedValue([
        meeting({
          processState: ProcessState.Transcribing,
          thumbnailUrl: "https://storage.invalid/a/thumbnail.jpg?sig=2", mediaKind: "video",
        }),
      ]);

      await vi.advanceTimersByTimeAsync(10_000);

      expect(list).toHaveBeenCalledTimes(2);
      expect(thumb(view.container).querySelector("img")?.getAttribute("src")).toBe(URL_A);
    } finally {
      vi.useRealTimers();
    }
  });

  it("picks up a preview link that appears while the recording is still processing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { view, list } = await openWith([
        meeting({ processState: ProcessState.Transcribing, thumbnailUrl: null, mediaKind: "video" }),
      ]);
      list.mockResolvedValue([
        meeting({ processState: ProcessState.Transcribing, thumbnailUrl: URL_A, mediaKind: "video" }),
      ]);

      await vi.advanceTimersByTimeAsync(10_000);

      await waitFor(() => expect(thumb(view.container).querySelector("img")?.getAttribute("src")).toBe(URL_A));
    } finally {
      vi.useRealTimers();
    }
  });
});
