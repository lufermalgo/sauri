// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { menuButton } from "./menu.ts";

const OPTIONS = [
  { value: "es", text: "Español", lang: "es" },
  { value: "en", text: "English", lang: "en" },
  { value: "pt", text: "Português", lang: "pt" },
];

function mount(value = "en") {
  const onSelect = vi.fn();
  const root = menuButton({ id: "locale", label: "Idioma: English", options: OPTIONS, value, onSelect });
  document.body.append(root);
  const trigger = root.querySelector("button") as HTMLButtonElement;
  const panel = root.querySelector('[role="menu"]') as HTMLElement;
  const items = [...root.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
  return { root, trigger, panel, items, onSelect };
}

const key = (target: Element, name: string) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));

afterEach(() => {
  document.body.replaceChildren();
});

describe("menuButton", () => {
  it("is a menu button whose radio items mark the current choice, each written in its own language", () => {
    const { trigger, panel, items } = mount();
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-controls")).toBe(panel.id);
    expect(trigger.getAttribute("aria-label")).toBe("Idioma: English");
    expect(trigger.textContent).toBe("English");
    expect(panel.hidden).toBe(true);
    expect(panel.getAttribute("aria-label")).toBe("Idioma: English");
    expect(items.map((item) => [item.textContent, item.getAttribute("aria-checked"), item.querySelector("[lang]")?.getAttribute("lang")])).toEqual([
      ["Español", "false", "es"],
      ["English", "true", "en"],
      ["Português", "false", "pt"],
    ]);
    expect(document.querySelector("select")).toBeNull();
  });

  it("opens on the checked item, moves with the arrows, Home and End, and wraps", () => {
    const { trigger, panel, items } = mount();
    trigger.click();
    expect(panel.hidden).toBe(false);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(items[1]);
    key(panel, "ArrowDown");
    expect(document.activeElement).toBe(items[2]);
    key(panel, "ArrowDown");
    expect(document.activeElement).toBe(items[0]);
    key(panel, "ArrowUp");
    expect(document.activeElement).toBe(items[2]);
    key(panel, "Home");
    expect(document.activeElement).toBe(items[0]);
    key(panel, "End");
    expect(document.activeElement).toBe(items[2]);
  });

  it("opens from the button with ArrowDown on the first item and ArrowUp on the last", () => {
    const { trigger, panel, items } = mount();
    key(trigger, "ArrowDown");
    expect(document.activeElement).toBe(items[0]);
    key(panel, "Escape");
    key(trigger, "ArrowUp");
    expect(document.activeElement).toBe(items[2]);
  });

  it("chooses with Enter or Space, closes and returns focus to the button", () => {
    const { trigger, panel, items, onSelect } = mount();
    trigger.click();
    key(panel, "ArrowUp");
    key(panel, "Enter");
    expect(onSelect).toHaveBeenCalledWith("es");
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    key(panel, "ArrowDown");
    key(panel, " ");
    expect(onSelect).toHaveBeenLastCalledWith("pt");
    expect(items).toHaveLength(3);
  });

  it("chooses with a click and does nothing when the current choice is picked again", () => {
    const { trigger, items, onSelect } = mount();
    trigger.click();
    items[1].click();
    expect(onSelect).not.toHaveBeenCalled();
    trigger.click();
    items[0].click();
    expect(onSelect).toHaveBeenCalledWith("es");
  });

  it("closes with Escape back on the button, and with a click outside", () => {
    const { trigger, panel, onSelect } = mount();
    trigger.click();
    key(panel, "Escape");
    expect(panel.hidden).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(panel.hidden).toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("closes without taking the focus back when Tab leaves the menu", () => {
    const { trigger, panel } = mount();
    trigger.click();
    key(panel, "Tab");
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).not.toBe(trigger);
  });
});
