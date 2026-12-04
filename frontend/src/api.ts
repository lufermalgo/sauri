import type { SessionUser } from "./session-user";
import type {
  Meeting,
  MeetingListApiResponse,
  MeetingListItem,
  Transcript,
  SpeechTurn,
  MeetingSummary,
  SummaryRequestStatus,
  TranscriptPresentation,
  AttributedTurn,
  EngineAccount,
  EngineCapabilities,
  EngineKeyState,
  EngineModelList,
  EnginePrivacyNotice,
  EngineProbeResult,
  EngineProcess,
  EngineProcessChoice,
  EngineProcessState,
  EngineProvider,
  EngineProviderCreate,
  EngineProviderDeleted,
  EngineProviderUpdate,
  EngineProviderUpdated,
  EngineStatus,
  CustomInstallRequest,
  CustomModelProcess,
  CustomResolveResponse,
  LocalHardware,
  LocalJob,
  LocalModelList,
} from "@sauri/shared-types";
import i18n, { t } from "./i18n";

export interface PlaybackSource {
  source_id: string;
  url: string;
  mime_type: string | null;
  quality_label?: string | null;
  width?: number | null;
  height?: number | null;
  video_offset_ms?: number | null;
}

export type VideoPresence = "muxed" | "separate" | "absent" | "unknown";

export interface PlaybackManifest {
  meeting_id: string;
  duration_seconds: number;
  video_presence: VideoPresence;
  audio_source: PlaybackSource;
  muxed_video_source: PlaybackSource | null;
  video_sources: PlaybackSource[];
}

export interface TimedPassage {
  id: string;
  text: string;
  startMs: number | null;
  endMs: number | null;
  speakerLabel?: string;
  sequence: number;
}

interface TranscriptSegmentResponse {
  id: string;
  text: string;
  start_ms: number | null;
  end_ms: number | null;
  speaker_label?: string;
  sequence: number;
}

interface TranscriptResponse {
  transcript_id: string;
  meeting_id: string;
  language: string;
  provider: string;
  supports_turns: boolean;
  created_at: string;
  segments: TranscriptSegmentResponse[];
  presentation?: TranscriptPresentation;
  turns?: Array<{
    sequence: number;
    speaker_id: string | null;
    speaker_label: string | null;
    start_ms: number;
    end_ms: number;
    text: string;
    word_count: number;
    has_ambiguous: boolean;
    first_word_sequence?: number;
    last_word_sequence?: number;
    corrected?: boolean;
  }>;
}

export type MeetingTranscript = Transcript & {
  segments: TimedPassage[];
  presentation?: TranscriptPresentation;
  turns: Array<SpeechTurn & Partial<AttributedTurn>>;
};

export interface MeetingDiarization {
  speakers: Array<{ id: string; label: string; sequence: number }>;
  assignments: Array<{ turn_id: string; speaker_id: string }>;
}

// Builds the app ships set VITE_API_BASE_URL to "" (same origin as the API); the default only serves the Vite dev
// server and tests, pointing at the desktop API port.
const BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:41750";
export const TOKEN_KEY = "sauri_token";

let localMode = false;

/** True once `detectLocalSession` found the desktop app's local core (its engines come with the app). */
export function isLocalMode(): boolean {
  return localMode;
}

/** Local credentials work only on the portal/API's shared origin, never on the Vite dev origin. */
export function canDetectLocalMode(): boolean {
  return new URL(BASE_URL || "/", window.location.href).origin === window.location.origin;
}

