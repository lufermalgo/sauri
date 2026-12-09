export type TimeChipProps = {
  label: string;
  onClick: () => void;
  ariaLabel?: string;
};

export function TimeChip({ label, onClick, ariaLabel }: TimeChipProps) {
  return <button type="button" className="ui-time-chip" aria-label={ariaLabel} onClick={onClick}>{label}</button>;
}

/** A media position as a clock: «0:37», «12:05», «1:02:05» (no leading zero on the first unit). */
export function formatClock(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor((Number.isFinite(milliseconds) ? milliseconds : 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}
