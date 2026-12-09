import React, { useEffect, useId, useRef, useState } from "react";
import { Ellipsis } from "lucide-react";
import { Icon } from "../../core/design/Icon";

export interface ActionMenuItem {
  id: string;
  label: string;
  /** Destructive items are drawn in the danger color, last, after a separator. */
  destructive?: boolean;
  onSelect: () => void;
}

/** «…» button with a menu of commands: the arrows move, Escape closes and returns focus, Tab leaves. */
export function ActionMenu({ label, items, disabled }: { label: string; items: ActionMenuItem[]; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const entries = () => Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);

  useEffect(() => {
    if (!open) return;
    entries()[0]?.focus();
    const close = (event: PointerEvent) => { if (!rootRef.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);

  const move = (event: React.KeyboardEvent, step: (list: HTMLButtonElement[], index: number) => number) => {
    const list = entries();
    if (!list.length) return;
    event.preventDefault();
    list[step(list, list.indexOf(document.activeElement as HTMLButtonElement))]?.focus();
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") move(event, (list, index) => (index + 1) % list.length);
    else if (event.key === "ArrowUp") move(event, (list, index) => (index <= 0 ? list.length - 1 : index - 1));
    else if (event.key === "Home") move(event, () => 0);
    else if (event.key === "End") move(event, list => list.length - 1);
    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); triggerRef.current?.focus(); }
    else if (event.key === "Tab") setOpen(false);
  };
  const ordered = [...items.filter(item => !item.destructive), ...items.filter(item => item.destructive)];

  return <span className="panel-action-menu" ref={rootRef}>
    <button ref={triggerRef} type="button" className="panel-icon-button panel-more-button" aria-label={label} title={label} disabled={disabled}
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      onClick={() => setOpen(current => !current)}
      onKeyDown={event => { if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOpen(true); } }}>
      <Icon icon={Ellipsis} size={18} />
    </button>
    {open && <ul id={menuId} className="panel-menu panel-menu-end ds-glass ds-glass--thick ds-glass--float ds-glass-enter" role="menu" aria-label={label} onKeyDown={onKeyDown}>
      {ordered.map((item, index) => <React.Fragment key={item.id}>
        {item.destructive && index > 0 && <li role="separator" className="panel-menu-separator" />}
        <li role="none">
          <button type="button" role="menuitem" tabIndex={-1} className={item.destructive ? "panel-menu-destructive" : undefined}
            onClick={() => { setOpen(false); item.onSelect(); }}>{item.label}</button>
        </li>
      </React.Fragment>)}
    </ul>}
  </span>;
}
