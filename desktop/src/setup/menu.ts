// A small accessible menu button for the setup window (no React here): radio items, arrow keys, Escape and click outside.

export interface MenuOption {
  value: string;
  text: string;
  /** Language of `text`, for a list of languages each written in itself. */
  lang?: string;
}

export interface MenuButtonOptions {
  id: string;
  /** Accessible name of the button and the menu; it should contain the visible text of the button. */
  label: string;
  options: readonly MenuOption[];
  value: string;
  onSelect: (value: string) => void;
}

const SVG = "http://www.w3.org/2000/svg";

function glyph(className: string, d: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

export function menuButton({ id, label, options, value, onSelect }: MenuButtonOptions): HTMLElement {
  const root = document.createElement("div");
  root.className = "menu";

  const current = options.find((option) => option.value === value) ?? options[0];
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.id = id;
  trigger.className = "menu-trigger";
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", `${id}-menu`);
  trigger.setAttribute("aria-label", label);
  const shown = document.createElement("span");
  shown.textContent = current?.text ?? "";
  if (current?.lang) shown.lang = current.lang;
  trigger.append(shown, glyph("menu-chevron", "M2.5 4.5L6 8l3.5-3.5"));

  const panel = document.createElement("div");
  panel.className = "menu-panel";
  panel.id = `${id}-menu`;
  panel.setAttribute("role", "menu");
  panel.setAttribute("aria-label", label);
  panel.hidden = true;

  const items = options.map((option) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "menu-item";
    item.tabIndex = -1;
    item.setAttribute("role", "menuitemradio");
    item.setAttribute("aria-checked", String(option.value === value));
    item.dataset.value = option.value;
    const text = document.createElement("span");
    text.textContent = option.text;
    if (option.lang) text.lang = option.lang;
    item.append(glyph("menu-check", "M2.5 6.2L5 8.5l4.5-5"), text);
    item.addEventListener("click", () => choose(option.value));
    return item;
  });
  panel.append(...items);
  root.append(trigger, panel);

  const isOpen = () => !panel.hidden;
  const focusAt = (index: number) => items[(index + items.length) % items.length]?.focus();

  function onOutside(event: Event): void {
    if (!root.contains(event.target as Node)) close(false);
  }

  function open(focus: "checked" | "first" | "last"): void {
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    document.addEventListener("mousedown", onOutside);
    const checked = items.findIndex((item) => item.getAttribute("aria-checked") === "true");
    focusAt(focus === "first" ? 0 : focus === "last" ? items.length - 1 : Math.max(checked, 0));
  }

  function close(restoreFocus: boolean): void {
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    document.removeEventListener("mousedown", onOutside);
    if (restoreFocus) trigger.focus();
  }

  function choose(next: string): void {
    close(true);
    if (next !== value) onSelect(next);
  }

  trigger.addEventListener("click", () => (isOpen() ? close(false) : open("checked")));
  trigger.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    open(event.key === "ArrowDown" ? "first" : "last");
  });

  panel.addEventListener("keydown", (event) => {
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    switch (event.key) {
      case "ArrowDown":
        focusAt(index + 1);
        break;
      case "ArrowUp":
        focusAt(index < 0 ? -1 : index - 1);
        break;
      case "Home":
        focusAt(0);
        break;
      case "End":
        focusAt(items.length - 1);
        break;
      case "Enter":
      case " ":
        if (index >= 0) choose(items[index].dataset.value ?? "");
        break;
      case "Escape":
        close(true);
        break;
      case "Tab":
        close(false);
        return;
      default:
        return;
    }
    event.preventDefault();
  });

  return root;
}