/** Probe before mounting data screens: a stale password token must never reach the local API. */
export async function detectLocalSession(): Promise<SessionUser | null> {
  localMode = false;
  const response = await fetch(`${BASE_URL}/api/v1/local/status`, { credentials: "same-origin", cache: "no-store" });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Error ${response.status}`);
  const status = await response.json();
  if (status.mode !== "local" || status.ready !== true) throw new Error("Local API is not ready");
  localMode = true;
  const me = await fetch(`${BASE_URL}/api/v1/local/me`, { credentials: "same-origin", cache: "no-store" });
  if (!me.ok) throw new Error(`Error ${me.status}`);
  const user = await me.json();
  if (typeof user.name !== "string" || typeof user.email !== "string") throw new Error("Invalid local user");
  return { name: user.name, email: user.email, mode: "local" };
}

export interface LocalStatus {
  ready: boolean;
  processing: number;
  version: string;
  mode: string;
  /** True once the Chrome extension has paired with this Mac. */
  extension_paired: boolean;
}

/** The local core's status (meetings in progress, extension pairing); only in local mode. */
export async function getLocalStatus(): Promise<LocalStatus> {
  const response = await fetch(`${BASE_URL}/api/v1/local/status`, { credentials: "same-origin", cache: "no-store" });
  return handleResponse<LocalStatus>(response);
}

function getAuthHeaders(json = true): HeadersInit {
  const contentType: Record<string, string> = json ? { "Content-Type": "application/json" } : {};
  if (localMode) return contentType;
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) {
    throw new Error("Not authenticated: token not found");
  }
  return {
    Authorization: `Bearer ${token}`,
    ...contentType,
  };
}

function endSessionOn401(response: Response): void {
  if (!localMode && response.status === 401) {
    localStorage.removeItem(TOKEN_KEY);
    window.dispatchEvent(new Event("sauri:unauthorized"));
  }
}

/** Ends the session on 401 and throws "Error <status>" for any other failure. */
function rejectUnlessOk(response: Response): void {
  endSessionOn401(response);
  if (!response.ok) {
    throw new Error(`Error ${response.status}`);
  }
}

async function handleResponse<T>(response: Response): Promise<T> {
  rejectUnlessOk(response);
  return response.json() as Promise<T>;
}

export interface LoginResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
}

export async function login(
  email: string,
  password: string
): Promise<LoginResponse> {
  const response = await fetch(`${BASE_URL}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  return handleResponse<LoginResponse>(response);
}

export interface RecordingUploadData {
  duration_seconds: number;
  meeting_id: string;
  idempotency_key: string;
  capture_origin: "web_upload";
  video_presence: "absent" | "muxed";
  title: string;
  /** The file's last-modified time (ISO-8601), a hint of when it was recorded; the server validates it. */
  recorded_at?: string;
}

/** ISO-8601 of `File.lastModified`, or undefined when the browser gave no usable value (0, negative, out of range). */
export function fileModifiedIso(file: Pick<File, "lastModified">): string | undefined {
  const time = file.lastModified;
  if (!Number.isFinite(time) || time <= 0) return undefined;
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export interface RecordingUploadResult {
  meeting_id: string;
  recording_id: string;
  state: string;
}

export interface UploadProgress {
  loaded: number;
  total: number | null;
}

export async function uploadWithProgress(
  audio: File,
  data: RecordingUploadData,
  onProgress: (progress: UploadProgress) => void
): Promise<RecordingUploadResult> {
  const token = localMode ? null : localStorage.getItem(TOKEN_KEY);
  if (!localMode && !token) throw new Error(t("upload:errors.unauthenticated"));

  const formData = new FormData();
  formData.append("audio", audio);
  formData.append("data", JSON.stringify(data));

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.upload.onprogress = (event) => onProgress({
      loaded: event.loaded,
      total: event.lengthComputable && event.total > 0 ? event.total : null,
    });
    xhr.onload = () => {
      if (!localMode && xhr.status === 401) {
        localStorage.removeItem(TOKEN_KEY);
        window.dispatchEvent(new Event("sauri:unauthorized"));
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(t("upload:errors.http", { status: xhr.status })));
        return;
      }
      try {
        const result: unknown = JSON.parse(xhr.responseText);
        if (
          !result || typeof result !== "object" ||
          !("meeting_id" in result) || typeof result.meeting_id !== "string" || !result.meeting_id.trim() ||
          !("recording_id" in result) || typeof result.recording_id !== "string" || !result.recording_id.trim() ||
          !("state" in result) || typeof result.state !== "string" || !result.state.trim()
        ) throw new Error("Invalid upload response");
        resolve({ meeting_id: result.meeting_id, recording_id: result.recording_id, state: result.state });
      } catch {
        reject(new Error(t("upload:errors.invalidResponse")));
      }
    };
    xhr.onerror = () => reject(new Error(t("upload:errors.network")));
    xhr.ontimeout = () => reject(new Error(t("upload:errors.timeout")));
    xhr.onabort = () => reject(new Error(t("upload:errors.aborted")));
    xhr.open("POST", `${BASE_URL}/api/v1/ingestion/upload`);
    if (!localMode) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.send(formData);
  });
}

