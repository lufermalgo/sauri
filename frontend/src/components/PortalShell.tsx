import { useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import { AudioLines, ChevronLeft, CircleAlert, Library, LoaderCircle, PanelLeft } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { desktopBridge } from "../desktop-bridge";
import { setLibrarySource, useLibrarySource, useSourceCounts, type LibrarySource } from "../library-sources";
import { navigate, routePath, type Route } from "../router";
import type { SessionUser } from "../session-user";
import { readLastMeetingId } from "../last-meeting";
import { DesktopNotices } from "./DesktopNotices";
import { ProfileCard } from "./ProfileCard";
import { useSidebar } from "./useSidebar";
import { useMediaQuery } from "./useMediaQuery";
import { useWindowChrome } from "./useWindowChrome";
import { SidebarSlotContext } from "./sidebarSlot";
import { WORKSPACE_WIDE_QUERY } from "./useLibraryPane";
import {
  LIBRARY_PANE_ID,
  LIBRARY_PANE_STORAGE_KEY,
  SETTINGS_PANE_ID,
  SETTINGS_PANE_STORAGE_KEY,
  useSecondaryPane,
  type SecondaryPaneControl,
} from "./useSecondaryPane";
import { BrandMark, BrandWordmark, Icon, useTooltip } from "./ui";
import "../styles/shell.css";
import { useT } from "../i18n";

interface PortalShellProps {
  route: Route;
  user?: SessionUser | null;
  onLogout: () => void;
  children: ReactNode;
}

const LIBRARY_ROUTE: Route = { name: "library" };
const FOCUSABLE = "a[href], button:not([disabled])";

function isPlainLeftClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

const SOURCE_ROWS: ReadonlyArray<{ source: Exclude<LibrarySource, "all">; icon: LucideIcon }> = [
  { source: "processing", icon: LoaderCircle },
  { source: "failed", icon: CircleAlert },
  { source: "audio", icon: AudioLines },
];

const BRAND_MARK_SIZE = 24;
/** The word's height when it sits next to the isotype, in the proportion of the horizontal logo (60.16 of 100). */
const BRAND_WORDMARK_HEIGHT = Math.round(BRAND_MARK_SIZE * 0.6016 * 10) / 10;

export function PortalShell({ route, user = null, onLogout, children }: PortalShellProps) {
  const { t } = useT();
  const { mode, drawerOpen, toggleCollapsed, openDrawer, closeDrawer } = useSidebar();
  const sidebarId = useId();
  const sidebarRef = useRef<HTMLElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const closerRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const drawer = mode === "drawer";
  // In the desktop app on a Mac the window has no title bar: the side panel runs edge to edge under the traffic
  // lights and each pane's toolbar takes their row (DESIGN.md 6, «Marco de la ventana»).
  const chrome = useWindowChrome();
  const titleBar = chrome.inset && !drawer;
  const toggleTip = useTooltip(titleBar ? t("shell:sidebar.toggle") : undefined);
  // The profile row belongs to a signed-in browser session; the desktop app has no accounts.
  const [inApp] = useState(() => desktopBridge() !== null);
  const source = useLibrarySource();
  const counts = useSourceCounts();
  const [settingsSlot, setSettingsSlot] = useState<HTMLElement | null>(null);
  // A sidebar item whose section has a secondary pane shows or hides it, but only while that pane
  // exists beside the content: the library list on the library routes of a wide screen, the settings
  // categories on any screen wide enough for two panes. Everywhere else the item is a plain link.
  const wide = useMediaQuery(WORKSPACE_WIDE_QUERY);
  const library = useSecondaryPane(LIBRARY_PANE_STORAGE_KEY);
  const settings = useSecondaryPane(SETTINGS_PANE_STORAGE_KEY);
  const libraryPane: SecondaryPaneControl | null =
    (route.name === "library" || route.name === "meeting") && wide ? { id: LIBRARY_PANE_ID, hidden: library.hidden, toggle: library.toggle } : null;
  const settingsPane: SecondaryPaneControl | null =
    route.name === "settings" && !drawer ? { id: SETTINGS_PANE_ID, hidden: settings.hidden, toggle: settings.toggle } : null;
  // A plain link says its name (the rail already pops its label out beside the icon).
  const libraryTip = useTooltip(
    libraryPane
      ? (libraryPane.hidden ? t("shell:libraryPane.show") : t("shell:libraryPane.hide"))
      : mode === "rail" ? undefined : t("shell:library"),
  );

  // Focus moves into the drawer when it opens and back to its opener when it closes.
  useEffect(() => {
    if (drawerOpen) closerRef.current?.focus();
    else if (wasOpen.current) openerRef.current?.focus();
    wasOpen.current = drawerOpen;
  }, [drawerOpen]);

  // A route change always dismisses the drawer, however it was triggered.
  useEffect(closeDrawer, [route, closeDrawer]);

  // Escape closes the drawer; Tab stays inside it while it is open.
  useEffect(() => {
    if (!drawerOpen) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) {
        closeDrawer();
      } else if (event.key === "Tab") {
        const items = Array.from(sidebarRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement;
        if (!first || !last) return;
        if (!sidebarRef.current?.contains(active)) {
          event.preventDefault();
          first.focus();
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen, closeDrawer]);

  function go(event: MouseEvent<HTMLAnchorElement>, target: Route) {
    if (!isPlainLeftClick(event)) return;
    event.preventDefault();
    navigate(target);
    closeDrawer();
  }

  const libraryActive = route.name === LIBRARY_ROUTE.name;
  const onLibraryRoute = route.name === "library" || route.name === "meeting";
  // The rail has no room for the categories' names: there they stay beside the category, as a pane.
  const settingsInSidebar = route.name === "settings" && mode === "full";
  // From another section the item returns to the recording the user was exploring, if there is one.
  const lastMeetingId = onLibraryRoute ? null : readLastMeetingId();
  const libraryTarget: Route = lastMeetingId ? { name: "meeting", meetingId: lastMeetingId } : LIBRARY_ROUTE;

  return (
    <div
      className="shell-root"
      data-mode={mode}
      data-titlebar={titleBar ? (chrome.fullScreen ? "full-screen" : "inset") : undefined}
      data-vibrancy={titleBar && chrome.vibrancy ? "sidebar" : undefined}
      style={titleBar ? ({ "--shell-zoom": chrome.zoom } as CSSProperties) : undefined}
    >
      {drawer && (
        <header className="shell-topbar">
          <button
            ref={openerRef}
            type="button"
            className="shell-icon-button"
            aria-label={t("shell:sidebar.open")}
            aria-expanded={drawerOpen}
            aria-controls={sidebarId}
            onClick={openDrawer}
          >
            <Icon icon={PanelLeft} />
          </button>
          <span className="shell-brand">
            <BrandMark className="shell-brand-mark" size={BRAND_MARK_SIZE} />
            <BrandWordmark className="shell-brand-name" height={BRAND_WORDMARK_HEIGHT} title={t("shell:brand")} />
          </span>
        </header>
      )}
      {drawer && drawerOpen && <div className="shell-backdrop" aria-hidden="true" onClick={closeDrawer} />}
      <aside
        ref={sidebarRef}
        id={sidebarId}
        className="shell-sidebar"
        aria-label={t("shell:sidebar.region")}
        data-open={drawer ? drawerOpen : undefined}
      >
        {titleBar && (
          <div className="shell-sidebar-head shell-sidebar-head--window">
            <span className="shell-titlebar-tool">
              <button
                type="button"
                className="shell-icon-button"
                aria-label={t("shell:sidebar.toggle")}
                aria-expanded={mode === "full"}
                aria-controls={sidebarId}
                {...toggleTip.triggerProps}
                onClick={() => { toggleTip.hide(); toggleCollapsed(); }}
              >
                <Icon icon={PanelLeft} />
              </button>
              {toggleTip.tooltip}
            </span>
          </div>
        )}
        {!titleBar && <div className="shell-sidebar-head">
          <a className="shell-brand" href={routePath(LIBRARY_ROUTE)} aria-label={t("shell:brand")} onClick={(event) => go(event, LIBRARY_ROUTE)}>
            <BrandMark className="shell-brand-mark" size={BRAND_MARK_SIZE} />
            <BrandWordmark className="shell-brand-name shell-collapsible" height={BRAND_WORDMARK_HEIGHT} />
          </a>
          {drawer ? (
            <button
              ref={closerRef}
              type="button"
              className="shell-icon-button"
              aria-label={t("shell:sidebar.close")}
              aria-expanded={drawerOpen}
              aria-controls={sidebarId}
              onClick={closeDrawer}
            >
              <Icon icon={PanelLeft} />
            </button>
          ) : (
            <button
              type="button"
              className="shell-icon-button"
              aria-label={t("shell:sidebar.toggle")}
              aria-expanded={mode === "full"}
              aria-controls={sidebarId}
              onClick={toggleCollapsed}
            >
              <Icon icon={PanelLeft} />
              <span className="shell-tip-only" aria-hidden="true">{t("shell:sidebar.toggle")}</span>
            </button>
          )}
        </div>}
        <nav className="shell-nav" aria-label={t("shell:navLabel")}>
          {settingsInSidebar ? (
            <>
              <span className="shell-link-wrap">
                <a
                  className="shell-link shell-link--back"
                  href={routePath(libraryTarget)}
                  {...libraryTip.triggerProps}
                  onClick={(event) => { libraryTip.hide(); go(event, libraryTarget); }}
                >
                  <Icon icon={ChevronLeft} />
                  <span className="shell-collapsible">{t("shell:library")}</span>
                </a>
                {libraryTip.tooltip}
              </span>
              <div ref={setSettingsSlot} className="shell-settings-slot" />
            </>
          ) : (
            <>
              {libraryPane ? (
                <span className="shell-link-wrap">
                  <button
                    type="button"
                    className="shell-link shell-link--pane"
                    aria-label={t("shell:library")}
                    aria-current={onLibraryRoute ? "page" : undefined}
                    aria-expanded={!libraryPane.hidden}
                    aria-controls={libraryPane.id}
                    data-source-active={source === "all" || undefined}
                    {...libraryTip.triggerProps}
                    onClick={() => {
                      libraryTip.hide();
                      // From a filtered list the item first goes back to every recording.
                      if (source !== "all") { setLibrarySource("all"); if (libraryPane.hidden) libraryPane.toggle(); }
                      else libraryPane.toggle();
                    }}
                  >
                    <Icon icon={Library} />
                    <span className="shell-link-label" aria-hidden="true">{t("shell:library")}</span>
                    {counts && <span className="shell-link-count" aria-hidden="true">{counts.all}</span>}
                  </button>
                  {libraryTip.tooltip}
                </span>
              ) : (
                <span className="shell-link-wrap">
                  <a
                    className="shell-link"
                    href={routePath(libraryTarget)}
                    aria-current={libraryActive ? "page" : undefined}
                    data-source-active={(libraryActive && source === "all") || undefined}
                    {...libraryTip.triggerProps}
                    onClick={(event) => { libraryTip.hide(); setLibrarySource("all"); go(event, libraryTarget); }}
                  >
                    <Icon icon={Library} />
                    <span className="shell-collapsible">{t("shell:library")}</span>
                    {counts && <span className="shell-link-count" aria-hidden="true">{counts.all}</span>}
                  </a>
                  {libraryTip.tooltip}
                </span>
              )}
              <ul className="shell-sources" aria-label={t("shell:sources.label")}>
                {SOURCE_ROWS.map(({ source: row, icon }) => {
                  const count = counts?.[row];
                  const label = t(`shell:sources.${row}`);
                  return (
                    <li key={row}>
                      <button
                        type="button"
                        className="shell-link shell-link--source"
                        aria-pressed={onLibraryRoute && source === row}
                        aria-label={count === undefined ? label : t("shell:sources.withCount", { label, count })}
                        data-empty={count === 0 || undefined}
                        onClick={() => {
                          setLibrarySource(source === row && onLibraryRoute ? "all" : row);
                          if (libraryPane?.hidden) libraryPane.toggle();
                          if (!onLibraryRoute) navigate(LIBRARY_ROUTE);
                          closeDrawer();
                        }}
                      >
                        <Icon icon={icon} />
                        <span className="shell-collapsible" aria-hidden="true">{label}</span>
                        {count !== undefined && <span className="shell-link-count" aria-hidden="true">{count}</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </nav>
        <div className="shell-sidebar-foot">
          {inApp && <DesktopNotices />}
          <ProfileCard user={user} route={route} settingsPane={settingsPane} account={!inApp}
            onNavigate={go} onLogout={onLogout} />
        </div>
      </aside>
      <div className="shell-content">
        <SidebarSlotContext.Provider value={settingsInSidebar ? settingsSlot : null}>
          <main className="shell-main">{children}</main>
        </SidebarSlotContext.Provider>
      </div>
    </div>
  );
}
