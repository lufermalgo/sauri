import { useSyncExternalStore } from "react";
import { ProcessState } from "@sauri/shared-types";
import type { MeetingListItem } from "@sauri/shared-types";

/**
 * The library's sources in the side panel: every recording, the ones still being worked on, the ones that failed
 * and the audio-only ones. The choice lives for the visit (not stored), shared by the side panel and the list.
 */
export type LibrarySource = "all" | "processing" | "failed" | "audio";

export const LIBRARY_SOURCES: readonly LibrarySource[] = ["all", "processing", "failed", "audio"];

const PROCESSING: ReadonlySet<ProcessState> = new Set([
  ProcessState.Queued, ProcessState.Joining, ProcessState.Recording, ProcessState.Transcribing,
]);

export function matchesSource(item: MeetingListItem, source: LibrarySource): boolean {
  switch (source) {
    case "processing": return PROCESSING.has(item.processState);
    case "failed": return item.processState === ProcessState.Failed;
    case "audio": return item.mediaKind === "audio";
    default: return true;
  }
}

export type SourceCounts = Record<LibrarySource, number>;

export function countSources(items: readonly MeetingListItem[]): SourceCounts {
  const counts: SourceCounts = { all: 0, processing: 0, failed: 0, audio: 0 };
  for (const item of items) for (const source of LIBRARY_SOURCES) if (matchesSource(item, source)) counts[source] += 1;
  return counts;
}

let current: LibrarySource = "all";
let counts: SourceCounts | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit() {
  listeners.forEach((listener) => listener());
}

export function setLibrarySource(source: LibrarySource): void {
  if (source === current) return;
  current = source;
  emit();
}

/** Called by the list each time its recordings change; the side panel shows the counts. */
export function publishSourceCounts(items: readonly MeetingListItem[]): void {
  const next = countSources(items);
  if (counts && LIBRARY_SOURCES.every((source) => counts![source] === next[source])) return;
  counts = next;
  emit();
}

export function useLibrarySource(): LibrarySource {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

export function useSourceCounts(): SourceCounts | null {
  return useSyncExternalStore(subscribe, () => counts, () => counts);
}

/** Tests start from a clean visit. */
export function resetLibrarySources(): void {
  current = "all";
  counts = null;
  emit();
}