export async function uploadRecording(
  audio: File,
  data: RecordingUploadData
): Promise<RecordingUploadResult> {
  const headers = getAuthHeaders(false);

  const formData = new FormData();
  formData.append("audio", audio);
  formData.append("data", JSON.stringify(data));

  const response = await fetch(`${BASE_URL}/api/v1/ingestion/upload`, {
    method: "POST",
    headers,
    body: formData,
  });
  return handleResponse<RecordingUploadResult>(response);
}

export async function registerMeeting(meetLink: string): Promise<Meeting> {
  const response = await fetch(`${BASE_URL}/api/v1/meetings`, {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ meet_link: meetLink }),
  });
  return handleResponse<Meeting>(response);
}

export interface MeetingState {
  meetingId: string;
  processState: string;
  failureCause?: string | null;
}

interface MeetingStateResponse {
  meeting_id: string;
  process_state: string;
  failure_cause?: string | null;
}

export async function getMeeting(meetingId: string): Promise<MeetingState> {
  const response = await fetch(
    `${BASE_URL}/api/v1/meetings/${encodeURIComponent(meetingId)}`,
    { method: "GET", headers: getAuthHeaders() }
  );
  const meeting = await handleResponse<MeetingStateResponse>(response);
  return {
    meetingId: meeting.meeting_id,
    processState: meeting.process_state,
    failureCause: meeting.failure_cause,
  };
}

export async function listMeetings(): Promise<MeetingListItem[]> {
  const response = await fetch(`${BASE_URL}/api/v1/meetings`, {
    method: "GET",
    headers: getAuthHeaders(),
  });
  const meetings = await handleResponse<MeetingListApiResponse[]>(response);
  return meetings.map((meeting) => ({
    id: meeting.meeting_id,
    meetLink: meeting.meet_link,
    origin: meeting.origin,
    processState: meeting.process_state,
    failureCause: meeting.failure_cause,
    createdAt: meeting.created_at,
    recordedAt: meeting.recorded_at ?? meeting.created_at,
    recordedAtSource: meeting.recorded_at_source ?? null,
    title: meeting.title,
    durationSeconds: meeting.duration_seconds ?? null,
    speakerCount: meeting.speaker_count ?? null,
    summaryTopic: meeting.summary_topic ?? null,
    thumbnailUrl: meeting.thumbnail_url ?? null,
    mediaKind: meeting.media_kind ?? null,
  }));
}

export async function getPlaybackManifest(
  meetingId: string
): Promise<PlaybackManifest> {
  const response = await fetch(
    `${BASE_URL}/api/v1/meetings/${encodeURIComponent(meetingId)}/playback`,
    {
      method: "GET",
      headers: getAuthHeaders(),
    }
  );
  return handleResponse<PlaybackManifest>(response);
}

export interface MediaDownloadLink {
  url: string;
  filename: string;
  expires_in_seconds: number;
}

/** A short-lived signed link that makes the browser save the recording's video (audio when it has none). */
export async function getMediaDownloadLink(meetingId: string): Promise<MediaDownloadLink> {
  const response = await fetch(
    `${BASE_URL}/api/v1/meetings/${encodeURIComponent(meetingId)}/media-download`,
    { method: "GET", headers: getAuthHeaders() }
  );
  return handleResponse<MediaDownloadLink>(response);
}

interface MeetingSummaryResponse {
  summary_id: string;
  meeting_id: string;
  template_id: string;
  template_name: string;
  template_version: number;
  topic: string;
  schema_version?: number;
  key_points: Array<string | {
    text: string;
    sources: Array<{ passage_id: string; start_ms: number; end_ms: number }>;
  } | {
    title: string;
    items: Array<{ text: string; sub_items?: string[] }>;
    sources: Array<{ passage_id: string; start_ms: number; end_ms: number }>;
  }>;
  conclusion?: string | null;
  review_state: "draft";
  generation: number;
  created_at: string;
  updated_at: string;
}

interface SummaryRequestStatusResponse {
  event_id: string;
  generation: number;
  status: SummaryRequestStatus["status"];
  failure_cause?: string | null;
  requested_at?: string | null;
  started_at?: string | null;
}

function mapSummaryRequest(request: SummaryRequestStatusResponse): SummaryRequestStatus {
  return {
    eventId: request.event_id,
    generation: request.generation,
    status: request.status,
    failureCause: request.failure_cause,
    requestedAt: request.requested_at,
    startedAt: request.started_at,
  };
}

