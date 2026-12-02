import { useEffect, useRef, useState } from "react";
import { offerUploadFile } from "../upload-drop";
import { useT } from "../i18n";

function carriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

/**
 * Dropping a recording anywhere in the window uploads it: a full-window glass veil says «Suelta para subir» while a
 * file is dragged over, and the drop opens the upload sheet with it. A drop never makes the browser open the file.
 * `overlay` is false where the upload sheet already shows its own drop zone.
 */
export function WindowFileDrop({ overlay, onFile }: { overlay: boolean; onFile: () => void }) {
  const { t } = useT();
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const latest = useRef({ overlay, onFile });
  latest.current = { overlay, onFile };

  useEffect(() => {
    const onDragEnter = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      depth.current += 1;
      if (latest.current.overlay) setOver(true);
    };
    const onDragLeave = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setOver(false);
    };
    const onDragOver = (event: DragEvent) => {
      if (carriesFiles(event)) event.preventDefault();
    };
    const onDrop = (event: DragEvent) => {
      depth.current = 0;
      setOver(false);
      if (!carriesFiles(event)) return;
      // The sheet's own drop zone already took it.
      if (event.defaultPrevented) return;
      event.preventDefault();
      const file = event.dataTransfer?.files[0];
      if (!file) return;
      offerUploadFile(file);
      latest.current.onFile();
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  if (!over || !overlay) return null;
  return (
    <div className="window-drop ui-glass" role="status">
      <p className="window-drop-label">{t("upload:dropToUpload")}</p>
    </div>
  );
}
