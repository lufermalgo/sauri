import React, { useEffect, useRef } from "react";
import { useT } from "../../i18n";

/** Modal confirmation before a recording is thrown away. Focus starts on the safe choice. */
export function DiscardConfirmation({ onKeep, onDiscard }: { onKeep: () => void; onDiscard: () => void }) {
  const { t } = useT();
  const ref = useRef<HTMLDialogElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    keepRef.current?.focus();
    return () => dialog.close();
  }, []);
  return <dialog className="panel-dialog ds-glass ds-glass--thick ds-glass--float ds-glass-enter" ref={ref} role="alertdialog"
    aria-labelledby="discard-heading" aria-describedby="discard-description" onCancel={event => { event.preventDefault(); onKeep(); }}>
    <div className="panel-stack">
      <h2 id="discard-heading">{t("panel:discardHeading")}</h2>
      <p id="discard-description">{t("panel:discardHint")}</p>
      <div className="panel-row panel-dialog-actions">
        <button ref={keepRef} type="button" onClick={onKeep}>{t("panel:keepRecording")}</button>
        <button type="button" className="panel-danger" onClick={onDiscard}>{t("panel:confirmDiscard")}</button>
      </div>
    </div>
  </dialog>;
}