export async function getMeetingSummary(meetingId: string): Promise<MeetingSummary | null> {
  const response = await fetch(
    `${BASE_URL}/api/v1/meetings/${encodeURIComponent(meetingId)}/summary`,
    { method: "GET", headers: getAuthHeaders() },
  );
  if (response.status === 404) return null;
  const summary = await handleResponse<MeetingSummaryResponse>(response);
  return {
    summaryId: summary.summary_id,
    meetingId: summary.meeting_id,
    templateId: summary.template_id,
    templateName: summary.template_name,
    templateVersion: summary.template_version,
    topic: summary.topic,
    schemaVersion: summary.schema_version === 2 ? 2 : 1,
    keyPoints: summary.key_points.map((point) => {
      if (typeof point === "string") return point;
      const sources = point.sources.map((source) => ({
        passageId: source.passage_id, startMs: source.start_ms, endMs: source.end_ms,
      }));
      if ("title" in point) {
        return {
          title: point.title,
          items: point.items.map((item) => ({ text: item.text, subItems: item.sub_items ?? [] })),
          sources,
        };
      }
      return { text: point.text, sources };
    }),
    conclusion: summary.conclusion ?? null,
    reviewState: summary.review_state,
    generation: summary.generation,
    createdAt: summary.created_at,
    updatedAt: summary.updated_at,
  };
}

/** Explicitly runs the transcription of a meeting again (a failed one included). Throws on any non-2xx answer. */
export async function regenerateTranscription(meetingId: string): Promise<void> {
  const response = await fetch(
    `${BASE_URL}/api/v1/meetings/${encodeURIComponent(meetingId)}/regenerate`,
    {
      method: "POST",
      headers: { ...getAuthHeaders(), "Idempotency-Key": newIdempotencyKey() },
      body: JSON.stringify({ stage: "transcription" }),
    },
  );
  rejectUnlessOk(response);
}

export async function getLatestSummaryRequest(meetingId: string): Promise<SummaryRequestStatus | null> {
  const response = await fetch(
    `${BASE_URL}/api/v1/meetings/${encodeURIComponent(meetingId)}/summary-requests/latest`,
    { method: "GET", headers: getAuthHeaders() },
  );
  if (response.status === 404) return null;
  return mapSummaryRequest(await handleResponse<SummaryRequestStatusResponse>(response));
}

export async function requestMeetingSummary(meetingId: string): Promise<SummaryRequestStatus> {
  const response = await fetch(
    `${BASE_URL}/api/v1/meetings/${encodeURIComponent(meetingId)}/summary-requests`,
    { method: "POST", headers: getAuthHeaders(), body: JSON.stringify({}) },
  );
  return mapSummaryRequest(await handleResponse<SummaryRequestStatusResponse>(response));
}

export async function getTranscript(meetingId: string): Promise<MeetingTranscript> {
  const response = await fetch(
    `${BASE_URL}/api/v1/meetings/${encodeURIComponent(meetingId)}/transcript`,
    {
      method: "GET",
      headers: getAuthHeaders(),
    }
  );
  const transcript = await handleResponse<TranscriptResponse>(response);
  const segments = transcript.segments.map((segment) => {
    const hasValidTiming =
      segment.start_ms !== null &&
      segment.end_ms !== null &&
      Number.isFinite(segment.start_ms) &&
      Number.isFinite(segment.end_ms) &&
      segment.start_ms >= 0 &&
      segment.end_ms > segment.start_ms;

    return {
      id: segment.id,
      text: segment.text,
      sequence: segment.sequence,
      startMs: hasValidTiming ? segment.start_ms : null,
      endMs: hasValidTiming ? segment.end_ms : null,
      ...(segment.speaker_label === undefined ? {} : { speakerLabel: segment.speaker_label }),
    };
  });
  const turns: SpeechTurn[] = segments.flatMap((segment) => {
    if (segment.startMs === null || segment.endMs === null) return [];
    return [{
      id: segment.id,
      transcriptId: transcript.transcript_id,
      text: segment.text,
      startMs: segment.startMs,
      endMs: segment.endMs,
      sequence: segment.sequence,
    }];
  });

  return {
    id: transcript.transcript_id,
    meetingId: transcript.meeting_id,
    language: transcript.language,
    provider: transcript.provider,
    supportsTurns: transcript.supports_turns,
    createdAt: transcript.created_at,
    segments,
    presentation: transcript.presentation ?? "segments",
    turns: transcript.presentation === "words" ? (transcript.turns ?? []).map((turn) => ({
      id: `${transcript.transcript_id}:turn:${turn.sequence}`,
      transcriptId: transcript.transcript_id,
      sequence: turn.sequence,
      speakerId: turn.speaker_id,
      speakerLabel: turn.speaker_label,
      startMs: turn.start_ms,
      endMs: turn.end_ms,
      text: turn.text,
      wordCount: turn.word_count,
      hasAmbiguous: turn.has_ambiguous,
      ...(turn.first_word_sequence === undefined ? {} : {
        firstWordSequence: turn.first_word_sequence,
        lastWordSequence: turn.last_word_sequence,
      }),
      corrected: turn.corrected ?? false,
    })) : turns,
  };
}

