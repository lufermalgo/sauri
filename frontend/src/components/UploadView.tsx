import { useEffect, useRef, useState } from "react";
import type { DragEvent } from "react";
import { fileModifiedIso, uploadWithProgress } from "../api";
import type { RecordingUploadData, UploadProgress } from "../api";
import { durationText, fileSizeText, transferredText } from "../upload-format";
import { onUploadFileOffered, takeUploadFile } from "../upload-drop";
import { Button, Card, Dialog, ProgressBar } from "./ui";
import "../styles/upload.css";
import { useT } from "../i18n";

interface SelectedRecording {
  file: File;
  objectUrl: string;
  meetingId: string;
  idempotencyKey: string;
  data: RecordingUploadData | null;
}

interface UploadViewProps {
  onUploaded: (meetingId: string) => void;
  onBack: () => void;
}

function UploadIcon() {
  return (
    <svg className="upload-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
      strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M12 16V5" />
      <path d="m7 10 5-5 5 5" />
      <path d="M5 19h14" />
    </svg>
  );
}

function FileIcon({ video }: { video: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {video ? (
        <>
          <rect x="3" y="6" width="13" height="12" rx="2.5" />
          <path d="m16 10.5 5-3v9l-5-3z" />
        </>
      ) : (
        <path d="M5 10v4M9 7v10M13 4v16M17 8v8M21 11v2" />
      )}
    </svg>
  );
}

