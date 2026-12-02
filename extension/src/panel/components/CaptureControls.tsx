import React, { useRef, useState } from "react";
import { AppWindow, AudioLines, Check, Mic, Monitor, Pause, Play, Square } from "lucide-react";
import { Icon } from "../../core/design/Icon";
import { formatTimestamp } from "../../core/time";
import type { CaptureState } from "../../core/types";
import { useT } from "../../i18n";
import { ActionMenu } from "./ActionMenu";
import { DiscardConfirmation } from "./DiscardConfirmation";
import { MenuButton, type MenuOption } from "./MenuButton";

export type CaptureSourceChoice = "screen_audio" | "audio_only" | "current-tab";
const SOURCE_ICONS = { screen_audio: Monitor, audio_only: AudioLines, "current-tab": AppWindow } as const;

export interface MicOption { deviceId: string | null; label: string }
export interface CaptureControlsProps {
  captureState: CaptureState;
  microphones: MicOption[];
  selectedMicrophone?: MicOption;
  onSelectMicrophone?: (mic: MicOption) => void;
  microphoneEnabled?: boolean;
  onToggleMicrophone?: () => void;
  source?: CaptureSourceChoice;
  onChangeSource?: (source: CaptureSourceChoice) => void;
  onToggleCapture: () => void;
  currentTabAvailable?: boolean;
  onPause?: () => void;
  onCancel?: () => void;
  paused?: boolean;
  tabTitle?: string;
  overlayUnavailable?: boolean;
  recordedMicrophone?: string;
  recordedVideo?: boolean;
  commandPending?: boolean;
  elapsedTimeMs?: number;
  startError?: string | null;
  selecting?: boolean;
  microphoneError?: string | null;
}