export async function getDiarization(meetingId: string): Promise<MeetingDiarization> {
  const response = await fetch(
    `${BASE_URL}/api/v1/meetings/${encodeURIComponent(meetingId)}/diarization`,
    { method: "GET", headers: getAuthHeaders() }
  );
  return handleResponse<MeetingDiarization>(response);
}

export type SpeakerDisposition = "confirmed" | "named" | "corrected";

export interface SpeakerReviewItem {
  speakerId: string;
  currentLabel: string;
  attributionState: string;
  disposition: SpeakerDisposition | null;
  expectedVersion: number;
}

export interface SpeakerReview {
  reviewId: string;
  revisionId: string;
  status: "pending" | "complete";
  items: SpeakerReviewItem[];
  labelsBySpeakerId: Record<string, string>;
}

interface SpeakerReviewItemResponse {
  speaker_id: string;
  current_label: string;
  attribution_state: string;
  disposition: SpeakerDisposition | null;
  version: number;
}

interface SpeakerReviewResponse {
  review_id: string;
  revision_id: string | number;
  status: "pending" | "complete";
  items: SpeakerReviewItemResponse[];
  labels_by_speaker_id?: Record<string, string>;
}

export interface SpeakerDispositionRequest {
  disposition: SpeakerDisposition;
  label?: string;
  expectedVersion: number;
  /** One key per user action; resend the same key when retrying that action. */
  idempotencyKey: string;
}

export type SpeakerReviewFailure = "conflict" | "not_found";

/** Raised for the review responses the user must act on: a stale revision (409) or a missing meeting (404). */
export class SpeakerReviewRequestError extends Error {
  readonly reason: SpeakerReviewFailure;

  constructor(reason: SpeakerReviewFailure) {
    super(reason === "conflict" ? t("speakerReview:conflict") : t("speakerReview:notFound"));
    this.name = "SpeakerReviewRequestError";
    this.reason = reason;
  }
}

export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

function speakerReviewUrl(meetingId: string): string {
  return `${BASE_URL}/api/v1/meetings/${encodeURIComponent(meetingId)}/speaker-review`;
}

async function handleSpeakerReviewResponse(response: Response): Promise<SpeakerReview> {
  if (response.status === 404) throw new SpeakerReviewRequestError("not_found");
  if (response.status === 409) throw new SpeakerReviewRequestError("conflict");
  const review = await handleResponse<SpeakerReviewResponse>(response);
  return {
    reviewId: review.review_id,
    revisionId: String(review.revision_id),
    status: review.status,
    items: review.items.map((item) => ({
      speakerId: item.speaker_id,
      currentLabel: item.current_label,
      attributionState: item.attribution_state,
      disposition: item.disposition,
      expectedVersion: item.version,
    })),
    labelsBySpeakerId: review.labels_by_speaker_id ?? {},
  };
}

export async function getSpeakerReview(meetingId: string): Promise<SpeakerReview> {
  const response = await fetch(speakerReviewUrl(meetingId), { method: "GET", headers: getAuthHeaders() });
  return handleSpeakerReviewResponse(response);
}

export async function submitSpeakerDisposition(
  meetingId: string,
  revisionId: string,
  speakerId: string,
  request: SpeakerDispositionRequest
): Promise<SpeakerReview> {
  const response = await fetch(
    `${speakerReviewUrl(meetingId)}/revisions/${encodeURIComponent(revisionId)}/speakers/${encodeURIComponent(speakerId)}`,
    {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify({
        disposition: request.disposition,
        ...(request.label === undefined ? {} : { label: request.label }),
        expected_version: request.expectedVersion,
        idempotency_key: request.idempotencyKey,
      }),
    }
  );
  return handleSpeakerReviewResponse(response);
}

