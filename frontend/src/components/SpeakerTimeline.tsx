import { useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { useT } from "../i18n";
import { useTooltip } from "./ui";
import { formatClock } from "./ui/TimeChip";

export interface TimelineTurn {
  id: string;
  startMs: number | null;
  endMs: number | null;
  speakerId?: string;
  speakerLabel: string;
  color: string;
}

interface SpeakerTimelineProps {
  turns: TimelineTurn[];
  durationMs: number;
  currentTimeMs: number;
  keyPointTimes?: number[];
  disabled?: boolean;
  onSeek: (timeMs: number) => void;
}

const STEP_MS = 5000;
const PAGE_MS = 30000;

/** The player's only scrubber: the speaker turns are the track, a 2px line is the playhead, key points are diamonds. */
export function SpeakerTimeline({ turns, durationMs, currentTimeMs, keyPointTimes = [], disabled = false, onSeek }: SpeakerTimelineProps) {
  const { t } = useT();
  const [hoverMs, setHoverMs] = useState<number | null>(null);
  const dragging = useRef(false);
  const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  const unavailable = disabled || duration === 0;
  const clamp = (time: number) => Math.max(0, Math.min(duration, time));
  const position = clamp(currentTimeMs);
  const percentage = (time: number) => duration > 0 ? clamp(time) / duration * 100 : 0;
  const timedTurns = turns.filter(turn => turn.startMs !== null && turn.endMs !== null &&
    Number.isFinite(turn.startMs) && Number.isFinite(turn.endMs) && turn.startMs >= 0 &&
    turn.endMs > turn.startMs && turn.startMs < duration);
  const speakers = [...new Map(turns.map(turn => [turn.speakerId ?? turn.speakerLabel, turn])).values()];
  const markers = [...new Set(keyPointTimes.filter(time => Number.isFinite(time) && time >= 0 && time <= duration))];

  const timeAt = (element: HTMLElement, clientX: number): number | null => {
    const bounds = element.getBoundingClientRect();
    return bounds.width > 0 ? clamp((clientX - bounds.left) / bounds.width * duration) : null;
  };

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (unavailable || event.button !== 0) return;
    dragging.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (unavailable) return;
    const time = timeAt(event.currentTarget, event.clientX);
    setHoverMs(time);
    if (dragging.current && time !== null) onSeek(time);
  }

  function endDrag(event: PointerEvent<HTMLDivElement>) {
    dragging.current = false;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  return <div className="meeting-timeline">
    <div className="meeting-timeline-track">
      <div className="meeting-timeline-slider" role="slider" tabIndex={unavailable ? -1 : 0}
        aria-label={t("meeting:timeline")} aria-valuemin={0} aria-valuemax={duration} aria-valuenow={position}
        aria-valuetext={t("meeting:timelinePosition", { time: formatClock(position) })} aria-disabled={unavailable}
        onClick={event => {
          if (unavailable) return;
          const time = timeAt(event.currentTarget, event.clientX);
          if (time !== null) onSeek(time);
        }}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag}
        onPointerLeave={() => setHoverMs(null)}
        onKeyDown={event => {
          if (unavailable) return;
          let next: number;
          switch (event.key) {
            case "ArrowLeft": case "ArrowDown": next = position - STEP_MS; break;
            case "ArrowRight": case "ArrowUp": next = position + STEP_MS; break;
            case "PageDown": next = position - PAGE_MS; break;
            case "PageUp": next = position + PAGE_MS; break;
            case "Home": next = 0; break;
            case "End": next = duration; break;
            default: return;
          }
          event.preventDefault();
          onSeek(clamp(next));
        }}>
        <span className="meeting-timeline-segments" aria-hidden="true">
          {timedTurns.map(turn => <span key={turn.id} data-testid="timeline-segment"
            className="meeting-timeline-segment" style={{
              left: `${percentage(turn.startMs!)}%`,
              width: `${percentage(turn.endMs!) - percentage(turn.startMs!)}%`,
              background: turn.color,
            }} />)}
        </span>
        <span aria-hidden="true" className="meeting-timeline-position"
          style={{ left: `clamp(0px, ${percentage(position)}%, calc(100% - 2px))` }} />
        {hoverMs !== null && <span aria-hidden="true" className="meeting-timeline-hover"
          style={{ "--hover-position": `${percentage(hoverMs)}%` } as CSSProperties}>{formatClock(hoverMs)}</span>}
      </div>
      {markers.map(time => <KeyPoint key={time} label={t("meeting:keyPointAt", { time: formatClock(time) })}
        position={percentage(time)} disabled={unavailable} onSeek={() => onSeek(time)} />)}
    </div>
    <div className="meeting-timeline-legend">
      {speakers.map(speaker => <span key={speaker.speakerId ?? speaker.speakerLabel} title={speaker.speakerLabel}>
        <span aria-hidden="true" className="meeting-legend-dot" style={{ background: speaker.color }} />
        <span className="meeting-legend-label">{speaker.speakerLabel}</span>
      </span>)}
    </div>
  </div>;
}

/** A key point on the track: a small diamond whose tooltip says what it is and when. */
function KeyPoint({ label, position, disabled, onSeek }: { label: string; position: number; disabled: boolean; onSeek: () => void }) {
  const tip = useTooltip(label, { className: "meeting-key-point-tip" });
  return <span className="meeting-key-point-anchor" style={{ "--marker-position": `${position}%` } as CSSProperties}>
    <button type="button" className="meeting-key-point" aria-label={label} disabled={disabled}
      {...tip.triggerProps} onClick={() => { tip.hide(); onSeek(); }} />
    {tip.tooltip}
  </span>;
}
