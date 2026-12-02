import React, { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Maximize, Minimize, Pause, Play, Volume1, Volume2, VolumeX } from "lucide-react";
import { Icon, Menu, MenuItem, Popover, Skeleton, SkeletonLines } from "./ui";
import { formatClock } from "./ui/TimeChip";
import "../styles/meeting.css";
import { SpeakerTimeline, type TimelineTurn } from "./SpeakerTimeline";
import type { PlaybackManifest } from "../api";
import {
  PlaybackController,
  type MediaSourceOption,
  type PlaybackState,
} from "./PlaybackController";
import { useT } from "../i18n";
import { formatNumber } from "../i18n/format";

interface MeetingPlaybackViewProps {
  timelineTurns?: TimelineTurn[];
  keyPointTimes?: number[];
  manifest: PlaybackManifest | null;
  loading: boolean;
  error: string | null;
  /** The meeting is still being recorded: no recording to load yet, which is not an error. */
  recordingInProgress?: boolean;
  onRefreshManifest?: (currentTimeMs: number) => Promise<PlaybackManifest>;
  onSeekToReady?: (seekTo: ((timeMs: number, play?: boolean) => void) | undefined) => void;
  onPlayIntervalReady?: (playInterval: ((startMs: number, endMs: number) => Promise<void>) | undefined) => void;
  onPauseReady?: (pause: (() => void) | undefined) => void;
  /** Panel shown beside the video on wide screens and under the timeline otherwise. It never covers the player. */
  sidePanel?: ReactNode;
}

const DEFAULT_VIDEO_RATIO = 16 / 9;
export const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;
/** How long the floating controls stay over a playing video without pointer movement or keyboard focus. */
export const CONTROLS_HIDE_MS = 2500;

const INITIAL_STATE: PlaybackState = {
  currentTimeMs: 0,
  durationMs: null,
  isPlaying: false,
  playbackRate: 1,
  volume: 1,
  muted: false,
  selectedSourceId: null,
};

function rateLabel(rate: number): string {
  return `${formatNumber(rate, { maximumFractionDigits: 2 })}×`;
}

/** Keyboard focus (not a mouse click) inside the controls keeps them up. */
function hasKeyboardFocus(container: HTMLElement): boolean {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !container.contains(active)) return false;
  try {
    return active.matches(":focus-visible");
  } catch {
    return true;
  }
}