/** Who said a paragraph: an existing speaker of the meeting, or a new one by name. */
export type ParagraphSpeakerTarget = { speakerId: string } | { newSpeakerLabel: string };

export async function reassignParagraphSpeaker(
  meetingId: string,
  revisionId: string,
  words: { first: number; last: number },
  target: ParagraphSpeakerTarget
): Promise<{ speakerId: string; createdSpeaker: boolean }> {
  const response = await fetch(
    `${speakerReviewUrl(meetingId)}/revisions/${encodeURIComponent(revisionId)}/words`,
    {
      method: "PUT",
      headers: getAuthHeaders(),
      body: JSON.stringify({
        first_word_sequence: words.first,
        last_word_sequence: words.last,
        ...("speakerId" in target ? { speaker_id: target.speakerId } : { new_speaker_label: target.newSpeakerLabel }),
      }),
    }
  );
  if (response.status === 404) throw new SpeakerReviewRequestError("not_found");
  if (response.status === 409) throw new SpeakerReviewRequestError("conflict");
  const body = await handleResponse<{ speaker_id: string; created_speaker: boolean }>(response);
  return { speakerId: body.speaker_id, createdSpeaker: body.created_speaker };
}

export async function renameMeeting(
  meetingId: string,
  title: string
): Promise<{ meetingId: string; title: string }> {
  const response = await fetch(`${BASE_URL}/api/v1/meetings/${encodeURIComponent(meetingId)}`, {
    method: "PATCH",
    headers: getAuthHeaders(),
    body: JSON.stringify({ title }),
  });
  const renamed = await handleResponse<{ meeting_id: string; title: string }>(response);
  return { meetingId: renamed.meeting_id, title: renamed.title };
}

export async function deleteMeeting(meetingId: string): Promise<void> {
  const response = await fetch(`${BASE_URL}/api/v1/meetings/${encodeURIComponent(meetingId)}`, {
    method: "DELETE",
    headers: getAuthHeaders(),
  });
  if (!response.ok) {
    // handleResponse clears the session on 401 and throws "Error <status>".
    await handleResponse<never>(response);
  }
}

/** A summary template owned by the signed-in user. Edits apply to future summaries only. */
export interface SummaryTemplate {
  id: string;
  name: string;
  instructions: string;
  categoryId: string | null;
  version: number;
  isDefault: boolean;
  /** Note shown while the starter template is unedited. */
  provenance: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TemplateCategory {
  id: string;
  name: string;
  createdAt: string;
}

export interface TemplateInput {
  name: string;
  instructions: string;
  categoryId: string | null;
}

interface TemplateResponse {
  id: string;
  name: string;
  instructions: string;
  category_id: string | null;
  version: number;
  is_default: boolean;
  provenance?: string | null;
  created_at: string;
  updated_at: string;
}

interface TemplateCategoryResponse {
  id: string;
  name: string;
  created_at: string;
}

function mapTemplate(template: TemplateResponse): SummaryTemplate {
  return {
    id: template.id,
    name: template.name,
    instructions: template.instructions,
    categoryId: template.category_id,
    version: template.version,
    isDefault: template.is_default,
    provenance: template.provenance ?? null,
    createdAt: template.created_at,
    updatedAt: template.updated_at,
  };
}

function mapTemplateCategory(category: TemplateCategoryResponse): TemplateCategory {
  return { id: category.id, name: category.name, createdAt: category.created_at };
}

export async function listTemplates(): Promise<SummaryTemplate[]> {
  const response = await fetch(`${BASE_URL}/api/v1/templates`, { method: "GET", headers: getAuthHeaders() });
  return (await handleResponse<TemplateResponse[]>(response)).map(mapTemplate);
}

export async function getTemplate(templateId: string): Promise<SummaryTemplate> {
  const response = await fetch(
    `${BASE_URL}/api/v1/templates/${encodeURIComponent(templateId)}`,
    { method: "GET", headers: getAuthHeaders() },
  );
  return mapTemplate(await handleResponse<TemplateResponse>(response));
}

export async function createTemplate(input: TemplateInput): Promise<SummaryTemplate> {
  const response = await fetch(`${BASE_URL}/api/v1/templates`, {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ name: input.name, instructions: input.instructions, category_id: input.categoryId }),
  });
  return mapTemplate(await handleResponse<TemplateResponse>(response));
}