export function CaptureControls({ captureState, microphones, selectedMicrophone, onSelectMicrophone,
  microphoneEnabled = true, onToggleMicrophone, source = "screen_audio", onChangeSource,
  onToggleCapture, currentTabAvailable, onPause, onCancel,
  paused, tabTitle, overlayUnavailable, recordedMicrophone, recordedVideo, commandPending, elapsedTimeMs, startError, selecting, microphoneError,
}: CaptureControlsProps) {
  const { t } = useT();
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const actionsRef = useRef<HTMLElement>(null);
  const SOURCE_LABELS: Record<CaptureSourceChoice, string> = { screen_audio: t("panel:screenAudio"), audio_only: t("panel:audioOnly"), "current-tab": t("panel:currentTab") };

  if (captureState === "recording" || captureState === "stopping") {
    const busy = commandPending || captureState === "stopping";
    const keep = () => { setConfirmingDiscard(false); actionsRef.current?.querySelector<HTMLButtonElement>(".panel-more-button")?.focus(); };
    return <section className="panel-stack panel-recording" ref={actionsRef}>
      <div className="panel-clock" aria-label={t("panel:timer")}>
        <span className={`panel-live ${paused ? "panel-live-paused" : ""}`}>
          <span className={paused ? "panel-dot" : "panel-dot panel-record-dot"} aria-hidden="true" />{paused ? t("panel:paused") : t("panel:recording")}
        </span>
        <span className="panel-stopwatch">{elapsedTimeMs === undefined ? "--:--" : formatTimestamp(elapsedTimeMs)}</span>
        {tabTitle && <span className="panel-clock-source panel-ellipsis">{t("panel:tab")} {tabTitle}</span>}
        {/* Decorative activity animation, not a measured audio level. */}
        <div className={`panel-activity ${paused ? "panel-activity-paused" : ""}`} aria-hidden="true">
          {[8,14,22,12,28,18,10,30,20,12,24,16,8,26,14,20,10,18,12,8].map((height, index) => <span key={index} style={{ height, animationDelay: `${index * 0.07}s` }} />)}
        </div>
      </div>
      <div className="panel-row panel-actions">
        <button className="panel-with-icon" disabled={busy} onClick={onPause}><Icon icon={paused ? Play : Pause} size={16} />{paused ? t("panel:resume") : t("panel:pause")}</button>
        <button className="panel-primary panel-with-icon" disabled={busy} onClick={onToggleCapture}><Icon icon={Square} size={14} />{captureState === "stopping" ? t("panel:stopping") : t("panel:stop")}</button>
      </div>
      {/* Drawn at the timer's top-right corner; placed after the main actions for the tab order. */}
      <span className="panel-clock-menu">
        <ActionMenu label={t("panel:more")} disabled={busy}
          items={[{ id: "discard", label: t("panel:discard"), destructive: true, onSelect: () => setConfirmingDiscard(true) }]} />
      </span>
      <ul className="panel-inset-list panel-sources" aria-label={t("panel:recordingSources")}>
        <li><Icon icon={Check} size={14} strokeWidth={2.5} className="panel-check" />{t("panel:tabAudio")}</li>
        {recordedVideo && <li><Icon icon={Check} size={14} strokeWidth={2.5} className="panel-check" />{t("panel:tabVideo")}</li>}
        {recordedMicrophone && <li><Icon icon={Check} size={14} strokeWidth={2.5} className="panel-check" /><span className="panel-ellipsis">{recordedMicrophone}</span></li>}
      </ul>
      {overlayUnavailable && <p role="note" className="panel-help">{t("panel:noOverlay")}</p>}
      <p className="panel-help">{t("panel:recordingHelp")}</p>
      {startError && <p role="alert">{startError}</p>}
      {confirmingDiscard && <DiscardConfirmation onKeep={keep} onDiscard={() => { setConfirmingDiscard(false); onCancel?.(); }} />}
    </section>;
  }

  const sourceOptions: MenuOption<CaptureSourceChoice>[] = (["screen_audio", "audio_only", "current-tab"] as const).map(value => ({
    value, label: SOURCE_LABELS[value],
    ...(value === "current-tab" && !currentTabAvailable ? { disabled: true, title: t("panel:tabUnavailable") } : {}),
  }));
  const microphoneOptions: MenuOption<string>[] = microphones.map(mic => ({ value: mic.deviceId ?? "", label: mic.label }));
  const tabBlocked = source === "current-tab" && !currentTabAvailable;
  const micMenuDisabled = !microphoneEnabled || selecting || microphones.length === 0;
  const micValue = !microphoneEnabled ? t("panel:microphoneOff") : selectedMicrophone?.label ?? (microphones.length === 0 ? t("panel:noMicrophones") : "");

  return <section className="panel-stack">
    <div className="panel-inset-list panel-source-group" role="group" aria-label={t("panel:sourceMenu")}>
      <div className="panel-inset-row">
        <MenuButton className="panel-row-trigger" options={sourceOptions} value={source} menuLabel={t("panel:sourceMenu")} disabled={selecting} onSelect={value => onChangeSource?.(value)}>
          <Icon icon={SOURCE_ICONS[source]} size={16} className="panel-row-icon" />
          <span className="panel-row-label">{t("panel:sourceLabel")}</span>
          <span className="panel-row-value panel-ellipsis">{SOURCE_LABELS[source]}</span>
        </MenuButton>
      </div>
      <div className="panel-inset-row">
        <MenuButton className="panel-row-trigger panel-mic-trigger" options={microphoneOptions} value={selectedMicrophone?.deviceId ?? undefined} menuLabel={t("panel:microphoneMenu")}
          triggerLabel={t("panel:microphoneSelector")} title={!microphoneEnabled ? t("panel:enableMicrophoneHint") : microphones.length === 0 ? t("panel:noMicrophones") : t("panel:microphoneSelector")} disabled={micMenuDisabled}
          onSelect={value => { const mic = microphones.find(item => (item.deviceId ?? "") === value); if (mic) onSelectMicrophone?.(mic); }}>
          <Icon icon={Mic} size={16} className="panel-row-icon" />
          <span className="panel-row-label">{t("panel:microphone")}</span>
          <span className="panel-row-value panel-ellipsis">{micValue}</span>
        </MenuButton>
        <button type="button" className="panel-switch" role="switch" aria-checked={microphoneEnabled} aria-label={t("panel:microphone")} title={t("panel:microphone")} disabled={selecting} onClick={onToggleMicrophone}><span /></button>
      </div>
    </div>
    {microphoneError && <p role="alert">{microphoneError}</p>}
    <button type="button" className="panel-primary panel-record panel-with-icon" disabled={selecting || tabBlocked} onClick={onToggleCapture}>
      <span className="panel-record-mark" aria-hidden="true" />{t("panel:newRecording")}
    </button>
    {tabBlocked && <p className="panel-small" role="note">{t("panel:tabUnavailable")}</p>}
    {startError && <p role="alert">{startError}</p>}
  </section>;
}