export function MeetingPlaybackView({
  manifest,
  timelineTurns = [],
  keyPointTimes,
  loading,
  error,
  recordingInProgress = false,
  onRefreshManifest,
  onSeekToReady,
  onPlayIntervalReady,
  onPauseReady,
  sidePanel,
}: MeetingPlaybackViewProps) {
  const { t } = useT();
  const [state, setState] = useState<PlaybackState>(INITIAL_STATE);
  const [mediaReady, setMediaReady] = useState(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  // Width over height of the picture, so the player is exactly as wide as the video (no empty side bands).
  const [videoRatio, setVideoRatio] = useState(DEFAULT_VIDEO_RATIO);
  const [currentManifest, setCurrentManifest] = useState(manifest);
  const audioRef = useRef<HTMLAudioElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const controllerRef = useRef<PlaybackController | null>(null);
  const savedTimeMs = useRef(0);
  const refreshAttempted = useRef(false);
  // The picture, its controls and the timeline go full screen together, so pause and seek stay at hand.
  const stageRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLFieldSetElement>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsShown, setControlsShown] = useState(true);
  const hideTimer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => {
    const onFullscreenChange = () => setIsFullscreen(
      stageRef.current !== null && document.fullscreenElement === stageRef.current);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  useEffect(() => {
    setCurrentManifest(manifest);
    setPlaybackError(null);
    setMediaReady(false);
    refreshAttempted.current = false;
  }, [manifest]);

  const mediaMode = currentManifest?.video_presence;
  const playableVideoSources = useMemo<MediaSourceOption[]>(() => {
    if (mediaMode !== "separate" || !currentManifest) return [];
    return currentManifest.video_sources.flatMap((source) => {
      if (source.video_offset_ms === null || source.video_offset_ms === undefined ||
          !Number.isFinite(source.video_offset_ms)) return [];
      return [{
        id: source.source_id,
        label: source.quality_label || source.width && source.height
          ? source.quality_label || `${source.width}×${source.height}`
          : source.source_id,
        videoSrc: source.url,
        audioSrc: currentManifest.audio_source.url,
        mimeType: source.mime_type,
        videoOffsetMs: source.video_offset_ms,
      }];
    });
  }, [currentManifest, mediaMode]);

  const isMuxed = mediaMode === "muxed" && currentManifest?.muxed_video_source !== null &&
    currentManifest?.muxed_video_source !== undefined;
  const isSeparateWithVideo = mediaMode === "separate" && playableVideoSources.length > 0;
  const needsAudio = mediaMode !== "muxed";
  const hasVideo = isMuxed || isSeparateWithVideo;

  useEffect(() => {
    const audio = audioRef.current;
    const video = isSeparateWithVideo ? videoRef.current : undefined;
    const clock = isMuxed ? videoRef.current : audio;
    if (!currentManifest || !clock || (needsAudio && !audio)) {
      controllerRef.current?.destroy();
      controllerRef.current = null;
      setState(INITIAL_STATE);
      return;
    }

    if (isMuxed && currentManifest.muxed_video_source) {
      clock.src = currentManifest.muxed_video_source.url;
    } else if (audio) {
      audio.src = currentManifest.audio_source.url;
    }

    const controller = new PlaybackController({
      videoPresence: currentManifest.video_presence,
      audioElement: isMuxed ? clock : audio!,
      ...(video ? { videoElement: video } : {}),
      mediaSources: playableVideoSources,
      onError: () => {
        setPlaybackError(t("meeting:playbackFailed"));
      },
    });
    controllerRef.current = controller;
    onSeekToReady?.((timeMs, play = false) => {
      controller.seekTo(timeMs);
      if (play) void controller.resume();
    });
    onPlayIntervalReady?.((startMs, endMs) => controller.playInterval(startMs, endMs));
    onPauseReady?.(() => controller.pause());
    if (savedTimeMs.current > 0) controller.seekTo(savedTimeMs.current);
    setState(controller.getState());
    setMediaReady(false);

    const updateState = () => {
      const updated = controller.getState();
      savedTimeMs.current = updated.currentTimeMs;
      setState(updated);
    };
    // Metadata is enough to play, pause and seek. A browser-recorded WebM reports an infinite duration
    // (its header has none), so the duration must not gate the controls: the manifest supplies it.
    const onMetadata = () => {
      setMediaReady(true);
      updateState();
    };
    const events = ["timeupdate", "seeked", "play", "pause", "ended", "ratechange", "volumechange", "durationchange"];
    events.forEach((event) => clock.addEventListener(event, updateState));
    clock.addEventListener("loadedmetadata", onMetadata);
    if (clock.readyState >= HTMLMediaElement.HAVE_METADATA) onMetadata();

    return () => {
      events.forEach((event) => clock.removeEventListener(event, updateState));
      clock.removeEventListener("loadedmetadata", onMetadata);
      controller.destroy();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        onSeekToReady?.(undefined);
        onPlayIntervalReady?.(undefined);
        onPauseReady?.(undefined);
      }
    };
  }, [currentManifest, isMuxed, isSeparateWithVideo, needsAudio, onSeekToReady, onPlayIntervalReady, onPauseReady, playableVideoSources]);

  // Over a playing video the controls fade out after a pause in activity; an open menu or popover, or keyboard
  // focus inside them, keeps them up until it ends.
  const autoHide = hasVideo && state.isPlaying;
  const scheduleHide = useCallback(() => {
    clearTimeout(hideTimer.current);
    const tryHide = () => {
      const controls = controlsRef.current;
      if (controls && (controls.querySelector('[aria-expanded="true"]') || hasKeyboardFocus(controls))) {
        hideTimer.current = setTimeout(tryHide, CONTROLS_HIDE_MS);
        return;
      }
      setControlsShown(false);
    };
    hideTimer.current = setTimeout(tryHide, CONTROLS_HIDE_MS);
  }, []);

  useEffect(() => {
    if (!autoHide) {
      clearTimeout(hideTimer.current);
      setControlsShown(true);
      return;
    }
    scheduleHide();
    return () => clearTimeout(hideTimer.current);
  }, [autoHide, scheduleHide]);

  function revealControls() {
    setControlsShown(true);
    if (autoHide) scheduleHide();
  }

  async function refreshSource() {
    if (refreshAttempted.current) {
      controllerRef.current?.pause();
      setPlaybackError(t("meeting:playbackReloadFailed"));
      return;
    }
    refreshAttempted.current = true;
    if (!onRefreshManifest) {
      controllerRef.current?.pause();
      setPlaybackError(t("meeting:playbackLoadFailed"));
      return;
    }
    const currentTimeMs = controllerRef.current?.getState().currentTimeMs ?? savedTimeMs.current;
    savedTimeMs.current = currentTimeMs;
    try {
      const refreshedManifest = await onRefreshManifest(currentTimeMs);
      setCurrentManifest(refreshedManifest);
    } catch {
      controllerRef.current?.pause();
      setPlaybackError(t("meeting:playbackReloadFailed"));
    }
  }

  function handleMediaError() {
    void refreshSource();
  }

  function handleVideoMetadata(event: React.SyntheticEvent<HTMLVideoElement>) {
    const { videoWidth, videoHeight } = event.currentTarget;
    if (videoWidth > 0 && videoHeight > 0) setVideoRatio(videoWidth / videoHeight);
  }

  /** One button plays and pauses, whatever started playback (this button, a transcript turn, a speaker excerpt). */
  function togglePlayback() {
    const controller = controllerRef.current;
    if (!controller) return;
    if (controller.getState().isPlaying) controller.pause();
    else void controller.resume();
    setState(controller.getState());
  }

  /** Applies a controller change that may not fire a media event (rate, volume, mute, source). */
  function control(change: (controller: PlaybackController) => void) {
    const controller = controllerRef.current;
    if (!controller) return;
    change(controller);
    setState(controller.getState());
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void stageRef.current?.requestFullscreen().catch(() => undefined);
  }

  const controlsDisabled = loading || !mediaReady || !currentManifest || Boolean(error);
  if (loading && !currentManifest) return <div className="meeting-playback-loading">
    <p role="status">{t("meeting:playbackLoading")}</p>
    <div aria-hidden="true"><Skeleton className="meeting-video-skeleton" radius="md" /><SkeletonLines lines={1} /></div>
    {sidePanel}
  </div>;
  if (!currentManifest) {
    if (recordingInProgress) return <>
      <p role="status" className="meeting-player-notice">{t("meeting:stillRecording")}</p>
      {sidePanel}
    </>;
    return <>
      <p role={error ? "alert" : "status"}>{error ? t("meeting:playbackLoadFailed") : t("meeting:playbackUnavailable")}</p>
      {sidePanel}
    </>;
  }

  const activeError = error ? t("meeting:playbackLoadFailed") : playbackError;
  const hasPlayableMedia = isMuxed || needsAudio;
  const manifestDurationMs = currentManifest.duration_seconds > 0 ? currentManifest.duration_seconds * 1000 : null;
  const durationMs = state.durationMs ?? manifestDurationMs;
  const onVideoClick = controlsDisabled ? undefined : togglePlayback;
  const showQuality = !isMuxed && isSeparateWithVideo && playableVideoSources.length > 1;
  const selectedSourceId = state.selectedSourceId ?? playableVideoSources[0]?.id ?? "";
  const selectedSource = playableVideoSources.find(source => source.id === selectedSourceId);
  const volumeIcon = state.muted || state.volume === 0 ? VolumeX : state.volume < 0.5 ? Volume1 : Volume2;
  const frameClass = `meeting-player-frame meeting-player-frame--${hasVideo ? "video" : "audio"}` +
    (controlsShown ? "" : " meeting-player-frame--idle");

  return (
    <div className={`meeting-player${sidePanel && hasVideo ? " meeting-player--docked" : ""}`}
      style={{ "--meeting-video-ratio": videoRatio } as CSSProperties}>
      {loading && <p role="status">{t("meeting:playbackMetadataLoading")}</p>}
      {activeError && <p role="alert">{activeError}</p>}
      {!hasPlayableMedia && <p role="status">{t("meeting:playbackUnavailable")}</p>}
      <div className="meeting-player-stage" ref={stageRef} onPointerMove={revealControls} onFocus={revealControls}>
      <div className={frameClass}>
      {isMuxed ? (
        <video
          ref={videoRef}
          data-testid="playback-media"
          aria-label={t("meeting:recording")}
          playsInline
          onLoadedMetadata={handleVideoMetadata}
          onError={handleMediaError}
          onClick={onVideoClick}
          onDoubleClick={toggleFullscreen}
        />
      ) : (
        <>
          <audio
            ref={audioRef}
            data-testid="playback-audio"
            aria-label={t("meeting:audio")}
            onError={handleMediaError}
          />
          {isSeparateWithVideo && (
            <video
              ref={videoRef}
              data-testid="playback-video"
              aria-label={t("meeting:video")}
              muted
              playsInline
              onLoadedMetadata={handleVideoMetadata}
              onError={handleMediaError}
              onClick={onVideoClick}
              onDoubleClick={toggleFullscreen}
            />
          )}
        </>
      )}
      <fieldset ref={controlsRef} disabled={controlsDisabled} aria-label={t("meeting:controls")}
        className={`meeting-player-controls ui-glass ui-glass--float${hasVideo ? " ui-glass--clear" : ""}`}>
        <button type="button" className="ui-icon-button ui-icon-button--ghost meeting-control-button"
          aria-label={state.isPlaying ? t("meeting:pause") : t("meeting:play")}
          onClick={togglePlayback}
        ><Icon icon={state.isPlaying ? Pause : Play} size={16} fill="currentColor" /></button>
        <span className="meeting-control-time" aria-live="off">
          {formatClock(state.currentTimeMs)} / {durationMs === null ? "--:--" : formatClock(durationMs)}
        </span>
        <Menu label={t("meeting:speedCurrent", { rate: rateLabel(state.playbackRate) })} className="meeting-control-menu"
          trigger={rateLabel(state.playbackRate)}
          triggerClassName="ui-icon-button ui-icon-button--ghost meeting-control-button meeting-control-button--text">
          {PLAYBACK_RATES.map(rate => <MenuItem key={rate} checked={state.playbackRate === rate}
            onSelect={() => control(controller => controller.setPlaybackRate(rate))}>{rateLabel(rate)}</MenuItem>)}
        </Menu>
        <Popover label={t("meeting:volume")} className="meeting-control-volume"
          triggerClassName="ui-icon-button ui-icon-button--ghost meeting-control-button"
          trigger={<Icon icon={volumeIcon} size={16} />}>
          <div className="meeting-volume">
            <input type="range" aria-label={t("meeting:volume")} min="0" max="1" step="0.05"
              value={state.muted ? 0 : state.volume}
              aria-valuetext={`${formatNumber(state.muted ? 0 : state.volume, { style: "percent" })}`}
              onChange={event => {
                const volume = Number(event.currentTarget.value);
                control(controller => {
                  controller.setVolume(volume);
                  if (volume > 0 && controller.getState().muted) controller.setMuted(false);
                });
              }} />
            <button type="button" className="ui-icon-button ui-icon-button--ghost"
              aria-label={state.muted ? t("meeting:unmute") : t("meeting:mute")} aria-pressed={state.muted}
              onClick={() => control(controller => controller.setMuted(!state.muted))}>
              <Icon icon={state.muted ? VolumeX : Volume2} size={16} />
            </button>
          </div>
        </Popover>
        {showQuality && (
          <Menu label={t("meeting:qualityCurrent", { quality: selectedSource?.label ?? "" })} className="meeting-control-menu"
            trigger={selectedSource?.label ?? ""}
            triggerClassName="ui-icon-button ui-icon-button--ghost meeting-control-button meeting-control-button--text">
            {playableVideoSources.map(source => <MenuItem key={source.id} checked={source.id === selectedSourceId}
              onSelect={() => control(controller => controller.selectSource(source.id))}>{source.label}</MenuItem>)}
          </Menu>
        )}
        {hasVideo && document.fullscreenEnabled && (
          <button type="button" className="ui-icon-button ui-icon-button--ghost meeting-control-button"
            aria-label={isFullscreen ? t("meeting:exitFullscreen") : t("meeting:fullscreen")}
            onClick={toggleFullscreen}
          ><Icon icon={isFullscreen ? Minimize : Maximize} size={16} /></button>
        )}
      </fieldset>
      </div>
      <SpeakerTimeline turns={timelineTurns} durationMs={currentManifest.duration_seconds * 1000}
        currentTimeMs={state.currentTimeMs} keyPointTimes={keyPointTimes} disabled={controlsDisabled}
        onSeek={timeMs => controllerRef.current?.seekTo(timeMs)} />
      </div>
      {sidePanel}
    </div>
  );
}