/** Sends only the fields present in `changes`; an absent field is left untouched by the API. */
export async function updateTemplate(
  templateId: string,
  changes: Partial<TemplateInput>,
): Promise<SummaryTemplate> {
  const body: Record<string, string | null> = {};
  if (changes.name !== undefined) body.name = changes.name;
  if (changes.instructions !== undefined) body.instructions = changes.instructions;
  if (changes.categoryId !== undefined) body.category_id = changes.categoryId;
  const response = await fetch(`${BASE_URL}/api/v1/templates/${encodeURIComponent(templateId)}`, {
    method: "PATCH",
    headers: getAuthHeaders(),
    body: JSON.stringify(body),
  });
  return mapTemplate(await handleResponse<TemplateResponse>(response));
}

export async function listTemplateCategories(): Promise<TemplateCategory[]> {
  const response = await fetch(`${BASE_URL}/api/v1/templates/categories`, {
    method: "GET",
    headers: getAuthHeaders(),
  });
  return (await handleResponse<TemplateCategoryResponse[]>(response)).map(mapTemplateCategory);
}

export async function createTemplateCategory(name: string): Promise<TemplateCategory> {
  const response = await fetch(`${BASE_URL}/api/v1/templates/categories`, {
    method: "POST",
    headers: getAuthHeaders(),
    body: JSON.stringify({ name }),
  });
  return mapTemplateCategory(await handleResponse<TemplateCategoryResponse>(response));
}

export async function setDefaultTemplate(templateId: string): Promise<void> {
  const response = await fetch(`${BASE_URL}/api/v1/templates/default`, {
    method: "PUT",
    headers: getAuthHeaders(),
    body: JSON.stringify({ template_id: templateId }),
  });
  rejectUnlessOk(response);
}

// --- Engines: external providers, their keys and the connection test (/api/v1/engines) ---

/** A refused engines request: the HTTP status, the API's machine code (`detail`) and the figures it
 * sent along (`needed_bytes`, `free_bytes`, `processes`, `job_id`), when it sent them. */
export class EnginesApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly figures: Readonly<Record<string, unknown>>;

  constructor(status: number, code: string | null, figures: Record<string, unknown> = {}) {
    super(`Error ${status}`);
    this.name = "EnginesApiError";
    this.status = status;
    this.code = code;
    this.figures = figures;
  }
}

