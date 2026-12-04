import { useState } from "react";
import type { CSSProperties, FormEvent } from "react";
import { Check, UserRoundPen } from "lucide-react";
import type { ParagraphSpeakerTarget } from "../api";
import { useT } from "../i18n";
import { Button, Icon, Popover, TextField } from "./ui";

export interface TurnSpeakerOption {
  speakerId: string;
  label: string;
  color: string;
}

interface TurnSpeakerPickerProps {
  /** The paragraph's current speaker; shown as chosen. */
  speakerId: string | undefined;
  speakers: TurnSpeakerOption[];
  /** Saves the choice; resolves to null on success or to the message to show. */
  onChoose: (target: ParagraphSpeakerTarget) => Promise<string | null>;
}

/** "Who said this paragraph?": move it to another speaker of the meeting, or to a person typed by name. */
export function TurnSpeakerPicker({ speakerId, speakers, onChoose }: TurnSpeakerPickerProps) {
  const { t } = useT();
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [nameError, setNameError] = useState<string | undefined>();
  const [saveError, setSaveError] = useState<string | null>(null);

  async function choose(target: ParagraphSpeakerTarget, close: () => void) {
    if (saving) return;
    setSaving(true);
    setSaveError(null);
    const message = await onChoose(target);
    setSaving(false);
    if (message) { setSaveError(message); return; }
    setName("");
    close();
  }

  function submitName(event: FormEvent, close: () => void) {
    event.preventDefault();
    const typed = name.trim();
    if (!typed) { setNameError(t("transcript:speakerNameRequired")); return; }
    void choose({ newSpeakerLabel: typed }, close);
  }

  return (
    <Popover className="meeting-turn-speaker" triggerClassName="meeting-turn-speaker-trigger"
      label={t("transcript:changeSpeaker")} panelLabel={t("transcript:whoSaidThis")}
      trigger={<Icon icon={UserRoundPen} size={14} aria-hidden="true" />}>
      {(close) => <div className="meeting-turn-speaker-panel" aria-busy={saving || undefined}>
        <p className="meeting-turn-speaker-title">{t("transcript:whoSaidThis")}</p>
        <ul className="meeting-turn-speaker-list">
          {speakers.map((option) => {
            const current = option.speakerId === speakerId;
            return <li key={option.speakerId}>
              <button type="button" className="meeting-turn-speaker-option" aria-pressed={current}
                disabled={saving} style={{ "--meeting-speaker": option.color } as CSSProperties}
                onClick={() => (current ? close() : void choose({ speakerId: option.speakerId }, close))}>
                <span className="meeting-turn-speaker-dot" aria-hidden="true" />
                <span>{option.label}</span>
                {current && <Icon icon={Check} size={14} aria-hidden="true" />}
              </button>
            </li>;
          })}
        </ul>
        <form className="meeting-turn-speaker-new" onSubmit={(event) => submitName(event, close)}>
          <TextField label={t("transcript:otherPerson")} value={name} maxLength={64} autoComplete="off"
            placeholder={t("transcript:otherPersonPlaceholder")} disabled={saving} error={nameError}
            onChange={(event) => { setName(event.target.value); setNameError(undefined); }} />
          <Button variant="secondary" size="sm" type="submit" disabled={saving}>
            {t("transcript:assignSpeaker")}
          </Button>
        </form>
        {saveError && <p className="meeting-turn-speaker-error" role="alert">{saveError}</p>}
      </div>}
    </Popover>
  );
}