export function UploadView({ onUploaded, onBack }: UploadViewProps) {
  const { t } = useT();
  const [recording, setRecording] = useState<SelectedRecording | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  const objectUrl = recording?.objectUrl;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }, [objectUrl]);

  // A file dropped anywhere in the window opened this sheet (or landed while it is open): take it.
  const uploadingRef = useRef(uploading);
  uploadingRef.current = uploading;
  useEffect(() => {
    const take = () => {
      if (uploadingRef.current) return;
      const file = takeUploadFile();
      if (file) selectFile(file);
    };
    take();
    return onUploadFileOffered(take);
  }, []);

  // Single entry point for both the file input and drag-and-drop.
  /** Keeps what the browser read from the selected file: its real duration and whether it has a picture. */
  function acceptMetadata(media: HTMLVideoElement) {
    if (!recording) return;
    if (!Number.isFinite(media.duration) || media.duration <= 0) {
      setError(t("upload:errors.invalidDuration"));
      return;
    }
    setRecording({ ...recording, data: {
      duration_seconds: Math.ceil(media.duration),
      meeting_id: recording.meetingId,
      idempotency_key: recording.idempotencyKey,
      capture_origin: "web_upload",
      video_presence: media.videoWidth > 0 ? "muxed" : "absent",
      title: recording.file.name,
      recorded_at: fileModifiedIso(recording.file),
    } });
    setError(null);
  }

  function selectFile(file: File | undefined) {
    setRecording(file ? {
      file,
      objectUrl: URL.createObjectURL(file),
      meetingId: crypto.randomUUID(),
      idempotencyKey: crypto.randomUUID(),
      data: null,
    } : null);
    setProgress(null);
    setError(null);
  }

  function handleDragOver(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    if (!uploading) setDragging(true);
  }

  function handleDrop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setDragging(false);
    if (uploading) return;
    selectFile(event.dataTransfer.files[0]);
  }

  async function submitUpload() {
    if (!recording?.data || uploading) return;
    setUploading(true);
    setError(null);
    setProgress({ loaded: 0, total: null });
    try {
      const result = await uploadWithProgress(recording.file, recording.data, (next) => {
        if (mounted.current) setProgress(next);
      });
      // The server confirms which meeting was created; trust it over the local id.
      if (mounted.current) onUploaded(result.meeting_id);
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : t("upload:errors.failed"));
    } finally {
      if (mounted.current) setUploading(false);
    }
  }

  const percent = progress?.total ? Math.floor(progress.loaded * 100 / progress.total) : undefined;
  const canRetry = Boolean(error && recording?.data && !uploading);

  // A sheet over the library (DESIGN.md 6, Subir); it cannot be dismissed while the file is on its way.
  return (
    <Dialog title={t("upload:heading")} closeLabel={t("upload:close")} onClose={() => { if (!uploading) onBack(); }}
      initialFocus={() => document.querySelector<HTMLElement>(".upload-file-input")}>
      <div className="upload-body upload-sheet">
      <p className="upload-intro">{t("upload:intro")}</p>

      <Card
        className={`upload-dropzone${dragging ? " upload-dropzone--active" : ""}`}
        onDragOver={handleDragOver}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        data-testid="upload-dropzone"
      >
        <span className="upload-dropzone-icon"><UploadIcon /></span>
        <p className="upload-dropzone-title">{t("upload:dropTitle")}</p>
        <p className="upload-dropzone-hint">{t("upload:dropHint")}</p>
        <label className="ui-button ui-button--primary ui-button--md ui-button--capsule upload-pick">
          {t("upload:fileLabel")}
          <input
            className="upload-file-input"
            type="file"
            accept="audio/*,video/*"
            disabled={uploading}
            onChange={(event) => selectFile(event.currentTarget.files?.[0])}
          />
        </label>
      </Card>

      {recording && (
        <Card className="upload-selected" aria-label={t("upload:selectedFileHeading")}>
          <span className="upload-file-icon" aria-hidden="true">
            {/* What the browser found decides (an audio-only WebM is typed video/webm); the type only until then. */}
            <FileIcon video={recording.data ? recording.data.video_presence === "muxed" : recording.file.type.startsWith("video/")} />
          </span>
          <div className="upload-file">
            <p className="upload-file-name">{recording.file.name}</p>
            <p className="upload-file-size">
              <span>{fileSizeText(recording.file.size)}</span>
              {recording.data && <span>{` · ${durationText(recording.data.duration_seconds)}`}</span>}
            </p>
            {!recording.data && !error && <p role="status" className="upload-note">{t("upload:readingMetadata")}</p>}
          </div>
          <video
            key={recording.objectUrl}
            src={recording.objectUrl}
            preload="metadata"
            hidden
            onLoadedMetadata={(event) => {
              const media = event.currentTarget;
              // Chrome's recorder (the extension, and Sauri's own downloads of it) writes WebM with no duration in
              // its header, so the browser reports Infinity until it reads to the end: seek there and wait for it.
              if (media.duration === Infinity) {
                media.currentTime = Number.MAX_SAFE_INTEGER;
                return;
              }
              acceptMetadata(media);
            }}
            onDurationChange={(event) => {
              const media = event.currentTarget;
              if (!recording.data && Number.isFinite(media.duration) && media.duration > 0) acceptMetadata(media);
            }}
            onSeeked={(event) => {
              // The seek to the end finished without a duration: the file really has none.
              if (!recording.data && !Number.isFinite(event.currentTarget.duration)) {
                setError(t("upload:errors.invalidDuration"));
              }
            }}
            onError={() => setError(t("upload:errors.unreadableRecording"))}
          />
          <div className="upload-actions">
            <Button variant="ghost" size="sm" className="ui-button--capsule" onClick={() => selectFile(undefined)} disabled={uploading}>
              {t("upload:remove")}
            </Button>
            {!canRetry && (
              <Button variant="primary" size="sm" className="ui-button--capsule" onClick={submitUpload} disabled={!recording.data || uploading}>
                {uploading ? t("upload:uploading") : t("upload:submit")}
              </Button>
            )}
          </div>
        </Card>
      )}

      {progress && uploading && (
        <Card className="upload-progress" aria-label={t("upload:progressSectionLabel")}>
          <div className="upload-progress-head">
            <span className="upload-progress-title">{t("upload:transferHeading")}</span>
            <span role="status" className="upload-progress-figures">
              {progress.total && percent !== undefined
                ? transferredText(progress.loaded, progress.total, percent)
                : t("upload:bytesSent", { bytes: progress.loaded })}
            </span>
          </div>
          <ProgressBar label={t("upload:progressLabel")} max={100} value={percent} />
          <p className="upload-note">
            {percent === 100 ? t("upload:awaitingConfirmation") : t("upload:transferHelp")}
          </p>
        </Card>
      )}

      {error && (
        <Card className="upload-error" role="alert">
          <p className="upload-error-text">
            <strong>{t("upload:errorHeading")}</strong>{" "}{error}
          </p>
          {canRetry && <Button variant="secondary" size="sm" className="upload-retry" onClick={submitUpload}>{t("upload:retry")}</Button>}
        </Card>
      )}
      <div className="upload-sheet-actions">
        <Button variant="ghost" size="sm" className="ui-button--capsule upload-back" onClick={onBack} disabled={uploading}>
          {t("upload:back")}
        </Button>
      </div>
      </div>
    </Dialog>
  );
}