async function enginesRequest<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`${BASE_URL}/api/v1/engines${path}`, {
    method,
    headers: getAuthHeaders(),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  endSessionOn401(response);
  if (!response.ok) {
    let code: string | null = null;
    let figures: Record<string, unknown> = {};
    try {
      const { detail, ...rest } = (await response.json()) as { detail?: unknown } & Record<string, unknown>;
      if (typeof detail === "string") code = detail;
      figures = rest;
    } catch {
      // The body is not JSON: the status alone describes the failure.
    }
    throw new EnginesApiError(response.status, code, figures);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

const providerPath = (providerId: string) => `/providers/${encodeURIComponent(providerId)}`;

export function getEngineCapabilities(): Promise<EngineCapabilities> {
  return enginesRequest("/capabilities");
}

export function listEngineProviders(): Promise<EngineProvider[]> {
  return enginesRequest("/providers");
}

export function getEngineProvider(providerId: string): Promise<EngineProvider> {
  return enginesRequest(providerPath(providerId));
}

export function createEngineProvider(input: EngineProviderCreate): Promise<EngineProvider> {
  return enginesRequest("/providers", "POST", input);
}

export function updateEngineProvider(providerId: string, changes: EngineProviderUpdate): Promise<EngineProviderUpdated> {
  return enginesRequest(providerPath(providerId), "PATCH", changes);
}

export function deleteEngineProvider(providerId: string): Promise<EngineProviderDeleted> {
  return enginesRequest(providerPath(providerId), "DELETE");
}

/** Sends a key to the API once; the answer never carries it back, only its last four characters. */
export function putEngineKey(providerId: string, key: string): Promise<EngineKeyState> {
  return enginesRequest(`${providerPath(providerId)}/key`, "PUT", { key });
}

export function deleteEngineKey(providerId: string): Promise<EngineKeyState> {
  return enginesRequest(`${providerPath(providerId)}/key`, "DELETE");
}

// ChatGPT plan: sign in with the account (no key). Polling is the portal's job: one call per interval.
export function getEngineAccount(providerId: string): Promise<EngineAccount> {
  return enginesRequest(`${providerPath(providerId)}/account`);
}

export function startEngineAccount(providerId: string): Promise<EngineAccount> {
  return enginesRequest(`${providerPath(providerId)}/account/start`, "POST");
}

export function pollEngineAccount(providerId: string): Promise<EngineAccount> {
  return enginesRequest(`${providerPath(providerId)}/account/poll`, "POST");
}

export function disconnectEngineAccount(providerId: string): Promise<EngineAccount> {
  return enginesRequest(`${providerPath(providerId)}/account`, "DELETE");
}

/** `capability: "summary"` also checks the model chosen for summaries with the real summary schema. */
export function testEngineProvider(providerId: string, capability?: EngineProcess): Promise<EngineProbeResult> {
  return enginesRequest(`${providerPath(providerId)}/test`, "POST", capability ? { capability } : undefined);
}

// --- Engines: the engine and model chosen for each process, privacy notices and local models ---

export function listEngineProcesses(): Promise<EngineProcessState[]> {
  return enginesRequest("/processes");
}

/**
 * The notice the person must accept before `providerId` serves `capability`, written in the portal's
 * language; it carries its version, which is the same in every language.
 */
export function getEnginePrivacyNotice(capability: EngineProcess, providerId: string): Promise<EnginePrivacyNotice> {
  const params = new URLSearchParams({ provider_id: providerId, lang: i18n.language });
  return enginesRequest(`/processes/${capability}/notice?${params}`);
}

export function putEngineProcess(capability: EngineProcess, choice: EngineProcessChoice): Promise<EngineProcessState> {
  return enginesRequest(`/processes/${capability}`, "PUT", choice);
}

/** Live model catalog of a provider for one process; `refresh` skips the 24 hour cache ("Volver a pedir"). */
export function listEngineModels(providerId: string, capability: EngineProcess, refresh = false): Promise<EngineModelList> {
  const query = `capability=${capability}${refresh ? "&refresh=true" : ""}`;
  return enginesRequest(`${providerPath(providerId)}/models?${query}`);
}

export function getEngineStatus(): Promise<EngineStatus> {
  return enginesRequest("/status");
}

export function getLocalHardware(): Promise<LocalHardware> {
  return enginesRequest("/local/hardware");
}

export function listLocalModels(): Promise<LocalModelList> {
  return enginesRequest("/local/models");
}

const localModelPath = (modelId: string) => `/local/models/${encodeURIComponent(modelId)}`;

export function installLocalModel(modelId: string): Promise<LocalJob> {
  return enginesRequest(`${localModelPath(modelId)}/install`, "POST");
}

export function verifyLocalModel(modelId: string): Promise<LocalJob> {
  return enginesRequest(`${localModelPath(modelId)}/verify`, "POST");
}

export function removeLocalModel(modelId: string): Promise<void> {
  return enginesRequest(localModelPath(modelId), "DELETE");
}

/** Starts a run that recognizes the models already on this computer (installed by hand or earlier). */
export function adoptLocalModels(): Promise<LocalJob> {
  return enginesRequest("/local/adopt", "POST");
}

/** Pins a Hugging Face repository (or file URL) to a commit and lists the files `process` can use. */
export function resolveCustomModel(process: CustomModelProcess, source: string): Promise<CustomResolveResponse> {
  return enginesRequest("/local/custom/resolve", "POST", { process, source });
}

/** Starts installing one custom file (the host reads its size and hash again); poll the job like any install. */
export function installCustomModel(request: CustomInstallRequest): Promise<LocalJob> {
  const { process, repo, revision, file } = request;
  return enginesRequest("/local/custom/install", "POST", { process, repo, revision, file });
}

export function getLocalJob(jobId: string): Promise<LocalJob> {
  return enginesRequest(`/local/jobs/${encodeURIComponent(jobId)}`);
}

export function cancelLocalJob(jobId: string): Promise<LocalJob> {
  return enginesRequest(`/local/jobs/${encodeURIComponent(jobId)}/cancel`, "POST");
}
