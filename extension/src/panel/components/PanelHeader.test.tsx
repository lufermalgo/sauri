import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { PanelHeader } from "./PanelHeader";
import { panelCopy as copy } from "../../i18n/spanish";

describe("PanelHeader", () => {
  it("shows the official Sauri logo and the panel title, with no settings button", () => {
    const { container } = render(<PanelHeader />);
    const logo = screen.getByRole("img", { name: copy.brandName });
    expect(copy.brandName).toBe("Sauri");
    expect(logo.querySelector('polygon[fill="#9A8CE0"]')).toBeTruthy();
    expect(logo.querySelector("path.ui-brand-word")).toBeTruthy();
    expect(screen.getByText("Grabar reunión")).toBeInTheDocument(); // spanish-sample-data
    expect(copy.panelTitle).toBe("Grabar reunión"); // spanish-sample-data
    // The word "Sauri" is the outlined artwork, never live text in the interface font.
    expect(screen.queryByText("Sauri")).not.toBeInTheDocument();
    expect(container.querySelector(".panel-brand svg")).toBe(logo);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
  it("is a sticky glass bar with a scroll edge instead of a divider", () => {
    const { container } = render(<PanelHeader />);
    expect(container.querySelector("header")).toHaveClass("ds-glass", "ds-scroll-edge");
  });
  it("puts the given actions at the trailing edge", () => {
    render(<PanelHeader actions={<button type="button">{copy.settings}</button>} />);
    expect(screen.getByRole("button", { name: copy.settings }).closest(".panel-header-actions")).not.toBeNull();
  });
});
